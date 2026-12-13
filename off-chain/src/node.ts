import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { VaultContract } from "./contract.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Node-only helpers: reading configuration from the environment, persisting the
// Settings deployment, and wiring up a provider + wallet. Importing this in a
// browser bundle would pull in `node:fs` (via dotenv); frontends import the
// package root ("." → ./contract + ./settings), which already carries the
// bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • BLOCKFROST_API_KEY set → blockfrost.io, whose project id encodes the
//     network (`preprod…`, `preview…`, `mainnet…`).
//   • DEMETER_API_KEY set → Demeter's Blockfrost-compatible API.
//   • otherwise → Koios (https://koios.rest), which works without a key on
//     its public tier. KOIOS_API_TOKEN is optional and only raises limits.
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "demeter"; url: string }
  | { kind: "koios"; network: "preview" | "preprod"; token: string };

export type VaultEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: VaultEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL set): requires MNEMONIC.
 * Connecting to a public network: requires MNEMONIC and a provider. Without a
 * provider key it uses Koios's public tier; BLOCKFROST_API_KEY (recommended for
 * volume) or DEMETER_API_KEY are used when present. CARDANO_NETWORK is optional
 * (preview | preprod | mainnet; default preprod).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const blockfrostKey = (process.env.BLOCKFROST_API_KEY ?? "").trim();
  const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();
  const koiosToken = (process.env.KOIOS_API_TOKEN ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins over a public
  // provider; then Blockfrost, Demeter, and finally Koios's public tier (which
  // needs no key at all).
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrostKey) {
    const expected = { preview: "preview", preprod: "preprod", mainnet: "mainnet" }[
      network
    ];
    if (expected && !blockfrostKey.startsWith(expected)) {
      missing.push(
        `BLOCKFROST_API_KEY (a ${network} project id starts with "${expected}")`,
      );
    }
    provider = { kind: "blockfrost", projectId: blockfrostKey };
  } else if (demeterKey) {
    provider = {
      kind: "demeter",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", demeterKey),
    };
  } else {
    if (network === "mainnet") {
      missing.push(
        "BLOCKFROST_API_KEY (Koios's public tier is for testnets; give a key on mainnet)",
      );
    }
    provider = {
      kind: "koios",
      network: network === "preview" ? "preview" : "preprod",
      token: koiosToken,
    };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "demeter") {
    // A URL (not a project id) selects Mesh's custom-endpoint mode.
    return new BlockfrostProvider(config.url);
  }
  if (config.kind === "koios") {
    const provider = new KoiosProvider(config.network, config.token);
    if (!config.token) {
      // Mesh always sends `Authorization: Bearer <token>`; Koios rejects the
      // empty value with a 403, and KoiosProvider swallows that into "no
      // UTxOs". The public tier wants no header at all.
      const headers = (provider as unknown as {
        _axiosInstance?: {
          defaults?: {
            headers?: Record<string, unknown> & {
              common?: Record<string, unknown>;
            };
          };
        };
      })._axiosInstance?.defaults?.headers;
      if (headers) {
        delete headers.Authorization;
        delete headers.common?.Authorization;
      }
    }
    return provider;
  }
  // A project id carries its network prefix (`preprod…`); Mesh derives the
  // base URL from it.
  return new BlockfrostProvider(config.projectId);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: VaultEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where the Settings deployment is persisted. It names public chain data (a
 * seed UTxO and a key hash), so committing it is safe; it is per network, and
 * a reset devnet needs a fresh `just settings-init`.
 */
export const DEPLOYMENT_FILE = "settings.json";

export function loadDeployment(path = DEPLOYMENT_FILE): SettingsDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as SettingsDeployment;
}

export function saveDeployment(
  deployment: SettingsDeployment,
  path = DEPLOYMENT_FILE,
): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/**
 * Wire up a provider (Yaci devnet or Demeter, per the environment) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: VaultEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a VaultContract gated by it. Backend convenience; a frontend constructs
 * ProtocolSettings / VaultContract directly with its own wallet.
 */
export async function createVaultContractFromEnv(options: {
  env: VaultEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: VaultContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const contract = new VaultContract({
    provider,
    network,
    wallet,
    settings: settings.ref,
  });

  return { contract, settings, wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 *
 * Poll the chain instead of sleeping until `time` on the host clock: a devnet
 * (or a node with a fast clock) can be ahead of the host by minutes, and a
 * wall-clock sleep would then wait far longer than the chain needs.
 */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) {
      throw new Error(
        `the chain did not reach ${new Date(time).toISOString()} in time`,
      );
    }
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on a public provider (use a pre-funded
 * wallet there). Requires YACI_ADMIN_URL to have been published to ../.env by
 * the devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    // The devnet's admin top-up endpoint occasionally answers 500 while the
    // node is still catching up; a cold start makes that likely. Retry with
    // backoff instead of failing the whole run.
    let last: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        return true;
      } catch (err) {
        last = err;
        if (attempt < 4) await wait(1000 * 2 ** attempt);
      }
    }
    throw last;
  }
  return false;
}
