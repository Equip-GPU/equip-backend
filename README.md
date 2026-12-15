<p align="center">
  <img src=".github/assets/logo-equip.png" alt="EQUIP logo" width="112" height="112" />
</p>

<h1 align="center">equip-backend</h1>

<p align="center">
  <b>AI equity in, GPU power out.</b><br />
  <i>API, worker and indexer behind EQUIP: quotes, admission, provisioning and on-chain settlement.</i>
</p>

<p align="center">
  <a href="https://equipgpu.com">Website</a> ·
  <a href="https://equipgpu.com/docs">Docs</a> ·
  <a href="https://x.com/EquipGPU">X</a> ·
  <a href="https://github.com/Equip-GPU/equip-contracts">equip-contracts</a> ·
  <a href="https://github.com/Equip-GPU/equip-web">equip-web</a>
</p>

<p align="center">
  <img alt="Node.js" src="https://img.shields.io/badge/node.js-24-9fc5df?style=flat-square&labelColor=091016" />
  <img alt="Fastify" src="https://img.shields.io/badge/fastify-5-b4c5d2?style=flat-square&labelColor=091016" />
  <img alt="PostgreSQL" src="https://img.shields.io/badge/postgresql-RLS-467aa2?style=flat-square&labelColor=091016" />
  <img alt="viem" src="https://img.shields.io/badge/viem-2-fbfbf9?style=flat-square&labelColor=091016" />
  <img alt="CI" src="https://github.com/Equip-GPU/equip-backend/actions/workflows/ci.yml/badge.svg" />
</p>

> EQUIP is an independent project. It is not affiliated with any company whose shares are referenced by a stock token,
> and it does not issue securities or provide investment advice. $EQUIP has not launched and no token contract exists.

---

## Overview

EQUIP is a GPU compute marketplace on Robinhood Chain. Buyers pay in USDG, with a tokenized stock swapped to USDG at
checkout, or with USDG borrowed on Morpho from their own wallet. The money sits in an on-chain escrow
([`equip-contracts`](https://github.com/Equip-GPU/equip-contracts)); this repository runs everything around it:

- the **API** prices orders, reserves capacity, signs one-time order permits and serves the web app;
- the **worker** watches the chain, starts the GPU instance with the buyer's SSH key, confirms the start on-chain,
  releases elapsed hours, refunds unused time and reconciles everything against contract state.

Buyers sign every payment in their own wallet. The backend never holds buyer funds.

## Architecture

```mermaid
flowchart TB
    subgraph Client[Browser · equip-web]
        UI[Next.js app]
        W[(Buyer wallet)]
    end

    subgraph Backend[This repository]
        API[API · Fastify<br/>SIWE auth · quotes · admission · orders · credit]
        WK[Worker<br/>queue · indexer · provisioner · settlement · alerts]
    end

    DB[(PostgreSQL<br/>orders · jobs · float ledger · RLS)]

    subgraph Chain[Robinhood Chain 4663]
        E[GpuEscrow]
        PR[PayRouter]
        MB[Morpho Blue]
    end

    EXT[RunPod API · 0x Swap API · Chainlink]

    UI -- REST --> API
    UI -- signs --> W -- tx --> E & PR & MB
    API --> DB
    WK --> DB
    WK -- index events, read state --> Chain
    WK -- confirmStart · release · refund --> E
    WK --> EXT
    API --> EXT
```

### Order pipeline

```mermaid
sequenceDiagram
    autonumber
    participant B as Buyer
    participant A as API
    participant C as GpuEscrow
    participant K as Worker
    participant P as GPU provider

    B->>A: quote (SKU, units, hours, payment path)
    A-->>B: exact price (bigint), firm 0x quote for stock tokens
    B->>A: reserve
    A-->>B: capacity reserved + EIP-712 order permit
    B->>C: pay (USDG, or stock token through PayRouter)
    C-->>K: OrderCreated (indexed, then re-read from contract state)
    K->>P: create instance with the buyer's SSH key
    P-->>K: instance reachable
    K->>C: confirmStart (billing starts)
    loop every hour
        K->>C: release elapsed hours
    end
    B->>C: stop (or the order expires)
    C-->>B: unused hours refunded in USDG
```

If the provider cannot start the instance, the worker cancels the order and the escrow refunds it in full.

## Components

### API (`apps/api`)

| Area | Routes |
|---|---|
| Auth | `POST /v1/auth/nonce`, `/verify`, `/logout`, `GET /v1/auth/session`: Sign-In with Ethereum, single-use nonces, httpOnly session cookie |
| Catalog | `GET /v1/catalog/skus`, `/skus/{id}`, `/reference-price`, `GET /v1/tokens` |
| Orders | `POST /v1/quotes`, `POST /v1/orders` (admission and permit), order intents and transaction reporting, stop and cancel call data, disputes |
| Instances | `GET /v1/instances`, `/{orderId}`, `/{orderId}/access`; SSH public keys under `/v1/account/ssh-keys` |
| Credit | `GET /v1/credit/markets`, `/position`, `POST /v1/credit/borrow-plan` (Morpho calls encoded from pinned markets) |
| GPI and history | `GET /v1/gpi/me`, `GET /v1/history` |
| Operations | `/v1/admin/*` (feature flags, float, jobs, alerts, dispute proposals), `GET /healthz`, `GET /readyz` |

Outside production the OpenAPI 3.1 document is served at `/v1/openapi.json`.

### Worker (`apps/workers`)

One persistent process. Jobs live in a PostgreSQL queue (`FOR UPDATE SKIP LOCKED`, leases, fencing tokens, retries
with backoff, dead letters):

| Queue | Job |
|---|---|
| `indexer` | Reads escrow events with `getLogs`, handles reorgs, re-reads contract state before any side effect |
| `provision`, `terminate`, `health`, `expiry`, `orphan` | Instance lifecycle at the provider, health checks, expiry, cleanup of EQUIP-managed orphans only |
| `signer`, `tx-watch` | Provisioner transactions through a KMS signer with nonce management, replacement and receipt tracking |
| `settlement`, `reconcile` | Hourly releases, finalization, refunds, and reconciliation of database state against the contract |
| `reservation`, `float`, `catalog`, `price` | Capacity reservations, provider float ledger, catalog sync, price feeds |
| `alerts`, `retention` | Operator alerts and cleanup of finished jobs and old block headers |

### Packages

| Package | Contents |
|---|---|
| `packages/shared` | Domain types, Zod API schemas, bigint money math, billing, state machines (published) |
| `packages/config` | TypeScript and ESLint configuration (published) |
| `packages/chain` | Chain config, generated ABIs, contract registry, EIP-712 permit typed data, governance tooling (published) |
| `packages/credit` | Pinned Morpho markets, borrow call encoding and validation (published) |
| `packages/server` | Server runtime shared by API and worker: env validation, queue, admission, float ledger, KMS signer |
| `packages/db` | Drizzle schema, SQL migrations, roles and row-level security, safety guards |
| `packages/providers` | Provider adapters: RunPod and the simulated provider used in tests |
| `packages/swap` | 0x client and swap calldata validation |
| `packages/crypto` | SSH public key validation and access-key commitment |

The four published packages go to GitHub Packages as `@equip-gpu/*` and are consumed by
[`equip-web`](https://github.com/Equip-GPU/equip-web).

## Security model

1. **Buyers sign their own payments.** The backend signs only provisioner actions (start, release, stop, refund)
   and order permits, with separate KMS-held keys that cannot move buyer funds elsewhere.
2. **The chain is the source of truth.** A payment is never marked successful without the receipt and decoded event
   at the required confirmation depth; indexed events are triggers, contract state is read before acting.
3. **At-least-once jobs, fenced writes.** No database transaction is held open during an external call, and
   uncertain external operations are reconciled before any retry.
4. **Least-privilege database access.** The API and worker log in with separate roles; every request runs under a
   narrow role with row-level security.
5. **Validated boundaries.** Every HTTP body, job payload, provider response and indexed event is parsed with Zod;
   swap calldata is checked against allowlisted targets, tokens, recipient and minimum output.
6. **No secrets in the repository.** Configuration comes from environment variables (see `.env.example`); logs are
   redacted and never contain keys, signatures or credentials.

## Getting started

Requires Node.js 24 (`.nvmrc`) and pnpm through Corepack. Clone with the contracts submodule:

```bash
git clone --recurse-submodules https://github.com/Equip-GPU/equip-backend.git
cd equip-backend
corepack enable pnpm
pnpm install
cp .env.example .env     # local defaults: simulated chain, mock swap, simulated provider
```

```bash
pnpm dev:api             # API on http://127.0.0.1:4000
pnpm dev:worker          # worker
pnpm lint
pnpm typecheck
pnpm test                # unit tests
pnpm build
```

### Database

```bash
pnpm db:mark -- --env development --confirm   # label the database (guards refuse unlabeled targets)
pnpm db:migrate                                # forward-only migrations
pnpm test:db                                   # integration tests, dedicated test database only
```

Migrations are hand-reviewed SQL in `packages/db/migrations`. Destructive test helpers run only against a database
labeled `test` whose project is explicitly allowlisted; production migrations need an explicit flag.

### Chain tooling

`contracts/` is the [`equip-contracts`](https://github.com/Equip-GPU/equip-contracts) submodule. With
[Foundry](https://book.getfoundry.sh/) installed:

```bash
pnpm chain:build          # forge build in the submodule
pnpm chain:abi:check      # generated ABIs match the contracts
pnpm test:anvil           # deploys to a local Anvil node and runs the integration suite
```

## Deployment

The API and worker run as two services from this repository (`pnpm api:start`, `pnpm worker:start`). Migrations
run from a workstation with the migrator role before the API that needs them is deployed. Published packages are
released by pushing a `packages-v<version>` tag after bumping the four package versions.

## Related repositories

| Repository | Contents |
|---|---|
| [`equip-contracts`](https://github.com/Equip-GPU/equip-contracts) | `GpuEscrow`, `PayRouter`, `ProviderRegistry`, deployments |
| [`equip-web`](https://github.com/Equip-GPU/equip-web) | Web app at [equipgpu.com](https://equipgpu.com) |

## Risk

**Mainnet uses real funds.** The contracts passed an internal security review and have not been independently
audited. Paying with a stock token sells it. Borrowing on Morpho costs interest, and collateral can be liquidated if
its price falls. GPU providers can fail; failed starts are refunded, but no uptime is guaranteed. Read the
[risk disclosure](https://equipgpu.com/risk-disclosure) before using EQUIP. Nothing here is investment, legal or tax
advice.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
