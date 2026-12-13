import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type Asset,
  type BuiltTx,
  MeshWallet,
  resolvePaymentKeyHash,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { VaultContract, hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test against a real local devnet (Yaci DevKit): the
// whole vault lifecycle, including the Settings pause gate.
//
// It runs ONLY when a devnet is available and the on-chain blueprint has been
// built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Vault + Settings on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MINUTE = 60_000;

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (err) {
    // A refusal from the node explains itself on `cause`; without it a CI
    // failure only says "the ledger refused the transaction".
    const { cause } = err as { cause?: unknown };
    console.log("[e2e] submit refused:", err);
    if (cause !== undefined) console.log("[e2e] submit cause:", cause);
    throw err;
  }
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

function lovelaceOf(amount: Asset[]): bigint {
  return BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

async function balance(provider: YaciProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((total, u) => total + lovelaceOf(u.output.amount), 0n);
}

/** A fresh throwaway wallet funded from the devnet faucet. */
async function fundedWallet(provider: YaciProvider, topUps: string[]): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of topUps) {
    // Yaci's admin top-up can answer 500 ("Topup failed") while the devnet is
    // still starting; retry with backoff before giving up.
    let last: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        break;
      } catch (err) {
        last = err;
        if (attempt >= 4) throw last;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  }
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= topUps.length,
  );
  return wallet;
}

(canRun ? describe : describe.skip)("Vault + Settings on a Yaci devnet", () => {
  it("pays heirs only after the grace period, and pauses claims", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // NOTE: Yaci's topup amount is in ADA, not lovelace. A separate small UTxO
    // is kept for collateral, as the builder wants one that holds only ADA.
    const owner = await fundedWallet(provider, ["10", "5000", "5000"]);
    const heir = await fundedWallet(provider, ["10", "1000"]);
    const ownerAddress = await owner.getChangeAddress();
    const heirAddress = await heir.getChangeAddress();
    const heirKey = resolvePaymentKeyHash(heirAddress);

    /**
     * Submit and wait until the payer's address index lists the change. A
     * transaction built before the wallet sees the previous change selects
     * inputs that are already spent, and the node refuses it.
     */
    const submit = async (built: BuiltTx, address = ownerAddress): Promise<string> => {
      const hash = await signAndSubmit(built);
      await waitForTx(provider, hash, address);
      return hash;
    };

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const settingsInput = { provider, wallet: owner, network };

    // Launch the Settings instance, unpaused.
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await submit(launch.built);
    const settings = new ProtocolSettings({ ...settingsInput, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ paused: false, pending: null });
    console.log("[e2e] Settings launched");

    const ownerContract = new VaultContract({
      provider,
      network,
      wallet: owner,
      settings: settings.ref,
    });
    const heirContract = new VaultContract({
      provider,
      network,
      wallet: heir,
      settings: settings.ref,
    });
    expect(heirContract.address).toBe(ownerContract.address);

    const setPaused = async (paused: boolean) => {
      console.log(`[e2e] proposing paused=${paused}`);
      const proposal = await settings.proposePaused(paused);
      await submit(proposal.built);
      await waitUntil(provider, proposal.applyAfter);
      await submit(await settings.apply());
      expect(await settings.read()).toEqual({ paused, pending: null });
      console.log(`[e2e] paused=${paused}`);
    };

    // --- Vault A: the owner's full lifecycle -------------------------------
    // The deadline is ten minutes out, so the check-in, top-up, surplus and
    // pause checks never race it, even if the devnet clock runs ahead of the
    // host. The claim boundary is exercised on a second, short-lived vault, so
    // the test never has to sleep for minutes.
    const now0 = await chainTime(provider);
    const create = await ownerContract.createVault({
      heirs: [{ credential: { kind: "key", hash: heirKey }, amount: 6_000_000n }],
      deadline: now0 + 10 * MINUTE,
      grace: 5 * MINUTE,
      release: 60 * MINUTE,
      maxHeartbeat: 60 * MINUTE,
      lovelace: 12_000_000n,
    });
    await submit(create);
    let ref = create.txHash;
    let utxo = await ownerContract.getVaultUtxo(ref);
    expect(utxo, "the create tx should produce a vault UTxO").toBeDefined();
    expect(await ownerContract.readVault(utxo!)).toMatchObject({
      deadline: now0 + 10 * MINUTE,
      grace: 5 * MINUTE,
      release: 60 * MINUTE,
      withdrawn: [0n],
    });
    expect(await balance(provider, ownerContract.address)).toBe(12_000_000n);
    console.log("[e2e] vault created");

    // --- Owner keeps it alive ----------------------------------------------
    const newDeadline = now0 + 11 * MINUTE;
    const checkIn = await ownerContract.checkIn(utxo!, newDeadline);
    await submit(checkIn);
    ref = checkIn.txHash;
    utxo = await ownerContract.getVaultUtxo(ref);
    expect((await ownerContract.readVault(utxo!))?.deadline).toBe(newDeadline);
    console.log("[e2e] checked in");

    const topUp = await ownerContract.topUp(utxo!, 2_000_000n);
    await submit(topUp);
    ref = topUp.txHash;
    utxo = await ownerContract.getVaultUtxo(ref);
    expect(await balance(provider, ownerContract.address)).toBe(14_000_000n);

    // Surplus is what remains above the heir's 6 ADA.
    const withdraw = await ownerContract.ownerWithdraw(utxo!, 1_000_000n);
    await submit(withdraw);
    ref = withdraw.txHash;
    utxo = await ownerContract.getVaultUtxo(ref);
    expect(await balance(provider, ownerContract.address)).toBe(13_000_000n);
    // The heir's entitlement is untouchable, even offline.
    await expect(ownerContract.ownerWithdraw(utxo!, 8_000_000n)).rejects.toThrow(
      /surplus/,
    );
    console.log("[e2e] topped up and withdrew surplus");

    // --- Paused: claims and surplus withdrawals are refused ----------------
    await setPaused(true);
    await expect(ownerContract.ownerWithdraw(utxo!, 1_000_000n)).rejects.toThrow();
    await setPaused(false);

    // --- The heir's right only starts after deadline + grace --------------
    const datum = (await ownerContract.readVault(utxo!))!;
    const start = datum.deadline + datum.grace;
    // Pass an explicit time: the guard must be deterministic even when the
    // host clock and the devnet clock have drifted apart.
    await expect(
      heirContract.claim(utxo!, 0, heirAddress, start - 60_000),
    ).rejects.toThrow(/Vesting starts/);
    console.log("[e2e] early claim refused");

    // --- Close: the owner takes the vault back before the grace ends -------
    const ownerBefore = await balance(provider, ownerAddress);
    const close = await ownerContract.close(utxo!);
    await submit(close);
    expect(await balance(provider, ownerContract.address)).toBe(0n);
    // The vault's 13 ADA go back to the owner (who pays the fee).
    expect(await balance(provider, ownerAddress)).toBeGreaterThan(ownerBefore);
    console.log("[e2e] vault closed");

    // --- Claim: a second vault whose grace has already ended ---------------
    const now1 = await chainTime(provider);
    const second = await ownerContract.createVault({
      heirs: [{ credential: { kind: "key", hash: heirKey }, amount: 6_000_000n }],
      deadline: now1 + 15_000,
      grace: 0,
      release: 1,
      maxHeartbeat: 60 * MINUTE,
      lovelace: 8_000_000n,
    });
    await submit(second);
    let claimable = await ownerContract.getVaultUtxo(second.txHash);
    const secondDatum = (await ownerContract.readVault(claimable!))!;
    await waitUntil(
      provider,
      secondDatum.deadline + secondDatum.grace + secondDatum.release + 2_000,
    );
    console.log("[e2e] vesting complete");

    const heirBefore = await balance(provider, heirAddress);
    // Use the chain's time, the same clock the validator sees.
    const claim = await heirContract.claim(
      claimable!,
      0,
      heirAddress,
      await chainTime(provider),
    );
    await submit(claim, heirAddress);
    claimable = await ownerContract.getVaultUtxo(claim.txHash);
    const heirAfter = await balance(provider, heirAddress);
    expect(heirAfter - heirBefore).toBeGreaterThan(5_000_000n);
    expect((await ownerContract.readVault(claimable!))?.withdrawn).toEqual([6_000_000n]);
    // 8 ADA - 6 ADA paid out.
    expect(await balance(provider, ownerContract.address)).toBe(2_000_000n);
    console.log("[e2e] heir claimed");

    // Once the grace period is over, the owner cannot close it any more.
    await expect(ownerContract.close(claimable!)).rejects.toThrow(/belongs to the heirs/);
    console.log("[e2e] late close refused");
  }, 900_000);
});
