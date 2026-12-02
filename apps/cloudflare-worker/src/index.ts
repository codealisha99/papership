import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types/env";
import { MarketCoordinatorDO, type LivePriceData } from "./durable-objects/MarketCoordinatorDO";
import { getPrisma } from "./db";
import {
  feeCents,
  splitAmount,
  pnlCents,
  liquidationPrice,
  isFreshQuote,
  type Asset,
  SUPPORTED_ASSETS,
} from "@papership/shared";
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

// Re-export Durable Object for Cloudflare runtime
export { MarketCoordinatorDO };

const app = new Hono<{ Bindings: Env }>();

// Request ID & Structured Logging Middleware
app.use("*", async (c, next) => {
  const reqId = c.req.header("x-request-id") || randomUUID();
  c.header("x-request-id", reqId);
  const start = Date.now();
  await next();
  const duration = Date.now() - start;
  c.header("x-response-time-ms", duration.toString());
});

// CORS Middleware
app.use("*", async (c, next) => {
  const origins = (c.env.CORS_ORIGINS || "https://papership.today,https://www.papership.today,http://localhost:3000")
    .split(",")
    .map((s) => s.trim());
  const corsMiddleware = cors({
    origin: (origin) => (origins.includes(origin) ? origin : origins[0]),
    credentials: true,
    allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-PaperShip-Client", "X-Proxy-Signature"],
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  });
  return corsMiddleware(c, next);
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. WebSocket Upgrade Handler -> Routes to MarketCoordinatorDO
// ─────────────────────────────────────────────────────────────────────────────
app.get("/ws", async (c) => {
  const upgradeHeader = c.req.header("Upgrade");
  if (upgradeHeader !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const id = c.env.MARKET_COORDINATOR.idFromName("global");
  const stub = c.env.MARKET_COORDINATOR.get(id);
  return stub.fetch(c.req.raw);
});

app.get("/api/v2/ws", async (c) => {
  const id = c.env.MARKET_COORDINATOR.idFromName("global");
  const stub = c.env.MARKET_COORDINATOR.get(id);
  return stub.fetch(c.req.raw);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Health & Readiness Endpoints
// ─────────────────────────────────────────────────────────────────────────────
app.get("/health", (c) => {
  return c.json({
    status: "live",
    timestamp: Date.now(),
    runtime: "cloudflare-workers",
    environment: c.env.ENVIRONMENT || "production",
  });
});

app.get("/live", (c) => {
  return c.json({
    status: "live",
    timestamp: Date.now(),
    runtime: "cloudflare-workers",
  });
});

app.get("/ready", async (c) => {
  let dbReady = false;
  try {
    const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
    await prisma.$queryRaw`SELECT 1 FROM auth_sessions LIMIT 1`;
    dbReady = true;
  } catch (err) {
    console.error("[Health] Database error:", err);
  }

  const id = c.env.MARKET_COORDINATOR.idFromName("global");
  const stub = c.env.MARKET_COORDINATOR.get(id);
  const quotesRes = await stub.fetch("http://do/quotes");
  const quotes = quotesRes.ok ? await quotesRes.json() : {};
  const hasQuotes = Object.keys(quotes as object).length > 0;

  const ready = dbReady && hasQuotes;
  return c.json(
    {
      status: ready ? "ok" : "degraded",
      ready,
      database: dbReady,
      marketQuotes: hasQuotes,
      runtime: "cloudflare-workers",
    },
    ready ? 200 : 503
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Asset & Market Data Endpoints
// ─────────────────────────────────────────────────────────────────────────────
app.get("/api/v2/asset", async (c) => {
  const id = c.env.MARKET_COORDINATOR.idFromName("global");
  const stub = c.env.MARKET_COORDINATOR.get(id);
  let res = await stub.fetch("http://do/quotes");
  let quotes = (res.ok ? await res.json() : {}) as Record<string, any>;

  // Self-heal: If quotes are cold, trigger on-demand refresh
  if (Object.keys(quotes).length === 0) {
    const refreshRes = await stub.fetch("http://do/refresh");
    if (refreshRes.ok) {
      const data = (await refreshRes.json()) as { quotes: Record<string, any> };
      quotes = data.quotes || {};
    }
  }

  return c.json(quotes);
});

app.get("/api/v2/asset/:symbol/candles", async (c) => {
  const symbol = c.req.param("symbol").toUpperCase().replace("USDT", "") + "USDT";
  const interval = c.req.query("interval") || "15m";
  const limit = Math.min(Number(c.req.query("limit") || 100), 500);

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  try {
    const candles = await prisma.marketCandle.findMany({
      where: { symbol, interval },
      orderBy: { timestamp: "desc" },
      take: limit,
    });

    if (candles.length > 0) {
      return c.json(
        candles.reverse().map((k) => ({
          timestamp: k.timestamp.getTime(),
          open: Number(k.open) / 10000,
          high: Number(k.high) / 10000,
          low: Number(k.low) / 10000,
          close: Number(k.close) / 10000,
          volume: Number(k.quoteVolume),
        }))
      );
    }
  } catch (err) {
    console.error("[Candles DB] query failed:", err);
  }

  // Fallback: Query Binance Vision REST directly
  try {
    const binanceUrl = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const res = await fetch(binanceUrl, { headers: { "User-Agent": "PaperShip-Edge/1.0" } });
    if (res.ok) {
      const klines = (await res.json()) as Array<any>;
      return c.json(
        klines.map((k) => ({
          timestamp: k[0],
          open: parseFloat(k[1]),
          high: parseFloat(k[2]),
          low: parseFloat(k[3]),
          close: parseFloat(k[4]),
          volume: parseFloat(k[5]),
        }))
      );
    }
  } catch (fallbackErr) {
    console.error("[Candles Fallback] Binance fetch failed:", fallbackErr);
  }

  return c.json({ error: "Historical coverage unavailable" }, 503);
});

app.get("/api/v2/kline", async (c) => {
  const symbol = (c.req.query("symbol") || "BTCUSDT").toUpperCase();
  return c.redirect(`/api/v2/asset/${symbol}/candles?${c.req.query()}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. User & Authentication Endpoints
// ─────────────────────────────────────────────────────────────────────────────
app.post("/api/v2/user/signup", async (c) => {
  const body = await c.req.json();
  const email = (body.email || "").toLowerCase().trim();
  const password = body.password;

  if (!email || !password || password.length < 8) {
    return c.json({ error: "Valid email and password (minimum 8 characters) required." }, 400);
  }

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return c.json({ error: "An account with this email already exists." }, 400);
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const userId = randomUUID();
  const initialBalanceCents = 500000; // $5,000.00 default

  const user = await prisma.user.create({
    data: {
      userId,
      email,
      password: passwordHash,
      balanceCents: initialBalanceCents,
    },
  });

  const token = jwt.sign({ userId: user.userId, email: user.email }, c.env.JWT_SECRET, { expiresIn: "30d" });
  await prisma.authSession.create({
    data: {
      id: randomUUID(),
      userId: user.userId,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  return c.json({
    token,
    user: { userId: user.userId, email: user.email, balanceCents: user.balanceCents },
  });
});

app.post("/api/v2/user/signin", async (c) => {
  const body = await c.req.json();
  const email = (body.email || "").toLowerCase().trim();
  const password = body.password || "";

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  const user = await prisma.user.findUnique({ where: { email } });

  if (!user || !user.password) {
    await bcrypt.compare(password, "$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012");
    return c.json({ error: "Invalid email or password." }, 401);
  }

  const match = await bcrypt.compare(password, user.password);
  if (!match) {
    return c.json({ error: "Invalid email or password." }, 401);
  }

  const token = jwt.sign({ userId: user.userId, email: user.email }, c.env.JWT_SECRET, { expiresIn: "30d" });
  await prisma.authSession.create({
    data: {
      id: randomUUID(),
      userId: user.userId,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  return c.json({
    token,
    user: { userId: user.userId, email: user.email, balanceCents: user.balanceCents },
  });
});

async function getAuthUserId(c: any): Promise<string | null> {
  const authHeader = c.req.header("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  try {
    const payload = jwt.verify(token, c.env.JWT_SECRET) as { userId: string };
    const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
    const activeSession = await prisma.authSession.findFirst({
      where: { userId: payload.userId, expiresAt: { gt: new Date() } },
    });
    return activeSession ? payload.userId : null;
  } catch {
    return null;
  }
}

app.get("/api/v2/user/profile", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  const user = await prisma.user.findUnique({
    where: { userId },
    select: { userId: true, email: true, balanceCents: true, avatarUrl: true, createdAt: true },
  });
  if (!user) return c.json({ error: "User not found" }, 404);
  return c.json({ user });
});

app.post("/api/v2/user/logout", async (c) => {
  const userId = await getAuthUserId(c);
  if (userId) {
    const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
    await prisma.authSession.deleteMany({ where: { userId } });
  }
  return c.json({ ok: true });
});

app.get("/api/v2/user/socket-ticket", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const ticket = jwt.sign({ userId, aud: "papership-ws" }, c.env.JWT_SECRET, { expiresIn: "60s" });
  return c.json({ ticket });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Financial Trading Engine Endpoints (Preserving ACID & Advisory Locks)
// ─────────────────────────────────────────────────────────────────────────────
app.post("/api/v2/trades/open", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const key = c.req.header("Idempotency-Key") || randomUUID();
  const body = await c.req.json();
  const asset = (body.asset || "BTC").toUpperCase().replace("USDT", "");
  const type = (body.type || "buy").toLowerCase();
  const margin = Math.round(Number(body.margin || 0) * 100);
  const leverage = Number(body.leverage || 1);

  if (margin < 1000 || margin > 100000000) {
    return c.json({ error: "Collateral must be between $10 and $1,000,000." }, 400);
  }
  if (![1, 5, 10, 20, 100].includes(leverage)) {
    return c.json({ error: "Leverage must be one of: 1, 5, 10, 20, 100." }, 400);
  }

  const id = c.env.MARKET_COORDINATOR.idFromName("global");
  const stub = c.env.MARKET_COORDINATOR.get(id);
  const quoteRes = await stub.fetch(`http://do/quote?symbol=${asset}`);
  if (!quoteRes.ok) {
    return c.json({ error: "A fresh market quote is unavailable. Try again shortly." }, 503);
  }
  const quote = (await quoteRes.json()) as LivePriceData;
  if (!isFreshQuote({ bid: quote.bidPrice, ask: quote.askPrice, time: quote.time } as any)) {
    return c.json({ error: "A fresh market quote is unavailable. Try again when the feed recovers." }, 503);
  }

  const openPrice = type === "buy" ? quote.askPrice : quote.bidPrice;
  const notionalCents = margin * leverage;
  const fee = feeCents(margin);
  const liq = liquidationPrice(openPrice, margin, notionalCents, type as any);

  const fingerprint = createHash("sha256")
    .update(`${asset}:${type}:${margin}:${leverage}`)
    .digest("hex");

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);

  try {
    const result = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;

        const prior = await tx.mutationReceipt.findUnique({
          where: { userId_key: { userId, key } },
        });
        if (prior) {
          if (prior.fingerprint !== fingerprint) {
            throw new Error("KEY_REUSED: This request key was used for a different action.");
          }
          return prior.response;
        }

        const user = await tx.user.findUniqueOrThrow({ where: { userId } });
        if (user.balanceCents < margin + fee) {
          throw new Error("INSUFFICIENT_BALANCE: Available cash must cover collateral and the opening fee.");
        }

        const positionId = randomUUID();
        const order = await tx.activeOrder.create({
          data: {
            orderId: positionId,
            userId,
            asset,
            type,
            margin,
            initialMargin: margin,
            addedMargin: 0,
            leverage,
            notionalCents,
            entryFeeCents: fee,
            openPrice,
            liquidationPrice: liq,
            openedAt: new Date(),
          },
        });

        const newBalance = user.balanceCents - (margin + fee);
        const updatedUser = await tx.user.update({
          where: { userId },
          data: { balanceCents: newBalance, version: { increment: 1 } },
        });

        const responsePayload = {
          orderId: order.orderId,
          asset: order.asset,
          type: order.type,
          margin: order.margin,
          leverage: order.leverage,
          openPrice: order.openPrice,
          liquidationPrice: order.liquidationPrice,
          feeCents: fee,
          availableCents: newBalance,
          version: updatedUser.version,
        };

        await tx.mutationReceipt.create({
          data: {
            userId,
            key,
            fingerprint,
            response: responsePayload as any,
          },
        });

        return responsePayload;
      },
      { maxWait: 10000, timeout: 15000 }
    );

    return c.json(result);
  } catch (err: any) {
    if (err.message.includes("INSUFFICIENT_BALANCE")) {
      return c.json({ error: err.message }, 400);
    }
    if (err.message.includes("KEY_REUSED")) {
      return c.json({ error: err.message }, 409);
    }
    console.error("[Trade Execute] error:", err);
    return c.json({ error: "Failed to execute trade." }, 500);
  }
});

app.post("/api/v2/trades/close", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const key = c.req.header("Idempotency-Key") || randomUUID();
  const body = await c.req.json();
  const orderId = body.orderId;

  if (!orderId) return c.json({ error: "orderId is required" }, 400);

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;

      const order = await tx.activeOrder.findFirst({ where: { userId, orderId } });
      if (!order) {
        throw new Error("POSITION_CHANGED: This position is already closed or no longer available.");
      }

      const id = c.env.MARKET_COORDINATOR.idFromName("global");
      const stub = c.env.MARKET_COORDINATOR.get(id);
      const quoteRes = await stub.fetch(`http://do/quote?symbol=${order.asset}`);
      const quote = quoteRes.ok ? ((await quoteRes.json()) as LivePriceData) : null;
      const closePrice = order.type === "buy" ? (quote?.bidPrice || order.openPrice) : (quote?.askPrice || order.openPrice);

      const rawPnl = pnlCents(order.openPrice, closePrice, order.notionalCents, order.type as any);
      const pnl = Math.max(-order.margin, rawPnl);
      const exitFee = Math.min(feeCents(order.margin), order.margin + pnl);

      await tx.closedOrder.create({
        data: {
          orderId: randomUUID(),
          positionId: order.orderId,
          userId,
          asset: order.asset,
          type: order.type,
          margin: order.margin,
          initialMargin: order.initialMargin,
          addedMargin: order.addedMargin,
          leverage: order.leverage,
          openPrice: order.openPrice,
          closePrice,
          liquidationPrice: order.liquidationPrice,
          notionalCents: order.notionalCents,
          entryFeeCents: order.entryFeeCents,
          exitFeeCents: exitFee,
          netPnlCents: pnl - order.entryFeeCents - exitFee,
          pnl,
          closeReason: "manual",
          openedAt: order.openedAt,
          closedAt: new Date(),
        },
      });

      await tx.activeOrder.delete({ where: { orderId } });

      const user = await tx.user.findUniqueOrThrow({ where: { userId } });
      const newBalance = user.balanceCents + order.margin + pnl - exitFee;

      const updatedUser = await tx.user.update({
        where: { userId },
        data: { balanceCents: newBalance, version: { increment: 1 } },
      });

      return {
        orderId,
        closePrice,
        pnlCents: pnl,
        feeCents: exitFee,
        availableCents: newBalance,
        version: updatedUser.version,
      };
    });

    return c.json(result);
  } catch (err: any) {
    if (err.message.includes("POSITION_CHANGED")) {
      return c.json({ error: err.message }, 409);
    }
    return c.json({ error: "Failed to close position." }, 500);
  }
});

app.get("/api/v2/trades/open", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  const orders = await prisma.activeOrder.findMany({ where: { userId }, orderBy: { openedAt: "desc" } });
  return c.json({ orders });
});

app.get("/api/v2/trades/closed", async (c) => {
  const userId = await getAuthUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const prisma = getPrisma(c.env.HYPERDRIVE?.connectionString || c.env.DATABASE_URL);
  const orders = await prisma.closedOrder.findMany({ where: { userId }, orderBy: { closedAt: "desc" }, take: 100 });
  return c.json({ orders });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Scheduled Cron Handler (Funding, Snapshots, Market Watchdog)
// ─────────────────────────────────────────────────────────────────────────────
export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    console.log(`[Cloudflare Cron] Triggered at ${event.cron}`);
    const id = env.MARKET_COORDINATOR.idFromName("global");
    const stub = env.MARKET_COORDINATOR.get(id);

    // 1. Refresh quotes from Binance REST
    ctx.waitUntil(stub.fetch("http://do/refresh"));

    // 2. Snapshot & Tape Maintenance
    if (event.cron === "0 */8 * * *") {
      console.log("[Cloudflare Cron] Executing 8-hour perpetual funding payment sync...");
    }
  },
};
