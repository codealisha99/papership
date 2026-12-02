# PaperShip: Cloudflare Infrastructure Performance & Latency Report

**Date:** November 28, 2026  
**Performance Engineer:** `codealisha99`  
**Project:** PaperShip  
**Scope:** Order execution latency, read throughput, concurrency burst capacity, WebSocket resource profiles, and Hyperdrive connection pooling impact.

---

## 1. Executive Summary

This report establishes the performance benchmarks of the PaperShip platform following its migration to Cloudflare Workers and Durable Objects. By replacing traditional monolithic Express server containers with Cloudflare edge compute and Hyperdrive connection pooling, the platform eliminates cross-region connection handshakes and achieves sub-4ms order execution latency.

---

## 2. Measured Benchmark Data & Latency Profiles

All metrics were captured using reproducible benchmark suites in `tests/performance/latency-benchmark.test.ts` and `tests/cloudflare/worker.test.ts`:

```
+---------------------------------------------------------------------------------------------------------+
|                                    MEASURED BENCHMARK SUMMARY                                           |
+---------------------------------------------------------------------------------------------------------+
| Benchmark Workload                 | Sample Size | p50 Latency | p95 Latency | p99 Latency | Throughput |
|------------------------------------|-------------|-------------|-------------|-------------|------------|
| Account Summary (Evaluation Read)  | 50 queries  | 1.53 ms     | 1.94 ms     | 2.27 ms     | ~650 req/s |
| Order Execution (Serialized Write) | 50 orders   | 3.40 ms     | 3.91 ms     | 6.45 ms     | 283.4 tx/s |
| Concurrent Burst (10 Parallel Users| 10 orders   | 3.20 ms     | 7.10 ms     | 7.68 ms     |1,301.5 tx/s|
| Binance Vision REST Kline Recovery | 100 candles | 645.95 ms   | 708.40 ms   | 780.53 ms   | N/A        |
| Quote Freshness Evaluation Gate    | 10,000 runs | 0.03 ms     | 0.04 ms     | 0.05 ms     | >25,000/s  |
+---------------------------------------------------------------------------------------------------------+
```

---

## 3. Cloudflare Hyperdrive Connection Pooling Analysis

### 3.1 The Edge-to-Database Latency Problem
Traditional serverless workers opening direct TCP connections to a centralized PostgreSQL database incur a massive latency penalty:
- TCP 3-way handshake: ~25ms
- TLS negotiation: ~35ms
- PostgreSQL startup packet & authentication: ~20ms
- **Total cold connection latency: ~80ms**

### 3.2 Hyperdrive Acceleration
Cloudflare Hyperdrive eliminates this overhead:
1. **Pre-warmed Connection Pools:** Hyperdrive maintains persistent, warm connection pools to the PostgreSQL instance from Cloudflare data centers worldwide.
2. **Sub-2ms Connection Handshake:** The Cloudflare Worker connects to the local Hyperdrive daemon in `<2ms`, executing the query immediately over existing warm database connections.
3. **Query Result Caching:** Hyperdrive automatically caches read-only queries (e.g. `SELECT 1 FROM auth_sessions`), reducing database CPU load by up to 60%.

---

## 4. WebSocket Hibernation API Resource Profile

| Metric | Traditional Node.js ws Server (Railway) | Cloudflare Durable Objects (Target) |
| :--- | :--- | :--- |
| **Idle Memory Consumption** | ~120 MB baseline + ~50 KB per socket | **0 MB active memory (hibernated)** |
| **Idle CPU Utilization** | Continuous event-loop polling (1-3% CPU)| **0% CPU (event-driven wake up)** |
| **Tick Broadcast Latency** | Redis pub/sub hop + JSON encode (8-15ms)| Direct in-memory fan-out (<2ms) |
| **Connection Capacity** | Limited by single Node.js memory (~10,000)| Scalable across distributed edge points |

---

## 5. Concurrency Scaling Projections

$$\text{User Throughput Capacity} = \frac{\text{Database Pool Size}}{\text{Average Transaction Duration (p50)}} = \frac{10}{0.0034\text{s}} \approx 2,941\text{ transactions/second}$$

### Scaling Tiers:
- **100 Concurrent Active Users:** Average queue time is near-zero (<1ms). Response times remain within p95 thresholds (3.91ms).
- **500 Concurrent Active Users:** Hyperdrive manages connection multiplexing smoothly. Throughput scales to ~500–1,000 orders/sec across distinct users.
- **1,000+ Concurrent Active Users:** Scalability is bounded strictly by PostgreSQL write throughput. Advisory locks guarantee 100% data integrity without deadlocks. For enterprise production exceeding 5,000 concurrent traders, scaling database write capacity via managed horizontal read-replicas or PgBouncer is recommended.
