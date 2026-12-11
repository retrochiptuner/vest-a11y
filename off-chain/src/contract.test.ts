import { serializeData, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  assertVaultDatum,
  bundledBlueprint,
  claimableAt,
  decodeVaultDatum,
  getBundledValidator,
  hasBundledBlueprint,
  lovelaceOf,
  protectedLovelace,
  type SettingsRef,
  type VaultCredential,
  type VaultDatum,
  vaultDatumData,
  vestedAt,
  VaultContract,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so the script tests run only once the on-chain
// component has been built. They need no wallet or network — script
// parameterisation, datum encoding and vesting maths are pure.
const bundled = hasBundledBlueprint();

const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): VaultContract {
  return new VaultContract({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preview",
    settings,
  });
}

const OWNER: VaultCredential = {
  kind: "key",
  hash: "11111111111111111111111111111111111111111111111111111111",
};
const HEIR: VaultCredential = {
  kind: "key",
  hash: "22222222222222222222222222222222222222222222222222222222",
};
const SCRIPT_HEIR: VaultCredential = {
  kind: "script",
  hash: "33333333333333333333333333333333333333333333333333333333",
};

const DATUM: VaultDatum = {
  owner: OWNER,
  heirs: [
    { credential: HEIR, amount: 10_000_000n },
    { credential: SCRIPT_HEIR, amount: 5_000_000n },
  ],
  withdrawn: [2_000_000n, 0n],
  deadline: 1_700_000_000_000,
  grace: 86_400_000,
  release: 30 * 86_400_000,
  maxHeartbeat: 7 * 86_400_000,
};

function fakeUtxo(datum: VaultDatum, lovelace: bigint): UTxO {
  return {
    input: { ...SEED_UTXO },
    output: {
      address: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
      plutusData: serializeData(vaultDatumData(datum), "Mesh"),
    },
  } as UTxO;
}

describe("Vault off-chain", () => {
  it.runIf(bundled)("bundles the vault spending validator", () => {
    expect(getBundledValidator().length).toBeGreaterThan(0);
    expect(bundledBlueprint?.validators.map((v) => v.title)).toContain(
      "vault.vault.spend",
    );
  });

  it.runIf(bundled)("derives a script hash and address from the blueprint", () => {
    const scripts = offlineContract(settingsRef(0)).getScripts();
    // Script hash is a 28-byte blake2b-224 hash → 56 hex chars.
    expect(scripts.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    // Preview/preprod script addresses are bech32 with the `addr_test` HRP.
    expect(scripts.address.startsWith("addr_test")).toBe(true);
  });

  it.runIf(bundled)("binds the vault address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).getScripts();
    const b = offlineContract(settingsRef(1)).getScripts();
    expect(b.scriptHash).not.toBe(a.scriptHash);
    expect(b.address).not.toBe(a.address);
  });
});

describe("Vault datum", () => {
  it("round-trips through CBOR, including multi-credential heirs", () => {
    const utxo = fakeUtxo(DATUM, 17_000_000n);
    expect(decodeVaultDatum(utxo)).toEqual(DATUM);
    expect(lovelaceOf(utxo)).toBe(17_000_000n);
  });

  it("rejects a UTxO without an inline datum", () => {
    const utxo = fakeUtxo(DATUM, 1n);
    delete utxo.output.plutusData;
    expect(() => decodeVaultDatum(utxo)).toThrow(/no inline datum/);
  });

  it("validates the same invariants as the validator", () => {
    expect(() => assertVaultDatum(DATUM)).not.toThrow();
    expect(() => assertVaultDatum({ ...DATUM, heirs: [] })).toThrow(/at least one heir/);
    expect(() => assertVaultDatum({ ...DATUM, withdrawn: [] })).toThrow(/parallel/);
    expect(() => assertVaultDatum({ ...DATUM, release: 0 })).toThrow(/release/);
    expect(() => assertVaultDatum({ ...DATUM, maxHeartbeat: 0 })).toThrow(/heartbeat/);
    expect(() =>
      assertVaultDatum({ ...DATUM, heirs: [{ credential: HEIR, amount: 0n }], withdrawn: [0n] }),
    ).toThrow(/non-positive/);
  });
});

describe("Vesting maths", () => {
  const start = DATUM.deadline + DATUM.grace;

  it("pays nothing before the grace period ends", () => {
    expect(vestedAt(DATUM, 0, start - 1)).toBe(0n);
    expect(vestedAt(DATUM, 0, start)).toBe(0n);
  });

  it("vests linearly and floors to whole lovelace", () => {
    expect(vestedAt(DATUM, 0, start + DATUM.release / 2)).toBe(5_000_000n);
    expect(vestedAt(DATUM, 0, start + DATUM.release / 3)).toBe(3_333_333n);
  });

  it("caps at the heir's entitlement", () => {
    expect(vestedAt(DATUM, 0, start + DATUM.release)).toBe(10_000_000n);
    expect(vestedAt(DATUM, 0, start + DATUM.release * 10)).toBe(10_000_000n);
  });

  it("subtracts what was already withdrawn", () => {
    expect(claimableAt(DATUM, 0, start + DATUM.release)).toBe(8_000_000n);
    expect(claimableAt(DATUM, 1, start + DATUM.release)).toBe(5_000_000n);
  });

  it("protects every heir's remaining entitlement", () => {
    // 10 - 2 + 5 - 0
    expect(protectedLovelace(DATUM)).toBe(13_000_000n);
  });
});
