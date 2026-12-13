# VestA11y Vault — Specification

> Status: Draft v1 · Contract: `vault` · This document defines *what* the contract does.
> The implementation lives in [`on-chain/validators/vault.ak`](../on-chain/validators/vault.ak).

## 1. Summary

A **VestA11y vault** locks ADA on behalf of an **owner** and names a list of
**heirs**, each with a fixed entitle­ment in lovelace. The owner proves they are
alive by *checking in* before a deadline. If they stop checking in, the vault
enters a **grace period**, and after it the heirs' entitlements vest linearly
over a **release window**, so an heir can withdraw their share gradually.

The product goal is a *digital inheritance switch* that a blind or
low-vision user can operate with a screen reader: a few large buttons, spoken
status, and plain-language explanations of every transaction.

## 2. Actors

| Actor | Role |
|---|---|
| **Owner** | Locks the funds, names heirs, checks in, tops up, withdraws surplus, may close the vault while it is still alive. |
| **Heir** | One of up to `MAX_HEIRS` credentials with a fixed lovelace entitlement. After the grace period they claim the newly vested part of their entitlement. Authority is a `Credential`: a key signs, a script is invoked (withdraw-0), exactly as in `contracts-library` authorization. |
| **Protocol admin** | Controls the `contracts-library` Settings instance used as a circuit breaker; can pause claims and surplus withdrawals. |

## 3. State

A vault is a single UTxO at the `vault` script address with an **inline** datum:

```text
VaultDatum
  owner            : Credential
  heirs            : List<Heir>          -- fixed at creation, 1..MAX_HEIRS entries
  withdrawn        : List<Int>           -- parallel to heirs; total lovelace each heir already took
  deadline         : Int                 -- POSIX ms; owner must check in before this
  grace            : Int                 -- ms of grace after deadline
  release          : Int                 -- ms over which each heir's amount vests
  max_heartbeat    : Int                 -- ms; a check-in may extend the deadline at most this far

Heir
  credential       : Credential
  amount           : Int                -- lovelace reserved for this heir
```

`protected = sum(amount_i - withdrawn_i)` is the part of the balance that the
owner may never withdraw while the vault is open. Any lovelace above
`protected` is the owner's surplus.

Times are POSIX **milliseconds**, matching `contracts-library` vesting.
`now` is the lower bound of the transaction validity range. Actions that are
only allowed before the end of the grace period require the **whole** validity
range to end there too, so a transaction built in time cannot land after it.

## 4. Actions (redeemer)

```text
VaultAction
  CheckIn    { new_deadline : Int }
  TopUp
  OwnerWithdraw { amount : Int }
  Claim      { heir_index : Int }
  Close
```

### 4.1 CheckIn

- Owner credential is authorized.
- `now <= deadline + grace`, and the **whole validity range ends at or before**
  `deadline + grace` (an unbounded upper limit is refused, so a check-in built
  now can never land after the grace period).
- `now < new_deadline <= now + max_heartbeat`.
- One continuing output at the same script address and same inline datum,
  except `deadline = new_deadline`. Its value is exactly the input's value.

### 4.2 TopUp

- Owner credential is authorized.
- One continuing output at the same address with the **same datum** and
  **more lovelace** than the input.

### 4.3 OwnerWithdraw

- The protocol is **not paused** (Settings reference input).
- Owner credential is authorized.
- Some output pays `amount` lovelace to the owner credential's payment address.
- `amount > 0`.
- One continuing output at the same script address with the unchanged datum and
  exactly `lovelace(input) - amount` lovelace; its lovelace is still
  `>= protected`, and other assets are retained.

### 4.4 Claim

- The protocol is **not paused** (Settings reference input).
- `heir_index` is in range and the corresponding heir credential is authorized.
- `now > deadline + grace` (the validity range must be **entirely after** it,
  so the real inclusion time is past the grace period).
- `claimable(now) = floor(amount_i * min(now - (deadline + grace), release) / release)`
  and `payout = claimable(now) - withdrawn_i`, requiring `payout > 0`.
- An output pays at least `payout` lovelace to the heir's address.
- One continuing output at the same script address whose datum is the input
  datum with `withdrawn[i] = claimable(now)`, and whose lovelace is
  `lovelace(input) - payout`; other assets are retained.

`claimable` is monotone and total, so repeated claims never pay more than the
entitlement, and rounding can only under-pay by at most one lovelace per claim.

### 4.5 Close

- Owner credential is authorized.
- The **whole validity range ends at or before** `deadline + grace`, so the
  transaction can only land while the owner may still revive the vault. A
  close built in time with an unbounded upper limit is refused.
- No continuing output is required: the owner takes everything.

## 5. Invariants

1. **Heir protection.** While `now <= deadline + grace`, every spend must leave
   `protected` lovelace locked, or be a `Close` by the owner.
2. **One-way trigger.** Once `deadline + grace` has passed, the owner can no
   longer close or revive the vault; only heirs can take funds out, and only as
   they vest. The upper bound of the validity range is checked, so a `CheckIn`
   or `Close` built before the end but allowed to land after it is refused.
3. **Monotone payouts.** `withdrawn_i` never decreases; the sum of all payouts to
   an heir never exceeds `amount_i`.
4. **Datum integrity.** `CheckIn`, `TopUp`, `OwnerWithdraw` and `Claim` each
   produce exactly one continuation carrying the same owner, heirs, grace,
   release and max heartbeat.
5. **Pausable.** `Claim` and `OwnerWithdraw` fail while the Settings
   `pause_protocol` flag is `True`. `CheckIn`, `TopUp` and `Close` are never
   paused (they only move funds *towards* the owner or keep the vault alive).

## 6. Threat model and known limitations

| Risk | Mitigation / status |
|---|---|
| Owner dies and heirs cannot find the vault | Frontend stores vault references in `localStorage` and prints a shareable "inheritance card" (address, policy, tx hash). Off-chain only. |
| Malicious heir claims other heirs' shares | `Claim` only ever pays the signing heir's own `payout` and the continuation keeps the others' entitlements intact. |
| Owner drains heirs' funds | `protected` is enforced on every spend; `Close` is only allowed inside the grace window. |
| Owner is hospitalized but alive | `grace` window (recommended 30 days) lets the owner revive with a single check-in. |
| Owner forgets to check in | Off-chain reminder: the frontend shows days left and can export a calendar reminder; real notifications are roadmap. |
| Duplicate/rogue UTxOs at the script address | No vault NFT in v1: a vault is identified by its datum. Anyone can create their own vault UTxO; a rogue datum can only trap the creator's own funds. Roadmap: one-shot NFT per vault (mint policy parameterised by a seed UTxO). |
| ADA-only | v1 supports lovelace only, to keep value arithmetic auditable. Multi-asset is roadmap. |
| Claiming is manual | Heirs must know and act; no auto-execution on Cardano. The pitch explains this honestly. |
| Small remainder below min-UTxO | Off-chain enforces a minimum entitlement per heir; if a continuation would drop below the min UTxO, the frontend asks the owner to top up or the heir to wait for full vesting. |
| Library is pre-release | Pinned `contracts-library-aiken` v0.1.0 and `@contracts-library/meshjs`; security review notes in README. |

## 7. Why `contracts-library`

- Authorization is the library's pluggable `Credential` mechanism
  (`contracts_library/authorization`), so an heir can be a key, a multisig, a
  DAO or a smart wallet without touching this contract.
- `now` semantics, vesting math shape and threat-model conventions follow the
  library's linear vesting contract (`contracts_library/vesting/linear`).
- The Settings protocol of the library gates claims and surplus withdrawals.
- The off-chain side deploys and updates Settings with `@contracts-library/meshjs`.
