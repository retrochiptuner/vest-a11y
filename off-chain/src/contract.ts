import {
  applyParamsToScript,
  type Asset,
  type BuiltTx,
  builtinByteString,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  guard,
  networkConfig,
  type NetworkInput,
  output,
  referenceInput,
  resolvePaymentKeyHash,
  resolveScriptHash,
  slotToBeginUnixTime,
  spend,
  TxBuilder,
  type TxWallet,
  unixTimeToEnclosingSlot,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the VestA11y inheritance vault, gated
// by the contracts-library Settings protocol. This module has no Node-only
// dependencies (no `fs`), so a browser frontend imports it as it is. The
// on-chain blueprint is bundled at build time from ../blueprint/plutus.json
// (see scripts/bundle-blueprint.mjs), so the contract always knows its
// validator — consumers never supply it.
//
// On chain (`on-chain/validators/vault.ak`) the vault keeps ADA for a set of
// heirs. The owner checks in before `deadline`; after `deadline + grace` each
// heir's entitlement vests linearly over `release` and can be claimed. Claims
// and surplus withdrawals read the Settings UTxO (a reference input) and are
// refused while `pause_protocol` is true.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signature tolerates the
 * many other fields a real plutus.json carries (preamble, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * The Settings instance the vaults are gated by: the settings NFT
 * (policy id + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * A party the vault trusts, as the on-chain `Credential`: a verification key
 * hash (`kind: "key"`) or a script hash (`kind: "script"`).
 *
 * The off-chain v1 supports key credentials end to end. Script credentials are
 * accepted by the validator (they authorise through the withdraw-0 pattern),
 * but no transaction builder here withdraws from a script, so the methods
 * reject them instead of building a transaction that cannot pass.
 */
export type VaultCredential =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

/** One heir and the lovelace reserved for them. */
export type Heir = {
  credential: VaultCredential;
  amount: bigint;
};

/** The vault state, mirroring `VaultDatum` in vault.ak. Times are POSIX ms. */
export type VaultDatum = {
  owner: VaultCredential;
  heirs: Heir[];
  /** Parallel to `heirs`: the total already paid to each heir. */
  withdrawn: bigint[];
  /** The owner must check in before this time. */
  deadline: number;
  /** How long after the deadline the owner may still reverse a false alarm. */
  grace: number;
  /** How long the heirs' entitlements take to vest, from deadline + grace. */
  release: number;
  /** The longest a single check-in may extend the deadline. */
  maxHeartbeat: number;
};

/** What a spend may do, mirroring `VaultAction` in vault.ak. */
export type VaultAction =
  | { kind: "checkIn"; newDeadline: number }
  | { kind: "topUp" }
  | { kind: "ownerWithdraw"; amount: bigint }
  | { kind: "claim"; heirIndex: number }
  | { kind: "close" };

/** The parameterised script and its derived identifiers. */
export type VaultScripts = {
  /** The vault script with the Settings parameters applied. */
  vaultScript: string;
  /** Its blake2b-224 hash, 28 bytes in hex. */
  scriptHash: string;
  /** The script address on the contract's network. */
  address: string;
};

/**
 * Derive the vault script, its hash and address from a Settings instance,
 * without a wallet or a chain connection. A read-only frontend uses this to
 * find the vaults before the user connects a wallet.
 */
export function vaultScriptsFor(
  settings: SettingsRef,
  network: NetworkInput,
): VaultScripts {
  const vaultScript = applyParamsToScript(
    getBundledValidator(),
    [
      builtinByteString(settings.policyId),
      builtinByteString(settings.tokenName),
    ],
    "JSON",
  );
  return {
    vaultScript,
    scriptHash: resolveScriptHash(vaultScript, LANGUAGE_VERSION),
    address: new TxBuilder({ network }).scriptAddress({
      code: vaultScript,
      version: LANGUAGE_VERSION,
    }),
  };
}

// Aiken prefixes validator titles with their module name, e.g.
// "vault.vault.spend". We match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the vault spending validator out of a blueprint. */
export function getVaultValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "vault.spend");
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The vault validator bundled at build time. Throws if none was bundled — run
 * the on-chain build, then the off-chain `just build`.
 */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getVaultValidator(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, …) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type VaultProvider = IFetcher & ISubmitter;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 *
 * Providers disagree on the unit (Koios reports seconds, Yaci milliseconds),
 * and a timestamp scaled wrong by 1000 lands in the far future, so pick the
 * unit by magnitude.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = fetcher.fetchLatestBlock
    ? await fetcher.fetchLatestBlock()
    : await fetcher.get("blocks/latest");
  const time = Number(block.time);
  if (!Number.isFinite(time)) throw new Error("The provider returned no block time");
  return time > 1e12 ? time : time * 1000;
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

// ----------------------------- Plutus data -----------------------------------

/**
 * The JSON shape Mesh's `deserializeDatum` returns: constructors as
 * `{ constructor, fields }`, lists as `{ list }`, integers as `{ int }` and
 * byte strings as `{ bytes }` in hex.
 */
export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { list: PlutusJson[] }
  | { int: number | string | bigint }
  | { bytes: string }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

function credentialData(credential: VaultCredential): Data {
  return {
    alternative: credential.kind === "key" ? 0 : 1,
    fields: [credential.hash],
  };
}

/** Encode a vault datum as the Plutus data the validator decodes. */
export function vaultDatumData(datum: VaultDatum): Data {
  return {
    alternative: 0,
    fields: [
      credentialData(datum.owner),
      datum.heirs.map((heir) => ({
        alternative: 0,
        fields: [credentialData(heir.credential), heir.amount],
      })),
      datum.withdrawn.map((amount) => amount),
      BigInt(datum.deadline),
      BigInt(datum.grace),
      BigInt(datum.release),
      BigInt(datum.maxHeartbeat),
    ],
  };
}

/** Encode a vault redeemer as the Plutus data the validator decodes. */
export function vaultActionData(action: VaultAction): Data {
  switch (action.kind) {
    case "checkIn":
      return { alternative: 0, fields: [BigInt(action.newDeadline)] };
    case "topUp":
      return { alternative: 1, fields: [] };
    case "ownerWithdraw":
      return { alternative: 2, fields: [action.amount] };
    case "claim":
      return { alternative: 3, fields: [BigInt(action.heirIndex)] };
    case "close":
      return { alternative: 4, fields: [] };
  }
}

function constr(
  json: PlutusJson,
  what: string,
): { constructor: number; fields: PlutusJson[] } {
  if (!("constructor" in json)) {
    throw new Error(`Expected a constructor for ${what}`);
  }
  const value = json as { constructor: number | bigint; fields?: PlutusJson[] };
  if (!Array.isArray(value.fields)) {
    throw new Error(`Expected a constructor for ${what}`);
  }
  return { constructor: Number(value.constructor), fields: value.fields };
}

function intOf(json: PlutusJson, what: string): number {
  if (!("int" in json)) throw new Error(`Expected an integer for ${what}`);
  const value = Number(json.int);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${what} is not a safe integer: ${String(json.int)}`);
  }
  return value;
}

function bigintOf(json: PlutusJson, what: string): bigint {
  if (!("int" in json)) throw new Error(`Expected an integer for ${what}`);
  return BigInt(json.int);
}

function bytesOf(json: PlutusJson, what: string): string {
  if (!("bytes" in json)) throw new Error(`Expected bytes for ${what}`);
  return json.bytes;
}

function listOf(json: PlutusJson, what: string): PlutusJson[] {
  if (!("list" in json) || !Array.isArray(json.list)) {
    throw new Error(`Expected a list for ${what}`);
  }
  return json.list;
}

function credentialOf(json: PlutusJson, what: string): VaultCredential {
  const value = constr(json, what);
  const hash = bytesOf(value.fields[0] ?? {}, what);
  if (value.constructor === 0) return { kind: "key", hash };
  if (value.constructor === 1) return { kind: "script", hash };
  throw new Error(`Unknown credential constructor ${value.constructor} for ${what}`);
}

/** Decode the inline datum of a vault UTxO. */
export function decodeVaultDatum(utxo: UTxO): VaultDatum {
  const cbor = utxo.output.plutusData;
  if (!cbor) {
    throw new Error(
      `UTxO ${utxo.input.txHash}#${utxo.input.outputIndex} holds no inline datum; ` +
        "it is not a vault output.",
    );
  }
  const root = constr(deserializeDatum<PlutusJson>(cbor), "the vault datum");
  const fields = root.fields;
  if (fields.length !== 7) {
    throw new Error(`A vault datum has 7 fields, found ${fields.length}`);
  }
  const heirs = listOf(fields[1]!, "heirs").map((entry) => {
    const heir = constr(entry, "an heir");
    return {
      credential: credentialOf(heir.fields[0]!, "an heir credential"),
      amount: bigintOf(heir.fields[1]!, "an heir amount"),
    };
  });
  const withdrawn = listOf(fields[2]!, "withdrawn").map((entry) =>
    bigintOf(entry, "a withdrawn amount"),
  );
  return {
    owner: credentialOf(fields[0]!, "the owner"),
    heirs,
    withdrawn,
    deadline: intOf(fields[3]!, "the deadline"),
    grace: intOf(fields[4]!, "the grace period"),
    release: intOf(fields[5]!, "the release period"),
    maxHeartbeat: intOf(fields[6]!, "the max heartbeat"),
  };
}

// ------------------------------- Value maths ---------------------------------

const LOVELACE = "lovelace";

function amountToValue(amount: Asset[]): Record<string, bigint> {
  const value: Record<string, bigint> = {};
  for (const asset of amount) {
    value[asset.unit] = (value[asset.unit] ?? 0n) + BigInt(asset.quantity);
  }
  return value;
}

/** The lovelace held by a UTxO. */
export function lovelaceOf(utxo: UTxO): bigint {
  return amountToValue(utxo.output.amount)[LOVELACE] ?? 0n;
}

/** A UTxO's value as Mesh's unit-keyed form, with `lovelace` replaced. */
export function valueWithLovelace(
  utxo: UTxO,
  lovelace: bigint,
): Record<string, bigint> {
  return { ...amountToValue(utxo.output.amount), [LOVELACE]: lovelace };
}

/** Lovelace the vault must keep for the heirs: their remaining entitlements. */
export function protectedLovelace(datum: VaultDatum): bigint {
  return datum.heirs.reduce(
    (total, heir, index) =>
      total + heir.amount - (datum.withdrawn[index] ?? 0n),
    0n,
  );
}

/** When vesting starts: the end of the grace period. */
export function vestingStart(datum: VaultDatum): number {
  return datum.deadline + datum.grace;
}

/**
 * How much of heir `index`'s entitlement has vested at `now` (POSIX ms),
 * floored to whole lovelace. Mirrors `vested` in vault.ak.
 */
export function vestedAt(
  datum: VaultDatum,
  index: number,
  now: number,
): bigint {
  const heir = datum.heirs[index];
  if (heir === undefined) throw new Error(`No heir at index ${index}`);
  const start = vestingStart(datum);
  if (now <= start) return 0n;
  if (now >= start + datum.release) return heir.amount;
  return (heir.amount * BigInt(now - start)) / BigInt(datum.release);
}

/** What heir `index` can claim at `now`: vested minus already withdrawn. */
export function claimableAt(
  datum: VaultDatum,
  index: number,
  now: number,
): bigint {
  const taken = datum.withdrawn[index];
  if (taken === undefined) throw new Error(`No heir at index ${index}`);
  return vestedAt(datum, index, now) - taken;
}

// -------------------------------- Contract -----------------------------------

export type VaultContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: VaultProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Addresses and validity are checked
   * against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause claims and withdrawals. */
  settings: SettingsRef;
};

export type CreateVaultParams = {
  /** Defaults to the payer wallet's payment key. */
  owner?: VaultCredential;
  heirs: Heir[];
  /** POSIX ms; the owner must check in before this time. */
  deadline: number;
  /** Grace window after the deadline (ms) in which the owner can still act. */
  grace: number;
  /** Vesting duration for the heirs (ms), from deadline + grace. */
  release: number;
  /** The furthest a single check-in may push the deadline (ms). */
  maxHeartbeat: number;
  /** Lovelace to lock now. */
  lovelace: bigint;
};

/** Whether a credential authorises by signing (the only kind built here). */
function keyHashOf(credential: VaultCredential, what: string): string {
  if (credential.kind !== "key") {
    throw new Error(
      `${what} authorises through a script; this off-chain build only drives key ` +
        "credentials (script credentials need a withdraw-0 witness).",
    );
  }
  return credential.hash;
}

function assertAddressMatches(
  address: string,
  credential: VaultCredential,
  what: string,
): void {
  const parsed = deserializeAddress(address);
  const hash =
    credential.kind === "key" ? parsed.pubKeyHash : parsed.scriptHash;
  if (hash !== credential.hash) {
    throw new Error(
      `${what} ${address} does not pay ${credential.kind} ${credential.hash}`,
    );
  }
}

/**
 * Structural checks matching `well_formed` in vault.ak, so an invalid vault is
 * refused before it locks funds that could never be spent.
 */
export function assertVaultDatum(datum: VaultDatum): void {
  if (datum.heirs.length === 0) throw new Error("A vault needs at least one heir");
  if (datum.heirs.length !== datum.withdrawn.length) {
    throw new Error("`withdrawn` must be parallel to `heirs`");
  }
  datum.heirs.forEach((heir, index) => {
    if (heir.amount <= 0n) throw new Error(`Heir ${index} has a non-positive amount`);
    const taken = datum.withdrawn[index]!;
    if (taken < 0n || taken > heir.amount) {
      throw new Error(`Heir ${index} has an impossible withdrawn amount ${taken}`);
    }
  });
  if (datum.grace < 0) throw new Error("The grace period cannot be negative");
  if (datum.release <= 0) throw new Error("The release period must be positive");
  if (datum.maxHeartbeat <= 0) throw new Error("The heartbeat must be positive");
  if (!Number.isSafeInteger(datum.deadline) || !Number.isSafeInteger(datum.grace)) {
    throw new Error("Times must be whole POSIX milliseconds");
  }
}

export class VaultContract {
  private readonly provider: VaultProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly network: NetworkInput;
  private readonly builder: TxBuilder;
  private readonly slotConfig: ReturnType<typeof networkConfig>["slotConfig"];
  private readonly scripts: VaultScripts;

  constructor(input: VaultContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.network = input.network;
    // One builder builds every vault transaction. It reads protocol
    // parameters and cost models from the provider, and works out the scripts'
    // execution units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.slotConfig = networkConfig(input.network).slotConfig;
    this.scripts = this.getScripts();
  }

  /** The parameterised vault script, its hash and address. Pure. */
  getScripts(): VaultScripts {
    return vaultScriptsFor(this.settings, this.network);
  }

  /** The Settings instance this vault is bound to. */
  get settingsRef(): SettingsRef {
    return this.settings;
  }

  /** The vault's script address. */
  get address(): string {
    return this.scripts.address;
  }

  /**
   * The slot containing `time` (its start is <= time). For the transaction's
   * lower bound that makes the check the most lenient: "now" is the start of
   * this slot.
   */
  private enclosingSlot(time = Date.now()): number {
    return unixTimeToEnclosingSlot(time, this.slotConfig);
  }

  /** The first slot whose start is at or after `time`. */
  private slotAtOrAfter(time: number): number {
    const enclosing = unixTimeToEnclosingSlot(time, this.slotConfig);
    return slotToBeginUnixTime(enclosing, this.slotConfig) >= time
      ? enclosing
      : enclosing + 1;
  }

  /** The POSIX time the ledger gives a slot; the script sees this as "now". */
  private slotTime(slot: number): number {
    return slotToBeginUnixTime(slot, this.slotConfig);
  }

  /**
   * The validity range for an action that must land before `end` (the end of
   * the grace period). The lower bound sits a minute in the past because the
   * provider's node can lag the wall clock; the upper bound is capped inside
   * the window, so the whole range — not just its start — is before `end`.
   *
   * Both bounds come from the chain's clock, not the host's: a devnet can run
   * minutes ahead of it. The upper bound is also kept only a few minutes out:
   * a node refuses a range that reaches past its era forecast horizon, which
   * on a freshly started devnet is only minutes away, and three minutes are
   * plenty for a block.
   */
  private async beforeEnd(end: number): Promise<{
    invalidBefore: number;
    invalidHereafter: number;
  }> {
    const now = await chainTime(this.provider);
    const slot = this.enclosingSlot(now);
    const invalidBefore = Math.max(0, slot - 60);
    const invalidHereafter = Math.min(
      this.enclosingSlot(now + 180_000),
      this.enclosingSlot(end),
    );
    if (invalidHereafter <= invalidBefore) {
      throw new Error(
        "The grace period ends too soon to build a transaction that lands inside it",
      );
    }
    return { invalidBefore, invalidHereafter };
  }

  private spendPart(utxo: UTxO, action: VaultAction) {
    return spend.plutus({
      utxo,
      script: { code: this.scripts.vaultScript, version: LANGUAGE_VERSION },
      redeemer: { data: vaultActionData(action) },
      label: "vault",
    });
  }

  private signerPart(credential: VaultCredential, what: string) {
    return guard.pubKey({ keyHash: keyHashOf(credential, what) });
  }

  /** The single output that must continue the vault with `datum`. */
  private continuation(utxo: UTxO, datum: VaultDatum, lovelace: bigint) {
    return output({
      address: this.scripts.address,
      value: valueWithLovelace(utxo, lovelace),
      datum: { type: "inline", data: vaultDatumData(datum) },
      label: "continuation",
    });
  }

  private payout(address: string, lovelace: bigint) {
    return output({ address, value: { lovelace }, label: "payout" });
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    return utxo;
  }

  /**
   * Build a transaction that locks `lovelace` for the heirs. The owner
   * defaults to the payer's payment key. Returns the built, UNSIGNED
   * transaction: `await built.sign()` then `await built.submit()`, or hand
   * `built.tx` to your own signer.
   */
  createVault = async (params: CreateVaultParams): Promise<BuiltTx> => {
    const payer = await this.builder.readPayer(this.wallet);
    const datum: VaultDatum = {
      owner:
        params.owner ?? {
          kind: "key",
          hash: resolvePaymentKeyHash(payer.changeAddress),
        },
      heirs: params.heirs,
      withdrawn: params.heirs.map(() => 0n),
      deadline: params.deadline,
      grace: params.grace,
      release: params.release,
      maxHeartbeat: params.maxHeartbeat,
    };
    assertVaultDatum(datum);
    if (!(datum.deadline > Date.now())) {
      throw new Error("The deadline must be in the future");
    }
    if (params.lovelace <= 0n) throw new Error("Lock a positive amount of lovelace");

    return this.builder.build(
      [
        output({
          address: this.scripts.address,
          value: { lovelace: params.lovelace },
          datum: { type: "inline", data: vaultDatumData(datum) },
          label: "vault",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Extend the deadline. Allowed until the end of the grace period, and by at
   * most the datum's `maxHeartbeat` at a time. The owner must sign.
   */
  checkIn = async (utxo: UTxO, newDeadline: number): Promise<BuiltTx> => {
    const datum = decodeVaultDatum(utxo);
    const end = datum.deadline + datum.grace;
    const bounds = await this.beforeEnd(end);
    // The validator reads `now` from the declared lower bound, not the
    // inclusion time; use the same instant for the heartbeat checks.
    const now = this.slotTime(bounds.invalidBefore);
    if (now > end) {
      throw new Error("The grace period is over; the vault can no longer be revived");
    }
    if (!(newDeadline > now)) {
      throw new Error("The new deadline must be after the transaction's lower bound");
    }
    if (newDeadline > now + datum.maxHeartbeat) {
      throw new Error(
        `A check-in may extend the deadline by at most ${datum.maxHeartbeat} ms`,
      );
    }
    const updated: VaultDatum = { ...datum, deadline: newDeadline };
    return this.builder.build(
      [
        this.signerPart(datum.owner, "The owner"),
        this.spendPart(utxo, { kind: "checkIn", newDeadline }),
        this.continuation(utxo, updated, lovelaceOf(utxo)),
        validity(bounds),
      ],
      { payer: this.wallet },
    );
  };

  /** Add lovelace without changing the datum. The owner must sign. */
  topUp = async (utxo: UTxO, extraLovelace: bigint): Promise<BuiltTx> => {
    const datum = decodeVaultDatum(utxo);
    if (extraLovelace <= 0n) throw new Error("Top up with a positive amount");
    return this.builder.build(
      [
        this.signerPart(datum.owner, "The owner"),
        this.spendPart(utxo, { kind: "topUp" }),
        this.continuation(utxo, datum, lovelaceOf(utxo) + extraLovelace),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Withdraw surplus lovelace the heirs are not entitled to. Refused while the
   * protocol is paused. The owner must sign.
   */
  ownerWithdraw = async (
    utxo: UTxO,
    amount: bigint,
    options: { payoutAddress?: string } = {},
  ): Promise<BuiltTx> => {
    const datum = decodeVaultDatum(utxo);
    const payer = await this.builder.readPayer(this.wallet);
    const payoutAddress = options.payoutAddress ?? payer.changeAddress;
    assertAddressMatches(payoutAddress, datum.owner, "The payout address");

    const own = lovelaceOf(utxo);
    const surplus = own - protectedLovelace(datum);
    if (amount <= 0n) throw new Error("Withdraw a positive amount");
    if (amount > surplus) {
      throw new Error(
        `Only ${surplus} lovelace is surplus; ${amount} would eat into the heirs' entitlements`,
      );
    }
    return this.builder.build(
      [
        this.signerPart(datum.owner, "The owner"),
        this.spendPart(utxo, { kind: "ownerWithdraw", amount }),
        this.payout(payoutAddress, amount),
        this.continuation(utxo, datum, own - amount),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Claim the newly vested slice of heir `heirIndex`'s entitlement and pay it
   * to `heirAddress` (whose payment credential must be the heir's). The heir
   * must sign. Refused while the protocol is paused.
   */
  claim = async (
    utxo: UTxO,
    heirIndex: number,
    heirAddress: string,
    now?: number,
  ): Promise<BuiltTx> => {
    const datum = decodeVaultDatum(utxo);
    const heir = datum.heirs[heirIndex];
    if (heir === undefined) throw new Error(`No heir at index ${heirIndex}`);
    assertAddressMatches(heirAddress, heir.credential, "The heir address");

    // The validator reads "now" from the validity range's lower bound, so
    // compute the vesting at the exact time the script will see. Do not clamp
    // the lower bound to the vesting start: a claim attempted before then must
    // fail here, instead of silently building a transaction the chain will
    // reject until later.
    const at0 =
      now ??
      Number(
        (
          this.provider.fetchLatestBlock
            ? await this.provider.fetchLatestBlock()
            : await this.provider.get("blocks/latest")
        ).time,
      ) * 1000;
    const start = vestingStart(datum);
    const slot = this.slotAtOrAfter(at0);
    const at = this.slotTime(slot);
    const claimable = vestedAt(datum, heirIndex, at);
    const payout = claimable - (datum.withdrawn[heirIndex] ?? 0n);
    if (payout <= 0n) {
      throw new Error(
        at0 < start
          ? `Vesting starts at ${new Date(start).toISOString()}`
          : "Nothing new has vested yet",
      );
    }
    const own = lovelaceOf(utxo);
    if (payout > own) {
      throw new Error(`The vault holds ${own} lovelace, less than the ${payout} payout`);
    }
    const updated: VaultDatum = {
      ...datum,
      withdrawn: datum.withdrawn.map((value, index) =>
        index === heirIndex ? claimable : value,
      ),
    };
    return this.builder.build(
      [
        this.signerPart(heir.credential, "The heir"),
        this.spendPart(utxo, { kind: "claim", heirIndex }),
        this.payout(heirAddress, payout),
        this.continuation(utxo, updated, own - payout),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        validity({ from: at }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Take everything back, but only before the grace period ends. After that
   * the heirs' rights win. The owner must sign.
   */
  close = async (
    utxo: UTxO,
    options: { payoutAddress?: string } = {},
  ): Promise<BuiltTx> => {
    const datum = decodeVaultDatum(utxo);
    const payer = await this.builder.readPayer(this.wallet);
    const payoutAddress = options.payoutAddress ?? payer.changeAddress;
    assertAddressMatches(payoutAddress, datum.owner, "The payout address");
    const end = datum.deadline + datum.grace;
    // Compare against the chain's time, not the host's: a clock-skewed client
    // should give the same answer the node and the validator will.
    if ((await chainTime(this.provider)) > end) {
      throw new Error("The grace period is over; the vault belongs to the heirs");
    }
    return this.builder.build(
      [
        this.signerPart(datum.owner, "The owner"),
        this.spendPart(utxo, { kind: "close" }),
        this.payout(payoutAddress, lovelaceOf(utxo)),
        validity(await this.beforeEnd(end)),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Find the vault UTxO a transaction produced: the output at the vault
   * address carrying an inline datum. `index` picks among several.
   */
  getVaultUtxo = async (txHash: string, index = 0): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.filter(
      (u) =>
        u.output.address === this.scripts.address &&
        u.output.plutusData !== undefined,
    )[index];
  };

  /** Read a vault UTxO's datum, or undefined when it is not a vault output. */
  readVault = async (utxo: UTxO): Promise<VaultDatum | undefined> => {
    try {
      return decodeVaultDatum(utxo);
    } catch {
      return undefined;
    }
  };
}
