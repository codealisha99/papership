# PaperShip: Cloudflare Pre-Migration Architecture Audit

**Date:** November 28, 2026  
**Auditor / Author:** `codealisha99`  
**Project:** PaperShip (formerly Orbit Ledger)  
**Objective:** Comprehensive audit of existing Railway and Vercel infrastructure, service inventories, database schemas, Redis usage, real-time streaming, and background jobs to establish an exact baseline for zero-dependency Cloudflare migration.

---

## 1. Executive Summary

PaperShip currently operates across two hosting environments:
1. **Frontend Hosting:** Vercel Edge (`https://www.papership.today/`, apex `https://papership.today`), running Next.js 15 App Router with a server-side Backend-For-Frontend (BFF) proxy bridge (`/api/bridge/[...path]`).
2. **Backend & Supporting Services:** Railway, hosting three containerized services configured via `railway.json`:
   - `@papership/backend`: Express 5 REST API on Node.js/Bun (port 5000).
   - `@papership/websocket`: Dedicated Node.js WebSocket streaming server using `ws` (port 8080).
   - `@papership/price_poller`: Dedicated background worker streaming Binance WebSocket `aggTrade` events into Redis Pub/Sub and PostgreSQL.
3. **Data Stores:**
   - PostgreSQL 16 with TimescaleDB extension (schema managed by Prisma ORM).
   - Redis 7 (used for real-time market quote Pub/Sub, rate limiting, and in-memory price storage).
   - SQLite (`.data/market-spool.sqlite`) for local poller tick spooling.

The target architecture must eliminate **all runtime dependencies on Railway**, migrating application services to Cloudflare's edge platform while strictly preserving PostgreSQL ACID guarantees, financial ledger invariants, BigInt scaled-cents precision, multi-provider OAuth, and real-time market data streaming.

---

## 2. Inventory of Current Railway Services & Architecture

### 2.1 Railway Service Inventory

| Service Name | Source Directory | Runtime / Framework | Configuration File | Purpose & Ports |
| :--- | :--- | :--- | :--- | :--- |
| **Backend API** | `apps/Backend` | Bun / Express 5 | `railway.json` (root) | Port 5000. Handles user auth, order execution, position lifecycle, risk monitors, snapshots. |
| **WebSocket Streamer**| `apps/Websocket` | Bun / Node.js `ws` | `apps/Websocket/railway.json` | Port 8080. Accepts client WebSocket connections, verifies ticket JWTs, streams live prices from Redis. |
| **Price Poller** | `apps/Price_Poller` | Bun / TypeScript | `apps/Price_Poller/railway.json` | Background worker. Ingests Binance WS `aggTrade`, computes synthetic 50 bps spread, publishes to Redis. |

### 2.2 Frontend Framework & Vercel Evaluation

- **Framework:** Next.js 15.5.28 App Router, React 19.3.1, Tailwind CSS.
- **Current Host:** Vercel Global Edge Network (`https://www.papership.today`).
- **Bridge Architecture:** All client-side requests pass through `apps/Frontend/src/app/api/bridge/[...path]/route.ts`. The bridge:
  - Sanitizes paths against directory traversal.
  - Validates origin (Anti-CSRF).
  - Translates HttpOnly `papership-session` cookies into upstream `Authorization: Bearer <token>` headers.
  - Appends HMAC client IP attestation signatures (`signedClientHeaders`).
  - Strips auth tokens from responses before returning to browser.
- **Evaluation: Vercel vs Cloudflare Pages/Workers:**
  - *Option A: Keep on Vercel:* Seamless Next.js 15 App Router compatibility, already live and operational on `papership.today`.
  - *Option B: Move to Cloudflare Pages (via `@cloudflare/next-on-pages` or OpenNext):* Consolidates entire stack under Cloudflare DNS and WAF, eliminates cross-cloud egress latency between Vercel and Cloudflare Workers, and enforces zero third-party platform lock-in.
  - *Recommendation:* **Cloudflare-Unified Edge Architecture.** Deploy the Next.js frontend to Cloudflare Pages / OpenNext or route traffic via Cloudflare reverse proxy worker, while deploying the backend API and WebSocket coordinator to Cloudflare Workers and Durable Objects.

---

## 3. Database Architecture & PostgreSQL Schema

### 3.1 Persistence Engine
- **Engine:** PostgreSQL 16 with TimescaleDB hypertable extension.
- **ORM:** Prisma ORM 7.10.1 (`packages/database/prisma/schema.prisma`).
- **Migration History:** 7 sequential migrations in `packages/database/prisma/migrations`:
  1. `20260406142440_init`: Core tables (`User`, `Account`, `Trade`, `Position`, `Order`).
  2. `20261018100000_market_candle_history`: `MarketCandle` OHLCV table with compound index `[symbol, interval, timestamp]`.
  3. `20261018110000_account_integrity`: Integer-scaled balance constraints (`balanceCents >= 0`).
  4. `20261019010000_workspace`: User watchlists and alert thresholds.
  5. `20261019020000_security_sessions`: `AuthSession` model with IP, user agent, expiration.
  6. `20261025090000_perpetual_funding`: Funding payments and rate adjustments.
  7. `20261118120000_provider_identities`: `ProviderIdentity` multi-provider OAuth model.

### 3.2 Critical Financial Models & Locking Mechanics
- `User`: Primary account record with `balanceCents` (scaled cents) and optimistic concurrency `version`.
- `ActiveOrder`: Leveraged open positions with margin, entry fee, notional cents, and trailing stops.
- `ClosedOrder`: Historical closed positions recording entry fee, exit fee, funding accruals, net PnL, close reasons.
- `MutationReceipt`: Compound primary key `@@id([userId, key])` storing request fingerprints and responses for idempotent retry.
- `AccountEvent`: Transactional outbox with compound unique constraint `@@unique([userId, version])`.
- **Locking Invariant:** `accountService.ts` executes `SELECT pg_advisory_xact_lock(hashtext(${userId}))` inside an interactive Prisma transaction. This lock is strictly database-level and must remain in PostgreSQL.

---

## 4. Redis Usage & Dependency Audit

Every occurrence of Redis in the codebase was audited:

| Component | File Path | Redis Operations | Function / Purpose | Cloudflare Migration Strategy |
| :--- | :--- | :--- | :--- | :--- |
| **Market Data Pub/Sub** | `apps/Price_Poller/src/redish-publisher.ts` | `redis.publish(channel, JSON.stringify(priceData))` | Broadcasts synthetic 50 bps spread trade ticks. | **Cloudflare Durable Objects / WebSockets:** A centralized MarketCoordinator DO broadcasts ticks to connected clients. |
| **WebSocket Ingestion** | `apps/Websocket/src/websocket-server.ts` | `redis.subscribe(channel)` | Receives ticks from Redis and pushes to client WebSockets. | **Cloudflare Durable Objects:** Clients connect via WebSocket directly to DO. |
| **API Rate Limiting** | `apps/Backend/src/middleware/rateLimit.ts` | `rate-limit-redis` | Limits login, trade, and quote endpoint abuse. | **Cloudflare Workers Rate Limiting API:** Native edge rate limiting without external Redis. |
| **In-Memory Quote Cache**| `apps/Backend/src/services/services.ts` | In-memory `Map` + Redis | Caches latest bid/ask quotes for trade execution checks. | **Durable Object Storage / KV:** Durable Object state or Workers KV with REST fallback. |

---

## 5. Background Workers & Scheduled Jobs Audit

| Job / Worker | Current Execution | Frequency | Purpose | Cloudflare Target Implementation |
| :--- | :--- | :--- | :--- | :--- |
| **Binance Price Poller** | Long-running container (`apps/Price_Poller`) | Continuous WebSocket | Streams `aggTrade` from Binance WS, publishes to Redis, writes to Postgres. | **Worker WebSocket Client / Cron Fallback:** Worker connects to Binance stream or Cron Trigger polls 24h ticker/klines with DO tick broadcasting. |
| **Risk / Liquidation Monitor**| `apps/Backend/src/services/positionMonitor.ts` | Interval (1000ms) | Evaluates active positions against mark price; liquidates if margin depleted; ratchets trailing stops. | **Durable Object Alarm / Worker Cron:** DO alarm scheduled every 1-5 seconds or triggered on mark price tick update. |
| **Snapshot Service** | `apps/Backend/src/services/snapshotService.ts` | Interval (10,000ms) | Records `UserSnapshot` and `OrderSnapshot` history. | **Cloudflare Cron Trigger:** Runs every minute or DO alarm for active traders. |
| **Perpetual Funding Rate** | `apps/Backend/src/services/perpFunding.ts` | Periodic (8h / hourly) | Computes funding payments between longs and shorts. | **Cloudflare Cron Trigger:** Scheduled 8-hour or hourly cron trigger. |
| **Tape Pruning** | `apps/Price_Poller/src/database.ts` | Every 30 min | Prunes trade tape older than `TRADE_RETENTION_DAYS`. | **Cloudflare Cron Trigger:** Daily/hourly maintenance cron. |

---

## 6. Authentication, OAuth & Security Audit

- **OAuth 2.0 Providers:**
  - Google: RFC 7636 PKCE S256 (`code_challenge` / `code_verifier`), Google live JWKS RS256 token verification (`https://www.googleapis.com/oauth2/v3/certs`), CSRF state cookie, OIDC nonce.
  - GitHub: Token exchange, `/user` and `/user/emails` verification fallback (`verified: true && primary: true`).
- **Session Architecture:**
  - Session tokens stored in `AuthSession` PostgreSQL table with cascade deletion.
  - Cookies configured as `papership-session` with `HttpOnly`, `SameSite=Lax`, `Secure` in production.
  - Client WebSocket connections require dedicated short-lived tickets (`WS_AUDIENCE`) issued via `/api/v2/user/socket-ticket`.
- **Cloudflare Impact:** Cloudflare Workers natively support Web Crypto APIs (`crypto.subtle`), enabling high-performance PKCE S256 hashing, HMAC signing, and RS256 JWKS verification at the edge without Node.js crypto polyfill overhead.

---

## 7. Component-by-Component Railway-to-Cloudflare Migration Mapping

```
+---------------------------------------------------------------------------------------------------------+
|                                    COMPONENT MIGRATION MAPPING                                          |
+---------------------------------------------------------------------------------------------------------+
| Current Railway Component       | Current Technology          | Target Cloudflare Component             |
|---------------------------------|-----------------------------|-----------------------------------------|
| Backend REST API                | Express on Node/Bun (Port 5000) | Cloudflare Worker (Edge API / Hono)     |
| WebSocket Streaming Server      | Node.js ws (Port 8080)      | Cloudflare Durable Object (WebSockets)  |
| Price Poller Background Worker  | Long-running Bun process    | Cloudflare Worker / Cron / Binance WS   |
| Market Data Redis Pub/Sub       | Redis 7.2 Container         | Cloudflare Durable Objects (In-Memory)  |
| API Rate Limiting               | rate-limit-redis            | Cloudflare Native Edge Rate Limiting    |
| Position Risk & Liquidation     | setInterval in Node.js      | Durable Object Alarms / Event-Driven    |
| Balance & Equity Snapshots      | setInterval in Node.js      | Cloudflare Cron Triggers                |
| Perpetual Funding Payments      | setInterval in Node.js      | Cloudflare Cron Triggers                |
| PostgreSQL Database             | Managed Postgres/Timescale  | External Managed Postgres + Hyperdrive  |
| CI/CD Pipeline                  | GitHub Actions -> Railpack  | GitHub Actions -> Wrangler Deployment   |
+---------------------------------------------------------------------------------------------------------+
```
