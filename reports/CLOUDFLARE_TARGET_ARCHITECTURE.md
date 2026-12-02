# PaperShip: Target Cloudflare Architecture & Infrastructure Design

**Date:** November 28, 2026  
**Architect / Author:** `codealisha99`  
**Project:** PaperShip  
**Status:** Approved for Implementation

---

## 1. Architectural Philosophy & Core Invariants

The target Cloudflare architecture transitions PaperShip from single-region monolithic container hosting on Railway to a globally distributed edge architecture on Cloudflare. 

### Core Architectural Invariants:
1. **Financial Transaction Atomicity:** Cloudflare Workers and Durable Objects **do not replace PostgreSQL ACID transactions**. All balance validations, order openings, closures, margin allocations, and 50 bps fee deductions execute within PostgreSQL interactive transactions protected by `SELECT pg_advisory_xact_lock(hashtext(userId))`.
2. **Zero Railway Runtime Dependencies:** All application services, WebSockets, background jobs, and API endpoints run on Cloudflare Workers, Durable Objects, and Cron Triggers.
3. **Sub-10ms Real-Time WebSocket Streaming:** Client WebSockets connect directly to Cloudflare Durable Objects utilizing the **Cloudflare WebSocket Hibernation API**, drastically reducing execution costs and memory footprint while enabling instant tick broadcasts.
4. **Resilient Multi-Tier Market Ingestion:** A centralized `MarketFeedDO` Durable Object maintains the active in-memory price storage and synthetic 50 bps spread calculations, with automated Cron Triggers and on-demand Binance REST fallback.

---

## 2. High-Level Target Architecture Diagram

```
+---------------------------------------------------------------------------------------------------------+
|                                    TARGET CLOUDFLARE TOPOLOGY                                           |
+---------------------------------------------------------------------------------------------------------+

                             [ TRADER CLIENT BROWSER ]
                                         |
                       +-----------------+-----------------+
                       | HTTPS                             | WSS
                       v                                   v
        +-----------------------------+     +-------------------------------+
        |  Cloudflare Edge / Pages    |     | Cloudflare Worker Edge Router |
        |  (papership.today)          |     | (/api/v2/*, /ws/*)            |
        +-----------------------------+     +-------------------------------+
                       |                                   |
                       | BFF Bridge                        | WSS Upgrade
                       v                                   v
        +-----------------------------+     +-------------------------------+
        |  Cloudflare Worker API      |     |  MarketCoordinatorDO          |
        |  - Express / Hono Router    |     |  (Durable Object)             |
        |  - Rate Limiting API        |     |  - WebSocket Hibernation API  |
        |  - PKCE / OAuth Handlers    |     |  - Client Subscriptions       |
        |  - Zod Request Validation   |     |  - In-Memory Quote Cache      |
        +-----------------------------+     +-------------------------------+
                       |                                   ^
                       | Hyperdrive Connection Pool        | Push Ticks
                       v                                   |
        +-----------------------------+     +-------------------------------+
        | PostgreSQL Database         |     | Binance Public Streams        |
        | (TimescaleDB / Managed PG)  |     | - WebSocket Stream            |
        | - pg_advisory_xact_lock     |     | - REST Kline / 24h Ticker     |
        | - active_orders / users     |     +-------------------------------+
        | - mutation_receipts         |                    ^
        +-----------------------------+                    |
                       ^                                   |
                       | Scheduled Tasks                   | Polling / Sync
        +--------------------------------------------------+
        | Cloudflare Cron Triggers                         |
        | - 10s: Market Watchdog & REST Quote Sync         |
        | - 1m: Balance & Equity Snapshot Pipeline         |
        | - 8h: Perpetual Funding Payments Rate Sync       |
        +--------------------------------------------------+
```

---

## 3. Cloudflare Service Selection & Responsibility Matrix

### 3.1 Cloudflare Workers (Backend API & Edge Gateway)
- **Role:** High-throughput REST API server handling all `/api/v2/*` endpoints.
- **Implementation:** Modern edge runtime with Hono / Express-compatible routing, native `crypto.subtle` for PKCE S256 and Google JWKS RS256 token verification.
- **Database Connectivity:** Uses **Cloudflare Hyperdrive** to accelerate database connections. Hyperdrive pools connections at the Cloudflare edge and caches database queries, slashing connection latency from 80ms down to <2ms.
- **Edge Rate Limiting:** Utilizes Cloudflare Worker Rate Limiting bindings directly on sensitive endpoints (`/api/v2/auth/*`, `/api/v2/trades/*`) without requiring an external Redis instance.

### 3.2 Cloudflare Durable Objects (Real-Time WebSockets & Market Coordination)
- **Role:** Replaces both the standalone `apps/Websocket` container and the `Redis Pub/Sub` broker.
- **Capabilities:**
  - **WebSocket Hibernation API:** Durable Objects sleep in memory when connections are idle and wake up automatically when incoming messages arrive or when new market ticks are pushed. This reduces execution charges by >90% compared to traditional 24/7 Node.js servers.
  - **Broadcast Coordination:** The `MarketCoordinatorDO` maintains a registry of client WebSocket connections subscribed to each asset (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`). When a tick arrives, it fans out JSON price packets to all active subscribers with zero network hops.
  - **In-Memory Quote Storage:** Serves as the high-speed quote cache for instant freshness checks (<1ms latency).

### 3.3 Cloudflare Queues (Asynchronous Event Processing & Dead-Letter Handling)
- **Role:** Asynchronous processing of non-critical background workflows:
  - Account activity audit logging (`AccountEvent` outbox processing).
  - Price alert triggers and notification delivery.
  - Execution metric logging and telemetry.
- **Resilience:** Implements dead-letter queues (DLQ) with exponential retry policies (max 5 retries) to ensure zero message loss during database maintenance windows.

### 3.4 Cloudflare Cron Triggers (Scheduled Financial Jobs)
Replaces all background `setInterval` timers in Node.js:
1. `*/1 * * * *` (Every minute): **Snapshot Service** — triggers equity and balance snapshots for active accounts.
2. `0 */8 * * *` (Every 8 hours): **Perpetual Funding Rate Engine** — calculates funding rate differentials and transfers funding payments between long and short positions.
3. `0 2 * * *` (Daily at 02:00 UTC): **Tape Pruning** — deletes trade tape records older than `TRADE_RETENTION_DAYS`.
4. `*/1 * * * *` (Every minute): **Market Health Watchdog** — verifies quote freshness; triggers automated REST ticker sync if prices have not updated in >30s.

### 3.5 Cloudflare D1 & R2 Evaluation
- **Cloudflare D1:** D1 is an edge SQLite database. While suitable for lightweight metadata, it lacks the advanced transaction isolation, advisory locking (`pg_advisory_xact_lock`), and TimescaleDB hypertable partitioning required by PaperShip. **Verdict: Retain PostgreSQL for primary ledger; D1 not used.**
- **Cloudflare R2:** Evaluated for report archiving and public verification assets (e.g. screenshot proofs). Lightweight and zero-egress cost.

### 3.6 Cloudflare Containers Evaluation
- **Verdict: NOT REQUIRED.** The entire PaperShip application stack compiles cleanly into Cloudflare Workers, Durable Objects, and Cron Triggers. Introducing containers would violate the zero-overhead edge design and re-introduce single-region server vulnerabilities.

---

## 4. Redis Replacement Strategy

| Previous Redis Function | Cloudflare Architectural Replacement | Technical Justification |
| :--- | :--- | :--- |
| **Market Ticker Pub/Sub** | `MarketCoordinatorDO` Durable Object | In-memory fan-out to hibernating WebSockets; zero external network latency; sub-millisecond distribution. |
| **Live Quote Storage** | Durable Object In-Memory Storage & Workers KV | Strongly consistent read within the coordinator DO; sub-millisecond retrieval for execution checks. |
| **API Rate Limiting** | Native Cloudflare Rate Limiting Binding | Edge-enforced rate limiting before requests reach the execution worker; blocks DDoS at the Cloudflare network perimeter. |
| **Client Session Tokens** | PostgreSQL `AuthSession` + KV Cache | Database ACID session revocation strictly preserved; optional KV read cache for high-frequency reads. |

---

## 5. Failure Modes & Operational Trade-Offs

| Failure Mode | Impact | Automated Edge Mitigation |
| :--- | :--- | :--- |
| **External Postgres Unavailability** | Worker cannot write orders; HTTP 500 risk. | Worker catches connection errors; Hyperdrive gracefully retries pooled connections; returns HTTP 503 `SERVICE_UNAVAILABLE` with `Retry-After: 15`. |
| **Binance WebSocket Disconnection** | Live trade stream halts. | `MarketCoordinatorDO` detects absence of ticks for >10s; automatically triggers on-demand REST refresh to Binance Vision API (`/api/v3/ticker/24hr` and `/api/v3/klines`). |
| **Durable Object Eviction** | DO removed from edge memory during idle periods. | WebSocket Hibernation API persists connection state; DO automatically rehydrates when client sends message or tick arrives. |
| **Sudden Traffic Spike (10k Users)** | High load on database connection pool. | Hyperdrive connection pooling absorbs spikes; read queries served from cache; advisory locks serialize per-user writes safely. |

---

## 6. Estimated Monthly Cost Comparison (Railway vs Cloudflare)

| Infrastructure Item | Railway (Previous) | Cloudflare Edge (Target) | Monthly Savings |
| :--- | :--- | :--- | :--- |
| **API Backend Containers** | \$20.00 / month (2 vCPU, 4GB RAM) | \$5.00 / month (Cloudflare Workers Paid Plan) | -\$15.00 |
| **WebSocket Streaming Server**| \$20.00 / month (Always-on Container) | \$0.00 - \$2.50 / month (Durable Objects Hibernation) | -\$17.50 |
| **Price Poller Background Worker**| \$10.00 / month | \$0.00 (Bundled in Worker & Cron Triggers) | -\$10.00 |
| **Redis In-Memory Database**| \$10.00 / month | \$0.00 (Replaced by Durable Objects & Edge Rate Limit)| -\$10.00 |
| **PostgreSQL Database** | \$20.00 / month (Railway PG) | \$0.00 - \$20.00 (Managed PG + Hyperdrive Free Tier)| \$0.00 |
| **Egress Bandwidth** | \$0.10 / GB | **\$0.00 (Zero Cloudflare Egress Fees)** | Complete Bandwidth Savings |
| **TOTAL ESTIMATED MONTHLY** | **~\$80.00 / month** | **~\$5.00 - \$15.00 / month** | **>80% Cost Reduction** |
