import {
  type BuiltTx,
  resolvePaymentKeyHash,
  type UTxO,
} from "@meshsdk/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  type Heir,
  lovelaceOf,
  protectedLovelace,
  type VaultContract,
  type VaultDatum,
  vestingStart,
  claimableAt,
} from "./contract.js";
import {
  createVaultContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type VaultEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the vault commands. It
// submits real transactions when the blueprint is bundled and the required
// environment variables are present, and degrades to guidance otherwise. The
// blueprint is bundled from ../blueprint/plutus.json before this runs (the npm
// "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                  # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts list                    # vaults at the script address
//   npx tsx src/cli.ts create --deadline +30d --grace 3d --release 90d \
//       --heartbeat 30d --lovelace 100 --heir addr_test1...:60
//   npx tsx src/cli.ts check-in <ref> +30d
//   npx tsx src/cli.ts top-up <ref> 50
//   npx tsx src/cli.ts withdraw <ref> 50
//   npx tsx src/cli.ts claim <ref> <heirIndex>
//   npx tsx src/cli.ts close <ref>
//
// A <ref> is a txHash, or txHash#outputIndex when a transaction made several
// vault outputs. Times accept ISO 8601 or "+N d|h|m" relative to now; amounts
// are ADA, with up to 6 decimals.

const ADA = 1_000_000n;

/** "1.5" → 1_500_000n lovelace. */
function parseAda(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!match) throw new Error(`Not an ADA amount: "${text}"`);
  const whole = BigInt(match[1]!) * ADA;
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0"));
  return whole + fraction;
}

function formatAda(lovelace: bigint): string {
  const whole = lovelace / ADA;
  const fraction = (lovelace % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction === "" ? `${whole}` : `${whole}.${fraction}`;
}

/** "30d", "12h", "45m", "90s" → ms. */
function parseDuration(text: string): number {
  const match = /^(\d+)([dhms])$/.exec(text.trim());
  if (!match) throw new Error(`Not a duration: "${text}" (use e.g. 30d, 12h, 45m)`);
  const value = Number(match[1]);
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }[match[2]!]!;
  return value * unit;
}

/** ISO 8601, or "+30d" for 30 days from now. */
function parseWhen(text: string): number {
  if (text.startsWith("+")) return Date.now() + parseDuration(text.slice(1));
  const time = Date.parse(text);
  if (!Number.isFinite(time)) throw new Error(`Not a time: "${text}"`);
  return time;
}

const iso = (time: number) => new Date(time).toISOString();

/** Parse "txHash" or "txHash#index". */
function parseRef(text: string): { txHash: string; index: number } {
  const [hash, index] = text.split("#");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`Not a tx hash: "${text}"`);
  return { txHash: hash, index: index === undefined ? 0 : Number(index) };
}

async function findVault(
  contract: VaultContract,
  ref: string,
): Promise<{ utxo: UTxO; datum: VaultDatum }> {
  const { txHash, index } = parseRef(ref);
  const utxo = await contract.getVaultUtxo(txHash, index);
  if (utxo === undefined) throw new Error(`No vault output ${txHash}#${index}`);
  const datum = await contract.readVault(utxo);
  if (datum === undefined) throw new Error(`${ref} is not a vault output`);
  return { utxo, datum };
}

function describe(datum: VaultDatum): string {
  const start = vestingStart(datum);
  const now = Date.now();
  const phase =
    now < datum.deadline
      ? `alive until ${iso(datum.deadline)}`
      : now < start
        ? `grace until ${iso(start)}`
        : now < start + datum.release
          ? `vesting until ${iso(start + datum.release)}`
          : "fully vested";
  const heirs = datum.heirs
    .map(
      (heir, index) =>
        `    #${index} ${heir.credential.kind}:${heir.credential.hash} ` +
        `${formatAda(heir.amount)} ADA, withdrawn ${formatAda(datum.withdrawn[index] ?? 0n)}`,
    )
    .join("\n");
  return [
    `  owner: ${datum.owner.kind}:${datum.owner.hash}`,
    `  deadline: ${iso(datum.deadline)}  grace: ${datum.grace} ms  release: ${datum.release} ms`,
    `  phase: ${phase}`,
    `  protected: ${formatAda(protectedLovelace(datum))} ADA`,
    "  heirs:",
    heirs,
  ].join("\n");
}

function printUtxo(ref: string, utxo: UTxO, datum: VaultDatum): void {
  console.log(`${ref}  ${formatAda(lovelaceOf(utxo))} ADA`);
  console.log(describe(datum));
}

function usage(): never {
  throw new Error(
    "usage: status | settings-init [delayMs] | pause | unpause | export-frontend [path] | list | " +
      "create --deadline <when> --grace <dur> --release <dur> --heartbeat <dur> " +
      "--lovelace <ada> --heir <address>:<ada> [--heir ...] | " +
      "check-in <ref> <when> | top-up <ref> <ada> | withdraw <ref> <ada> | " +
      "claim <ref> <heirIndex> | close <ref>",
  );
}

async function printStatus(): Promise<void> {
  const { hasBundledBlueprint, getBundledValidator } = await import("./contract.js");
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }
  const validator = getBundledValidator();
  console.log(`Bundled vault validator: ${validator.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createVaultContractFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      console.log(
        `  pending: pause_protocol = ${state.pending.paused} ` +
          `(apply after ${iso(state.pending.applyAfter)})`,
      );
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): VaultEnv {
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createVaultContractFromEnv({ env, deployment });
}

/**
 * Write the public deployment description the frontend reads at startup:
 * network, the Settings reference, and the derived vault address. It contains
 * only public chain data and key hashes, so the frontend can ship it.
 */
async function exportFrontend(
  outPath = "../frontend/public/deployment.json",
): Promise<void> {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  const { contract, settings } = await createVaultContractFromEnv({ env, deployment });
  const scripts = contract.getScripts();
  let paused: boolean | null = null;
  try {
    paused = (await settings.read()).paused;
  } catch {
    // The Settings UTxO may not be indexed yet; the frontend reads it live.
  }
  const data = {
    network: env.network,
    generatedAt: new Date().toISOString(),
    settings: settings.ref,
    vault: { scriptHash: scripts.scriptHash, address: scripts.address },
    settingsDeployment: deployment,
    paused,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`Wrote ${outPath}`);
  console.log(`Settings NFT: ${settings.ref.policyId}${settings.ref.tokenName}`);
  console.log(`Vault address: ${scripts.address}`);
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; vaults are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${iso(applyAfter)} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

type CreateArgs = {
  deadline: number;
  grace: number;
  release: number;
  heartbeat: number;
  lovelace: bigint;
  heirs: Heir[];
};

function parseCreateArgs(args: string[]): CreateArgs {
  const result: Partial<CreateArgs> & { heirs: Heir[] } = { heirs: [] };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (value === undefined) usage();
    switch (flag) {
      case "--deadline":
        result.deadline = parseWhen(value);
        break;
      case "--grace":
        result.grace = parseDuration(value);
        break;
      case "--release":
        result.release = parseDuration(value);
        break;
      case "--heartbeat":
        result.heartbeat = parseDuration(value);
        break;
      case "--lovelace":
        result.lovelace = parseAda(value);
        break;
      case "--heir": {
        const split = value.lastIndexOf(":");
        if (split < 0) throw new Error(`--heir wants <address>:<ada>, got "${value}"`);
        result.heirs.push({
          credential: { kind: "key", hash: keyHashOfAddress(value.slice(0, split)) },
          amount: parseAda(value.slice(split + 1)),
        });
        break;
      }
      default:
        throw new Error(`Unknown flag "${flag}"`);
    }
  }
  for (const key of ["deadline", "grace", "release", "heartbeat", "lovelace"] as const) {
    if (result[key] === undefined) throw new Error(`Missing --${key}`);
  }
  if (result.heirs.length === 0) throw new Error("Add at least one --heir");
  return result as CreateArgs;
}

function keyHashOfAddress(address: string): string {
  return resolvePaymentKeyHash(address);
}

async function create(args: string[]): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const params = parseCreateArgs(args);
  const built = await contract.createVault({
    heirs: params.heirs,
    deadline: params.deadline,
    grace: params.grace,
    release: params.release,
    maxHeartbeat: params.heartbeat,
    lovelace: params.lovelace,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  const utxo = await contract.getVaultUtxo(txHash);
  const datum = utxo && (await contract.readVault(utxo));
  console.log(`Vault created at ${contract.address}`);
  console.log(`  tx: ${txHash}`);
  console.log(`  ref: ${txHash}#0`);
  if (datum) console.log(describe(datum));
}

async function list(): Promise<void> {
  const { contract, provider } = await connect();
  const utxos = await provider.fetchAddressUTxOs(contract.address);
  if (utxos.length === 0) {
    console.log(`No vaults at ${contract.address}`);
    return;
  }
  for (const utxo of utxos) {
    const datum = await contract.readVault(utxo);
    if (datum === undefined) continue;
    printUtxo(`${utxo.input.txHash}#${utxo.input.outputIndex}`, utxo, datum);
  }
}

async function view(ref: string): Promise<void> {
  const { contract } = await connect();
  const { utxo, datum } = await findVault(contract, ref);
  printUtxo(ref, utxo, datum);
  const now = Date.now();
  datum.heirs.forEach((_, index) => {
    console.log(
      `  claimable now (heir ${index}): ` +
        `${formatAda(claimableAt(datum, index, now))} ADA`,
    );
  });
}

async function submit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function checkIn(ref: string, when: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const { utxo } = await findVault(contract, ref);
  const txHash = await submit(await contract.checkIn(utxo!, parseWhen(when)));
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Checked in; deadline extended. tx: ${txHash}`);
}

async function topUp(ref: string, ada: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const { utxo } = await findVault(contract, ref);
  const txHash = await submit(await contract.topUp(utxo!, parseAda(ada)));
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Topped up. tx: ${txHash}`);
}

async function withdraw(ref: string, ada: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const { utxo } = await findVault(contract, ref);
  const txHash = await submit(await contract.ownerWithdraw(utxo!, parseAda(ada)));
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Surplus withdrawn. tx: ${txHash}`);
}

async function claim(ref: string, index: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const { utxo, datum } = await findVault(contract, ref);
  const heirIndex = Number(index);
  const heir = datum.heirs[heirIndex];
  if (heir === undefined) throw new Error(`No heir at index ${index}`);
  const address = await wallet.getChangeAddress();
  const txHash = await submit(await contract.claim(utxo!, heirIndex, address));
  await waitForTx(provider, txHash, address);
  console.log(`Claimed the vested slice. tx: ${txHash}`);
}

async function close(ref: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const { utxo } = await findVault(contract, ref);
  const txHash = await submit(await contract.close(utxo!));
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Vault closed; funds returned to the owner. tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "export-frontend":
      await exportFrontend(args[0]);
      break;
    case "create":
      await create(args);
      break;
    case "list":
      await list();
      break;
    case "view":
      if (args.length < 1) usage();
      await view(args[0]!);
      break;
    case "check-in":
      if (args.length < 2) usage();
      await checkIn(args[0]!, args[1]!);
      break;
    case "top-up":
      if (args.length < 2) usage();
      await topUp(args[0]!, args[1]!);
      break;
    case "withdraw":
      if (args.length < 2) usage();
      await withdraw(args[0]!, args[1]!);
      break;
    case "claim":
      if (args.length < 2) usage();
      await claim(args[0]!, args[1]!);
      break;
    case "close":
      if (args.length < 1) usage();
      await close(args[0]!);
      break;
    default:
      usage();
  }
}

main().catch((err) => {
  // Mesh attaches the provider's refusal to `cause`/`details`; printing only
  // the top-level message hides the reason a transaction was rejected.
  const safe = (value: unknown): string =>
    JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? item.toString() : item,
    ) ?? String(value);
  const describe = (error: unknown): string => {
    if (!(error instanceof Error)) return String(error);
    const parts = [error.message];
    const { details, cause } = error as {
      details?: unknown;
      cause?: unknown;
    };
    if (details !== undefined) parts.push(`details: ${safe(details)}`);
    if (cause !== undefined && cause !== error) {
      parts.push(`cause: ${describe(cause)}`);
    }
    return parts.join("\n");
  };
  console.error(describe(err));
  process.exit(1);
});
