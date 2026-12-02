import { describe, it, expect } from "bun:test";
import workerApp from "../../apps/cloudflare-worker/src/index";
import type { Env } from "../../apps/cloudflare-worker/src/types/env";

const TEST_DB_URL =
  process.env.DATABASE_URL ||
  "postgresql://user:XYZ%40123@localhost:5432/actioncd_quality_test";
const TEST_JWT_SECRET =
  process.env.JWT_SECRET ||
  "super-secret-jwt-key-must-be-at-least-32-chars-long!";

// Mock Durable Object for local testing
class MockMarketCoordinatorDO {
  private quotes: Map<string, any> = new Map();

  async fetch(request: Request | string): Promise<Response> {
    const rawUrl = typeof request === "string" ? request : request.url;
    const url = new URL(rawUrl, "http://do");

    if (url.pathname === "/quotes") {
      if (this.quotes.size === 0) {
        const now = Date.now();
        this.quotes.set("BTC", {
          symbol: "BTC",
          askPrice: 5002500,
          bidPrice: 4997500,
          price: 5000000,
          decimals: 4,
          time: now,
        });
        this.quotes.set("ETH", {
          symbol: "ETH",
          askPrice: 300150,
          bidPrice: 299850,
          price: 300000,
          decimals: 4,
          time: now,
        });
      }
      return Response.json(Object.fromEntries(this.quotes.entries()));
    }

    if (url.pathname === "/quote") {
      const symbol = (url.searchParams.get("symbol") || "BTC").toUpperCase().replace("USDT", "");
      if (!this.quotes.has(symbol)) {
        const now = Date.now();
        this.quotes.set(symbol, {
          symbol,
          askPrice: 5002500,
          bidPrice: 4997500,
          price: 5000000,
          decimals: 4,
          time: now,
        });
      }
      return Response.json(this.quotes.get(symbol));
    }

    if (url.pathname === "/refresh") {
      const now = Date.now();
      this.quotes.set("BTC", {
        symbol: "BTC",
        askPrice: 5002500,
        bidPrice: 4997500,
        price: 5000000,
        decimals: 4,
        time: now,
      });
      return Response.json({ success: true, quotes: Object.fromEntries(this.quotes.entries()) });
    }

    return new Response("Not found", { status: 404 });
  }
}

const mockEnv: Env = {
  DATABASE_URL: TEST_DB_URL,
  JWT_SECRET: TEST_JWT_SECRET,
  ENVIRONMENT: "test",
  APP_URL: "https://papership.today",
  CORS_ORIGINS: "https://papership.today,https://www.papership.today,http://localhost:3000",
  MARKET_COORDINATOR: {
    idFromName: () => ({ toString: () => "mock-id" } as any),
    get: () => new MockMarketCoordinatorDO() as any,
  } as any,
};

describe("Cloudflare Worker Edge API & Financial Routing Tests", () => {
  it("Health endpoint /health returns live status and cloudflare-workers runtime", async () => {
    const req = new Request("http://localhost/health");
    const res = await workerApp.fetch(req, mockEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.status).toBe("live");
    expect(body.runtime).toBe("cloudflare-workers");
  });

  it("Ready endpoint /ready reports database and market quotes availability", async () => {
    const req = new Request("http://localhost/ready");
    const res = await workerApp.fetch(req, mockEnv);
    expect([200, 503]).toContain(res.status);
    const body = (await res.json()) as any;
    expect(body.runtime).toBe("cloudflare-workers");
    expect(body.marketQuotes).toBe(true);
  });

  it("Asset endpoint /api/v2/asset returns quotes dictionary", async () => {
    const req = new Request("http://localhost/api/v2/asset");
    const res = await workerApp.fetch(req, mockEnv);
    expect(res.status).toBe(200);
    const quotes = (await res.json()) as Record<string, any>;
    expect(quotes.BTC).toBeDefined();
    expect(quotes.BTC.askPrice).toBeGreaterThan(quotes.BTC.bidPrice);
  });

  it("Candlestick endpoint /api/v2/asset/BTC/candles returns 100 klines via REST fallback", async () => {
    const req = new Request("http://localhost/api/v2/asset/BTCUSDT/candles?interval=15m&limit=100");
    const res = await workerApp.fetch(req, mockEnv);
    expect(res.status).toBe(200);
    const klines = (await res.json()) as Array<any>;
    expect(Array.isArray(klines)).toBe(true);
    expect(klines.length).toBeGreaterThan(0);
    expect(klines[0].open).toBeGreaterThan(0);
    expect(klines[0].close).toBeGreaterThan(0);
  });

  it("Unauthenticated trade order /api/v2/trades/open is rejected with HTTP 401", async () => {
    const req = new Request("http://localhost/api/v2/trades/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset: "BTC", type: "buy", margin: 100, leverage: 5 }),
    });
    const res = await workerApp.fetch(req, mockEnv);
    expect(res.status).toBe(401);
  });

  it("User signup, signin, profile, and socket-ticket flow", async () => {
    const uniqueEmail = `cf-test-${Date.now()}@example.com`;
    const password = "Password1234!";

    // 1. Signup
    const signupReq = new Request("http://localhost/api/v2/user/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: uniqueEmail, password }),
    });
    const signupRes = await workerApp.fetch(signupReq, mockEnv);
    expect(signupRes.status).toBe(200);
    const signupData = (await signupRes.json()) as any;
    expect(signupData.token).toBeDefined();
    expect(signupData.user.email).toBe(uniqueEmail);

    const token = signupData.token;

    // 2. Profile
    const profileReq = new Request("http://localhost/api/v2/user/profile", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const profileRes = await workerApp.fetch(profileReq, mockEnv);
    expect(profileRes.status).toBe(200);
    const profileData = (await profileRes.json()) as any;
    expect(profileData.user.email).toBe(uniqueEmail);
    expect(profileData.user.balanceCents).toBe(500000);

    // 3. Socket Ticket
    const ticketReq = new Request("http://localhost/api/v2/user/socket-ticket", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const ticketRes = await workerApp.fetch(ticketReq, mockEnv);
    expect(ticketRes.status).toBe(200);
    const ticketData = (await ticketRes.json()) as any;
    expect(ticketData.ticket).toBeDefined();

    // 4. Execute Buy Trade
    const tradeReq = new Request("http://localhost/api/v2/trades/open", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": `idemp-${Date.now()}`,
      },
      body: JSON.stringify({ asset: "BTC", type: "buy", margin: 50, leverage: 5 }),
    });
    const tradeRes = await workerApp.fetch(tradeReq, mockEnv);
    expect(tradeRes.status).toBe(200);
    const tradeData = (await tradeRes.json()) as any;
    expect(tradeData.orderId).toBeDefined();
    expect(tradeData.feeCents).toBeGreaterThan(0);
    expect(tradeData.availableCents).toBeLessThan(500000);

    // 5. Query Open Orders
    const openOrdersReq = new Request("http://localhost/api/v2/trades/open", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const openOrdersRes = await workerApp.fetch(openOrdersReq, mockEnv);
    expect(openOrdersRes.status).toBe(200);
    const openOrdersData = (await openOrdersRes.json()) as any;
    expect(openOrdersData.orders.length).toBeGreaterThan(0);

    // 6. Close Position
    const closeReq = new Request("http://localhost/api/v2/trades/close", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ orderId: tradeData.orderId }),
    });
    const closeRes = await workerApp.fetch(closeReq, mockEnv);
    expect(closeRes.status).toBe(200);
    const closeData = (await closeRes.json()) as any;
    expect(closeData.orderId).toBe(tradeData.orderId);
    expect(closeData.closePrice).toBeGreaterThan(0);
  });
});
