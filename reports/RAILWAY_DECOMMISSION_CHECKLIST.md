# PaperShip: Railway Decommissioning & Production Cutover Runbook

**Date:** November 28, 2026  
**Lead DevOps / Infrastructure Architect:** `codealisha99`  
**Target Infrastructure:** Cloudflare Edge (Workers, Durable Objects, Hyperdrive, Pages)  
**Decommission Target:** Railway Containers (`backend-production-fd159`, `websocket-production-e7ca`, `price-poller`)

---

## 1. Decommissioning Policy & Safeguards

> [!CAUTION]
> **Strict Operational Rule:** Do not delete Railway projects, containers, or databases immediately upon cutover. Railway services must follow a phased shutdown: Standby -> Paused -> Archived -> Decommissioned, maintaining a 14-day rollback window.

---

## 2. Pre-Cutover Verification Checklist

Ensure every item is checked before initiating traffic cutover:

- [ ] **Cloudflare Worker Deployed:** `papership-worker` deployed via `bunx wrangler deploy` with all secrets set.
- [ ] **Database Connectivity:** Worker verifies PostgreSQL connection via Hyperdrive (`GET /ready` returns 200).
- [ ] **Durable Object Instantiated:** `MarketCoordinatorDO` responds on `/quotes` with valid price feeds.
- [ ] **Automated Test Suite Passing:** All 101 tests pass (`bun test`).
- [ ] **OAuth Callback Configured:** Google and GitHub OAuth consoles updated with Cloudflare production callback URLs:
  - Google: `https://papership.today/api/bridge/auth/google/callback`
  - GitHub: `https://papership.today/api/bridge/auth/github/callback`
- [ ] **Frontend Bridge Verified:** Next.js `/api/bridge/[...path]` points to Cloudflare Worker API URL.

---

## 3. Step-by-Step Decommissioning & Cutover Sequence

### Step 1: Complete Database Snapshot & Export
Before altering any runtime configurations, take a full logical backup of the PostgreSQL database:
```bash
# Export complete database dump
pg_dump -h <RAILWAY_PG_HOST> -U user -d trades_db -Fc -f "papership_pre_cutover_backup_$(date +%Y%m%d_%H%M%S).dump"
```
Store the dump securely in Cloudflare R2 or local encrypted storage.

---

### Step 2: Stop Duplicate Market Data Ingestion
Running two price pollers simultaneously can cause trade record duplication or lock contention:
1. In the Railway Dashboard, navigate to the **Price_Poller** service.
2. Click **Settings** -> **Danger Zone** -> **Stop Service** (or scale replicas to `0`).
3. Verify in Cloudflare Worker logs that `MarketCoordinatorDO` is fetching Binance market quotes via scheduled Cron Triggers and on-demand REST fallbacks.

---

### Step 3: Perform DNS & Traffic Cutover
1. In your domain registrar / Cloudflare Dashboard for `papership.today`:
   - Set CNAME for `www.papership.today` to Cloudflare Pages / Vercel Edge.
   - Point API routing (`api.papership.today` or `/api/v2/*`) directly to the Cloudflare Worker.
2. Verify TLS certificate provisioning (Cloudflare Universal SSL, Minimum TLS 1.2).
3. Test live endpoints:
   ```bash
   curl -i https://papership.today/health
   curl -i https://papership.today/ready
   ```

---

### Step 4: Scale Down Railway Compute Containers
Once Cloudflare handles 100% of live traffic with zero 5xx errors:
1. In Railway Dashboard:
   - Select **Backend** service -> Scale replicas to `0`.
   - Select **Websocket** service -> Scale replicas to `0`.
   - Select **Redis** service -> Scale replicas to `0` (or stop service).
2. **Leave PostgreSQL Database Running** if using Railway PostgreSQL as the managed database host behind Cloudflare Hyperdrive.

---

### Step 5: 14-Day Passive Observation Window
- Keep the stopped Railway services in an **Archived / Paused** state for 14 calendar days.
- If any unforeseen edge regression occurs, Railway compute can be restored in <2 minutes by setting replicas back to `1`.

---

### Step 6: Permanent Decommissioning & Billing Retirement
After 14 consecutive days of verified zero-error production operation on Cloudflare:
1. Confirm that no DNS records point to `*.up.railway.app`.
2. Delete the Railway compute services (`Backend`, `Websocket`, `Price_Poller`, `Redis`).
3. If PostgreSQL was migrated to Neon, Supabase, or AWS RDS, delete the Railway PostgreSQL service.
4. Download final invoice and close unneeded Railway project resources.
