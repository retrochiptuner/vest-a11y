# VestA11y — accessible digital inheritance on Cardano

**VestA11y** is a self-custodial inheritance vault for ADA. The owner keeps the
keys and has to prove they are alive with periodic check-ins. If they stop, a
grace period starts; after it, the heirs can claim their share **linearly over
time** instead of all at once. The whole flow is designed for screen-reader
users first: it is usable with NVDA, the keyboard alone, and no mouse.

Built for the **Cardano DevX Hackathon 2026** (Preprod deployment).

- Repository: https://github.com/retrochiptuner/vest-a11y
- Team: **VestA11y** — Fernando (GitHub [@retrochiptuner](https://github.com/retrochiptuner)), solo developer
- Network: **Preprod** (test ADA only, no real value)
- Specification: [`spec/vault.md`](spec/vault.md)

## The problem

Digital-asset inheritance is mostly an afterthought: exchanges freeze accounts
when the owner dies, seed phrases are lost, and a single "send everything to my
heir now" transaction gives the owner no protection while alive. Existing
inheritance dApps are also rarely usable with a screen reader, even though
blind and low-vision users are exactly the people who depend most on clear,
structured financial tools.

## The solution

A Plutus V3 validator holds the ADA as a UTxO at a script address. Its datum
records the owner, the heirs (payment credential + amount), the deadline, the
grace period, the vesting duration and the maximum time between check-ins.
Five actions are possible:

| Action | Who | Rule |
| --- | --- | --- |
| `Create` | owner | Locks at least the sum promised to the heirs. |
| `CheckIn` | owner | Moves the deadline forward by at most `maxHeartbeat`; the whole validity range must end before `deadline + grace`. Value must stay identical. |
| `TopUp` | anyone | Adds lovelace; non-ADA assets must stay unchanged. |
| `OwnerWithdraw` | owner | Withdraws only the surplus above the heirs' protected total. Fails while the protocol is paused. |
| `Claim` | heir | Pays the newly vested slice of that heir's share. The validity range must start entirely after `deadline + grace`; fails while paused. |
| `Close` | owner | Only before the grace period ends, and the whole validity range must end by then. Returns everything and ends the vault. |

Vesting is linear and floor-rounded, so an heir can claim repeatedly as time
passes, and the sum of all claims can never exceed the amount written in the
datum. The vault also reads the **Settings** UTxO from IOG's
[`contracts-library`](https://github.com/input-output-hk/contracts-library) as a
reference input and honours its `pause_protocol` flag.

```
owner ──check-in──▶ deadline extended (≤ maxHeartbeat)
   │
   ├─ deadline passes ──▶ grace period ──owner can still check in or close
   │
   └─ grace ends ──▶ heir vesting starts ──▶ linear claims until fully vested
```

## Repository layout

```
vest-a11y/
├── on-chain/      Aiken validator + unit tests (24 checks)
├── off-chain/     MeshJS transaction library, CLI and integration test
├── devnet/        Yaci DevKit integration smoke test
├── frontend/      Accessible Vite dApp (Preprod)
├── blueprint/     CIP-57 blueprint produced by the on-chain build
├── spec/          Protocol specification
├── Justfile       build / test / clean orchestration
└── .env.example   network + provider + wallet configuration
```

## Requirements

- [Aiken](https://aiken-lang.org) v1.1.x
- Node.js 22+
- [just](https://just.systems)
- For the optional local devnet: [Yaci DevKit](https://devkit.yaci.xyz) and Docker
- A CIP-30 wallet (Lace, Eternl, Nami…) set to **Preprod** for the frontend

## Build and test

```bash
just build   # on-chain blueprint + off-chain library + frontend bundle
just test    # Aiken tests + TypeScript unit tests + devnet smoke test
```

`just test` is deterministic and needs no wallet. The devnet test starts a
throwaway Yaci DevKit chain when it is available; without Docker/Yaci it prints
how to start one and passes, so CI stays green. The GitHub Actions workflow in
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the full suite,
including the devnet integration test, on every push.

The on-chain component carries its own tests next to the validator
(`on-chain/validators/vault.ak`, `test` blocks) covering creation, check-ins,
grace, pausing, surplus withdrawal, vesting and double-spend protection.

## Preprod deployment

The scripts are parameterised by the Settings NFT minted by
`settings-init`. Deploy the Settings instance once, then derive (or re-derive)
the vault address. The public output of the deployment is
`frontend/public/deployment.json`.

| Item | Value |
| --- | --- |
| Settings policy ID | `192164bf3c0b1d80c090af56725de6c63a06b8f5525cd80ead418bbe` |
| Settings asset name | `settings` (hex `73657474696e6773`) |
| Vault script hash | `4ce95c6bb9a3f35a0a54c651b45fe4e3bd011c6c33f31dfe40956338` |
| Vault address | `addr_test1wpxwjhrthx3lxks22nr9rdzlun3m6qgudselx807gz2kxwq0pja7p` |
| Settings tx | [`b8e20c63c485b6d26a3e28bea9ea73a4133caaf96a9cabf7860090eb21df37ea`](https://preprod.cardanoscan.io/transaction/b8e20c63c485b6d26a3e28bea9ea73a4133caaf96a9cabf7860090eb21df37ea) |
| Demo vault tx | [`26fdb702935e2b3658ec4b9a22153bd079d3a28790c97a4448077e264c81d02b`](https://preprod.cardanoscan.io/transaction/26fdb702935e2b3658ec4b9a22153bd079d3a28790c97a4448077e264c81d02b) |

The demo vault holds 100 ADA: 50 ADA vest to one heir and 50 ADA remain
withdrawable by the owner until the deadline.

### Configure

```bash
cp .env.example .env
cp off-chain/.env.example off-chain/.env.local
```

Put the 24-word recovery phrase of a funded **Preprod** wallet in
`off-chain/.env.local` (`MNEMONIC=…`). Any public provider works: the app
defaults to Koios, whose public tier needs no key. A `KOIOS_API_TOKEN` or a
`BLOCKFROST_API_KEY` (project id starting with `preprod`) raises rate limits.

```bash
just -f off-chain/Justfile settings-init   # launches Settings (unpaused)
just -f off-chain/Justfile create --deadline +30d --grace 90d \
    --release 365d --heartbeat 30d --lovelace 100 \
    --heir addr_test1…:50 --heir addr_test1…:50
just -f off-chain/Justfile export-frontend  # writes frontend/public/deployment.json
```

Then verify the on-chain state:

```bash
just -f off-chain/Justfile list
just -f off-chain/Justfile view <txHash#index>
```

`settings-init` saves the Settings reference to `off-chain/settings.json`
(public chain data, safe to commit). The vault address and script hash are
derived from it and printed by `export-frontend`.

### Pause / unpause

`just -f off-chain/Justfile pause` proposes `pause_protocol = true` and applies
it; `unpause` reverses it. While paused, `Claim` and `OwnerWithdraw` fail
on-chain. The frontend shows the live state and disables those actions.

## Frontend

One command:

```bash
just frontend
```

It installs dependencies on first run, builds the linked off-chain package if
its `dist/` is missing (so a clean checkout needs only this command), and
serves the app at <http://127.0.0.1:5173> (the equivalent per-component form is
`just -f frontend/Justfile dev`). The page reads
`frontend/public/deployment.json` and the provider key from
`frontend/.env.local` (copy `frontend/.env.example`); no key is required thanks
to Koios's public tier, and a `VITE_BLOCKFROST_API_KEY` takes priority when you
want to use your own Preprod provider.

Koios sends no CORS header to browser origins other than its own site, so the
Vite dev (and preview) server proxies same-origin `/koios/<network>/…` calls to
`https://<network>.koios.rest`. That is why the local one-command flow needs no
key. A static `dist/` deploy needs the same reverse proxy, or a Blockfrost key
via `VITE_BLOCKFROST_API_KEY` (mind that Blockfrost retires Preprod API access
on 30 Dec 2026).

The interface is built screen-reader first:

- semantic landmarks, headings and a skip link;
- a single `role="status"` live region for progress, and a focused
  `role="alert"` list for validation errors;
- every action is a labelled form inside a `<details>` disclosure, reachable
  and operable with the keyboard;
- native controls, visible focus rings, 112.5% root font size, high-contrast
  light/dark palettes, and reduced-motion support;
- amounts and dates formatted for `es-AR`, with plain-language explanations
  next to each action.

## Security model and limitations (v1)

- The owner is a payment **verification key**; the datum stores its key hash, so
  the owner can be identified off-chain without exposing a private key.
- The vault holds only lovelace. Native tokens and NFTs are out of scope for
  v1; the validator rejects changes to non-ADA assets.
- Heirs are payment key credentials. Script credentials are rejected by the
  frontend (the validator would support them).
- The contract is unaudited and pre-release (it depends on the beta
  `contracts-library`). Do not use it with real funds.
- Pausing is a central safety switch owned by the Settings deployer, as in the
  `cardano-init` template. It can stop claims and surplus withdrawals, but it
  can never move funds out of a vault.

## Licence

Original work for the Cardano DevX Hackathon 2026. Third-party components are
listed in [`AGENTS.md`](AGENTS.md): the `cardano-init` scaffold, MeshJS, Aiken
and the `contracts-library` packages.
