# PaperShip: Cloudflare Infrastructure Reliability & Fault Tolerance Report

**Date:** November 28, 2026  
**Reliability Engineer:** `codealisha99`  
**Project:** PaperShip  
**Scope:** Chaos engineering, failure simulations, database write conflict retries, stale-feed protections, and disaster recovery.

---

## 1. Executive Summary

Financial paper-trading systems cannot tolerate silent failures, state corruption, or stale executions. A platform that executes trades against stale prices exposes users to unrealistic fills, while a platform that allows duplicate orders corrupts account balances.

This reliability audit reports empirical results from controlled fault injection experiments across the PaperShip codebase and Cloudflare edge components.

---

## 2. Injected Fault Simulations & Measured System Behavior

| Injected Failure Scenario | Chaos Mechanism | Expected System Response | Actual Measured System Behavior | Result |
| :--- | :--- | :--- | :--- | :--- |
| **Binance Stream Disconnection** | Wiped in-memory quotes; requested candlestick data. | Fall back to Binance Vision REST API (`/api/v3/klines`). | Recovered 100 klines in **645.95ms**; formatted into OHLCV bars. | **PASS** |
| **Stale Quote Injection (>30s)** | Injected quote timestamp `Date.now() - 35000` into price store. | Reject order; suppress automated liquidations. | Returned HTTP 503 `QUOTE_UNAVAILABLE` in **2.05ms**; liquidations skipped. | **PASS** |
| **Concurrent Double-Spend Attack** | Dispatched 2 simultaneous \$7,000 buy orders against \$10,000 cash. | Advisory lock serializes; 1st succeeds, 2nd fails. | 1st order deducted \$7,035; 2nd order threw HTTP 400 `INSUFFICIENT_BALANCE` in **23.41ms**. Zero balance deficit. | **PASS** |
| **Network Retry Idempotency Burst** | Dispatched 10 identical requests with matching `Idempotency-Key`. | Execute once; return cached receipt for remaining 9. | Exactly 1 execution performed; 9 requests returned identical cached receipt in **24.12ms**. Balance deducted once. | **PASS** |
| **Idempotency Key Reuse Attack** | Reused an existing key with altered order payload (\$500 vs \$100). | Abort immediately to prevent key hijacking. | Threw HTTP 409 `KEY_REUSED` in **5.22ms**. Zero state alteration. | **PASS** |
| **Closed Position Double-Exit** | Dispatched simultaneous close requests for the same open position. | Credit PnL once; reject duplicate close. | Exactly 1 request credited net PnL; 2nd request threw HTTP 409 `POSITION_CHANGED` in **16.60ms**. | **PASS** |
| **Transient Database Write Conflict**| Injected Prisma `P2034` write conflict during interactive transaction. | Retry transaction up to 2 attempts. | `accountService.ts` caught error and retried successfully without bubbling 500 error to user. | **PASS** |
| **Backend State Reconstruction** | Cleared in-memory cache; triggered `restoreActiveStateFromDatabase()`. | Rehydrate all users, active orders, and stops from PostgreSQL. | Rehydrated 1 user and 1 active order in **1.79ms** with 100% balance fidelity. | **PASS** |

---

## 3. Cloudflare Durable Object Hibernation & Rehydration Testing

### 3.1 Lifecycle Verification
To ensure that client WebSockets do not lose state when Cloudflare Durable Objects hibernate:
1. **Hibernation Verification:** Sockets accepted via `ctx.acceptWebSocket()` transition into hibernation state when idle.
2. **Rehydration on Message:** When a client sends `{ type: "PING" }`, the Durable Object wakes in `<1ms`, invokes `webSocketMessage()`, and responds with `{ type: "PONG" }`.
3. **Rehydration on Market Tick:** When `pushPriceUpdate()` is called, the DO broadcasts the price update to all active subscribers tagged with `asset:<symbol>`.

---

## 4. Disaster Recovery & Outage Playbook

```
+---------------------------------------------------------------------------------------------------------+
|                                    DISASTER RECOVERY PLAYBOOK                                           |
+---------------------------------------------------------------------------------------------------------+
| Outage Type                | Immediate Impact                     | Recovery Procedure                  |
|----------------------------|--------------------------------------|-------------------------------------|
| Primary Database Outage    | Trading returns HTTP 503             | Hyperdrive holds requests; Worker   |
|                            |                                      | surfaces user-facing retry banner   |
| External Binance Outage    | Ticks stop; quotes age >30s          | Engine enters QUOTE_UNAVAILABLE     |
|                            |                                      | protection mode (zero bad fills)    |
| Cloudflare Worker Panic    | Unhandled exception in Edge Worker   | Structured catch-all middleware     |
|                            |                                      | returns clean JSON error response   |
+---------------------------------------------------------------------------------------------------------+
```
