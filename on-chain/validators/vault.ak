//// VestA11y inheritance vault — specification in `spec/vault.md`.
////
//// An owner locks ADA and names heirs with fixed lovelace entitlements. The
//// owner keeps the vault alive by checking in before `deadline`; after
//// `deadline + grace`, each heir's entitlement vests linearly over `release`
//// and can be claimed in slices, so a false alarm has time to be reversed.
////
//// Claims and surplus withdrawals are gated by the contracts-library Settings
//// protocol (`pause_protocol`), read from a reference input. Authorization is
//// the library's pluggable `Credential` mechanism: a key signs, a script is
//// invoked through the withdraw-0 pattern.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{
  Finite, Interval, IntervalBound, PositiveInfinity, between, is_entirely_after,
  is_entirely_before,
}
use cardano/address.{Address, Credential, VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/authorization
use helpers.{
  mock_output_reference, test_policy_id, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

// ------------------------------- TYPES ---------------------------------------

/// One heir and the lovelace reserved for them.
pub type Heir {
  credential: Credential,
  amount: Int,
}

/// The vault state. Times are POSIX milliseconds. `withdrawn` is parallel to
/// `heirs`: `withdrawn[i]` is the total already paid to `heirs[i]`.
pub type VaultDatum {
  owner: Credential,
  heirs: List<Heir>,
  withdrawn: List<Int>,
  deadline: Int,
  grace: Int,
  release: Int,
  max_heartbeat: Int,
}

/// What a spend may do.
pub type VaultAction {
  /// Owner extends the deadline (must stay within `max_heartbeat`).
  CheckIn { new_deadline: Int }
  /// Owner adds lovelace, keeping the same datum.
  TopUp
  /// Owner withdraws surplus above the heirs' protected lovelace.
  OwnerWithdraw { amount: Int }
  /// Heir withdraws the newly vested slice of their entitlement.
  Claim { heir_index: Int }
  /// Owner takes everything before the grace period ends.
  Close
}

// ----------------------------- VALIDATOR -------------------------------------

validator vault(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(vault_datum) = datum
    expect well_formed(vault_datum)
    expect Some(own_input) =
      list.find(tx.inputs, fn(input) { input.output_reference == own_ref })
    let own = own_input.output
    when redeemer is {
      CheckIn { new_deadline } -> check_in(vault_datum, new_deadline, own, tx)
      TopUp -> top_up(vault_datum, own, tx)
      OwnerWithdraw { amount } ->
        owner_withdraw(vault_datum, amount, own, tx, settings_policy, settings_token_name)
      Claim { heir_index } ->
        claim(vault_datum, heir_index, own, tx, settings_policy, settings_token_name)
      Close -> close(vault_datum, tx)
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------ ACTIONS --------------------------------------

fn check_in(datum: VaultDatum, new_deadline: Int, own: Output, tx: Transaction) -> Bool {
  expect authorized(datum.owner, tx)
  let now = lower_bound(tx)
  let end = datum.deadline + datum.grace
  // A vault can only be revived inside its grace window. The whole validity
  // range must end before it does: an unbounded upper limit could otherwise
  // let a check-in built now land after the heirs' rights begin.
  expect now <= end
  expect ends_by(tx, end)
  expect new_deadline > now
  expect new_deadline <= now + datum.max_heartbeat
  let updated = VaultDatum { ..datum, deadline: new_deadline }
  expect Some(cont) = single_continuation(tx, own.address, updated)
  cont.value == own.value
}

fn top_up(datum: VaultDatum, own: Output, tx: Transaction) -> Bool {
  expect authorized(datum.owner, tx)
  expect Some(cont) = single_continuation(tx, own.address, datum)
  expect assets.lovelace_of(cont.value) > assets.lovelace_of(own.value)
  expect assets.without_lovelace(cont.value) == assets.without_lovelace(own.value)
  True
}

fn owner_withdraw(
  datum: VaultDatum,
  amount: Int,
  own: Output,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  let settings = protocol_settings.read(tx, settings_policy, settings_token_name)
  expect !settings.pause_protocol
  expect authorized(datum.owner, tx)
  expect amount > 0
  expect pays_at_least(tx.outputs, datum.owner, amount)
  expect Some(cont) = single_continuation(tx, own.address, datum)
  expect assets.lovelace_of(cont.value) == assets.lovelace_of(own.value) - amount
  // The heirs' remaining entitlements may never be touched.
  expect assets.lovelace_of(cont.value) >= protected(datum)
  expect assets.without_lovelace(cont.value) == assets.without_lovelace(own.value)
  True
}

fn claim(
  datum: VaultDatum,
  heir_index: Int,
  own: Output,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  let settings = protocol_settings.read(tx, settings_policy, settings_token_name)
  expect !settings.pause_protocol
  expect Some(heir) = list.at(datum.heirs, heir_index)
  expect Some(taken) = list.at(datum.withdrawn, heir_index)
  expect authorized(heir.credential, tx)
  let now = lower_bound(tx)
  let start = datum.deadline + datum.grace
  // The whole validity range must be past the grace period, so the actual
  // inclusion time can never be before it.
  expect is_entirely_after(tx.validity_range, start)
  let claimable = vested(heir.amount, start, datum.release, now)
  expect claimable > taken
  let payout = claimable - taken
  expect pays_at_least(tx.outputs, heir.credential, payout)
  let updated =
    VaultDatum { ..datum, withdrawn: set_at(datum.withdrawn, heir_index, claimable) }
  expect Some(cont) = single_continuation(tx, own.address, updated)
  expect assets.lovelace_of(cont.value) == assets.lovelace_of(own.value) - payout
  expect assets.without_lovelace(cont.value) == assets.without_lovelace(own.value)
  True
}

fn close(datum: VaultDatum, tx: Transaction) -> Bool {
  expect authorized(datum.owner, tx)
  // Once the grace period is over, the heirs' rights win. Both bounds matter:
  // a close built while the vault is alive but allowed to land after the grace
  // period would steal the heirs' claim.
  expect ends_by(tx, datum.deadline + datum.grace)
  True
}

// ------------------------------ HELPERS --------------------------------------

fn authorized(credential: Credential, tx: Transaction) -> Bool {
  authorization.is_authorized(credential, tx.extra_signatories, tx.withdrawals)
}

/// The transaction's `now`: the finite lower bound of its validity range.
fn lower_bound(tx: Transaction) -> Int {
  expect Finite(now) = tx.validity_range.lower_bound.bound_type
  now
}

/// Is the whole validity range at or before `point`? The ledger gives the
/// upper bound as an exclusive limit, so `point + 1` makes it inclusive. An
/// unbounded upper limit fails, which is the point: the transaction can never
/// land after `point`.
fn ends_by(tx: Transaction, point: Int) -> Bool {
  is_entirely_before(tx.validity_range, point + 1)
}

/// Lovelace that must stay locked for the heirs.
fn protected(datum: VaultDatum) -> Int {
  list.foldl(list.zip(datum.heirs, datum.withdrawn), 0, fn(pair, total) {
    let (heir, taken) = pair
    total + heir.amount - taken
  })
}

/// Linear vesting of `amount` over `duration` ms from `start`, floored so it
/// never over-pays. Mirrors `contracts_library/vesting/linear.vested_quantity`.
fn vested(amount: Int, start: Int, duration: Int, now: Int) -> Int {
  if now <= start {
    0
  } else if now >= start + duration {
    amount
  } else {
    amount * (now - start) / duration
  }
}

/// Does some output pay at least `amount` lovelace to `credential`?
fn pays_at_least(outputs: List<Output>, credential: Credential, amount: Int) -> Bool {
  list.any(
    outputs,
    fn(output) {
      output.address.payment_credential == credential
        && assets.lovelace_of(output.value) >= amount
    },
  )
}

/// The single output at `address` carrying exactly `expected`, if any.
fn single_continuation(
  tx: Transaction,
  address: Address,
  expected: VaultDatum,
) -> Option<Output> {
  when list.filter(tx.outputs, fn(output) { output.address == address }) is {
    [output] ->
      when output.datum is {
        InlineDatum(data) -> {
          expect actual: VaultDatum = data
          if actual == expected {
            Some(output)
          } else {
            None
          }
        }
        _ -> None
      }
    _ -> None
  }
}

fn set_at(xs: List<Int>, index: Int, value: Int) -> List<Int> {
  when xs is {
    [] -> []
    [x, ..rest] ->
      if index == 0 {
        [value, ..rest]
      } else {
        [x, ..set_at(rest, index - 1, value)]
      }
  }
}

/// Structural checks on the datum. The datum is untrusted input.
fn well_formed(datum: VaultDatum) -> Bool {
  list.length(datum.heirs) == list.length(datum.withdrawn)
    && list.length(datum.heirs) > 0
    && list.all(datum.heirs, fn(heir) { heir.amount > 0 })
    && list.all(
      list.zip(datum.heirs, datum.withdrawn),
      fn(pair) {
        let (heir, taken) = pair
        taken >= 0 && taken <= heir.amount
      },
    )
    && datum.grace >= 0
    && datum.release > 0
    && datum.max_heartbeat > 0
}

// --------------------------------- TESTS --------------------------------------


const owner_hash = test_policy_id
const heir_hash = test_settings_policy

fn vault_address() -> Address {
  from_script(test_policy_id)
}

fn key_address(credential: Credential) -> Address {
  Address { payment_credential: credential, stake_credential: None }
}

fn vout(address: Address, lovelace: Int, datum: Datum) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum,
    reference_script: None,
  }
}

fn vault_input(datum: VaultDatum, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: vout(vault_address(), lovelace, InlineDatum(datum)),
  }
}

fn owner_credential() -> Credential {
  VerificationKey(owner_hash)
}

fn heir_credential() -> Credential {
  VerificationKey(heir_hash)
}

fn base_datum() -> VaultDatum {
  VaultDatum {
    owner: owner_credential(),
    heirs: [Heir { credential: heir_credential(), amount: 10_000_000 }],
    withdrawn: [0],
    deadline: 1_000_000,
    grace: 100_000,
    release: 1_000_000,
    max_heartbeat: 500_000,
  }
}

fn test_tx(
  own: Input,
  outputs: List<Output>,
  signers: List<VerificationKeyHash>,
  start: Int,
  end: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [own],
    outputs,
    extra_signatories: signers,
    validity_range: between(start, end),
  }
}

fn run(action: VaultAction, datum: VaultDatum, tx: Transaction) -> Bool {
  vault.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    action,
    mock_output_reference(0),
    tx,
  )
}

// --- CheckIn -----------------------------------------------------------------

test success_check_in() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_400_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  run(CheckIn { new_deadline }, datum, tx)
}

test fail_check_in_after_grace() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_400_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [owner_hash],
      1_200_000,
      1_210_000,
    )
  run(CheckIn { new_deadline }, datum, tx)
}

test fail_check_in_range_crosses_grace() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_060_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [owner_hash],
      1_050_000,
      1_150_000,
    )
  run(CheckIn { new_deadline }, datum, tx)
}

test fail_check_in_unbounded_upper() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_060_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  let unbounded = Transaction {
    ..tx,
    validity_range: Interval {
      lower_bound: IntervalBound {
        bound_type: Finite(1_050_000),
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: PositiveInfinity,
        is_inclusive: True,
      },
    },
  }
  run(CheckIn { new_deadline }, datum, unbounded)
}

test fail_check_in_too_far() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_600_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  run(CheckIn { new_deadline }, datum, tx)
}

test fail_check_in_wrong_signer() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let new_deadline = 1_400_000
  let tx =
    test_tx(
      own,
      [
        vout(
          vault_address(),
          20_000_000,
          InlineDatum(VaultDatum { ..datum, deadline: new_deadline }),
        ),
      ],
      [heir_hash],
      1_050_000,
      1_060_000,
    )
  run(CheckIn { new_deadline }, datum, tx)
}

// --- TopUp -------------------------------------------------------------------

test success_top_up() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(vault_address(), 25_000_000, InlineDatum(datum))],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  run(TopUp, datum, tx)
}

test fail_top_up_without_owner() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(vault_address(), 25_000_000, InlineDatum(datum))],
      [heir_hash],
      1_050_000,
      1_060_000,
    )
  run(TopUp, datum, tx)
}

// --- OwnerWithdraw -----------------------------------------------------------

test success_owner_withdraw_surplus() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [
        vout(key_address(owner_credential()), 5_000_000, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(datum)),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
    |> with_settings(False)
  run(OwnerWithdraw { amount: 5_000_000 }, datum, tx)
}

test fail_owner_withdraw_below_protected() fail {
  let datum = base_datum()
  let own = vault_input(datum, 12_000_000)
  let tx =
    test_tx(
      own,
      [
        vout(key_address(owner_credential()), 5_000_000, NoDatum),
        vout(vault_address(), 7_000_000, InlineDatum(datum)),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
    |> with_settings(False)
  run(OwnerWithdraw { amount: 5_000_000 }, datum, tx)
}

test fail_owner_withdraw_when_paused() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [
        vout(key_address(owner_credential()), 5_000_000, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(datum)),
      ],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
    |> with_settings(True)
  run(OwnerWithdraw { amount: 5_000_000 }, datum, tx)
}

// --- Claim -------------------------------------------------------------------

test success_claim_partial() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      1_600_000,
      1_610_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 0 }, datum, tx)
}

test success_claim_full() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 10_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 10_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      2_200_000,
      2_210_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 0 }, datum, tx)
}

test success_claim_second_heir() {
  let datum =
    VaultDatum {
      ..base_datum(),
      heirs: [
        Heir { credential: owner_credential(), amount: 10_000_000 },
        Heir { credential: heir_credential(), amount: 5_000_000 },
      ],
      withdrawn: [0, 0],
    }
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [0, payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      2_200_000,
      2_210_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 1 }, datum, tx)
}

test fail_claim_before_grace() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      1_050_000,
      1_060_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 0 }, datum, tx)
}

test fail_claim_when_paused() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      1_600_000,
      1_610_000,
    )
    |> with_settings(True)
  run(Claim { heir_index: 0 }, datum, tx)
}

test fail_claim_without_settings() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(heir_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [heir_hash],
      1_600_000,
      1_610_000,
    )
  run(Claim { heir_index: 0 }, datum, tx)
}

test fail_claim_wrong_signer() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let payout = 5_000_000
  let updated = VaultDatum { ..datum, withdrawn: [payout] }
  let tx =
    test_tx(
      own,
      [
        vout(key_address(owner_credential()), payout, NoDatum),
        vout(vault_address(), 15_000_000, InlineDatum(updated)),
      ],
      [owner_hash],
      1_600_000,
      1_610_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 0 }, datum, tx)
}

test fail_claim_twice_after_full_vest() fail {
  let datum = VaultDatum { ..base_datum(), withdrawn: [10_000_000] }
  let own = vault_input(datum, 10_000_000)
  let tx =
    test_tx(
      own,
      [vout(vault_address(), 10_000_000, InlineDatum(datum))],
      [heir_hash],
      2_200_000,
      2_210_000,
    )
    |> with_settings(False)
  run(Claim { heir_index: 0 }, datum, tx)
}

// --- Close -------------------------------------------------------------------

test success_close_in_grace() {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(key_address(owner_credential()), 20_000_000, NoDatum)],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  run(Close, datum, tx)
}

test fail_close_after_grace() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(key_address(owner_credential()), 20_000_000, NoDatum)],
      [owner_hash],
      1_200_000,
      1_210_000,
    )
  run(Close, datum, tx)
}

test fail_close_range_crosses_grace() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(key_address(owner_credential()), 20_000_000, NoDatum)],
      [owner_hash],
      1_050_000,
      1_150_000,
    )
  run(Close, datum, tx)
}

test fail_close_unbounded_upper() fail {
  let datum = base_datum()
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(key_address(owner_credential()), 20_000_000, NoDatum)],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  let unbounded = Transaction {
    ..tx,
    validity_range: Interval {
      lower_bound: IntervalBound {
        bound_type: Finite(1_050_000),
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: PositiveInfinity,
        is_inclusive: True,
      },
    },
  }
  run(Close, datum, unbounded)
}

test fail_malformed_datum() fail {
  let datum = VaultDatum { ..base_datum(), withdrawn: [] }
  let own = vault_input(datum, 20_000_000)
  let tx =
    test_tx(
      own,
      [vout(key_address(owner_credential()), 20_000_000, NoDatum)],
      [owner_hash],
      1_050_000,
      1_060_000,
    )
  run(Close, datum, tx)
}
