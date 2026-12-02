import type { Env } from "../types/env";

declare const __DURABLE_OBJECT_BRAND: unique symbol;

// Graceful fallback when executed in local test runners outside workerd
class BaseDurableObject<T = any> {
  declare readonly [__DURABLE_OBJECT_BRAND]: never;
  constructor(public ctx: any, public env: T) {}
}

let CloudflareDO: typeof BaseDurableObject = BaseDurableObject;
try {
  // @ts-ignore
  const cf = require("cloudflare:workers");
  if (cf?.DurableObject) {
    CloudflareDO = cf.DurableObject;
  }
} catch {
  // Running in local Node/Bun test environment
}

export interface LivePriceData {
  symbol: string;
  askPrice: number;
  bidPrice: number;
  decimals: number;
  time: number;
  tradeId: number;
  price: number;
  quantity: string;
  source: string;
}

export class MarketCoordinatorDO extends CloudflareDO<Env> {
  private quotes: Map<string, LivePriceData> = new Map();
  private subscribers: Map<string, Set<WebSocket>> = new Map();

  constructor(ctx: any, env: Env) {
    super(ctx, env);
    if (this.ctx?.blockConcurrencyWhile) {
      this.ctx.blockConcurrencyWhile(async () => {
        const stored = await this.ctx.storage.get("quotes");
        if (stored) {
          for (const [k, v] of Object.entries(stored as Record<string, LivePriceData>)) {
            this.quotes.set(k, v);
          }
        }
      });
    }
  }

  // HTTP endpoint exposed to Workers
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket Upgrade Handler
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const origin = request.headers.get("Origin") || "";
      const allowedOrigins = new Set(
        (this.env.CORS_ORIGINS || "https://papership.today,https://www.papership.today,http://localhost:3000")
          .split(",")
          .map((s) => s.trim())
      );

      if (origin && !allowedOrigins.has(origin)) {
        return new Response("Forbidden origin", { status: 403 });
      }

      if (this.ctx?.acceptWebSocket) {
        this.ctx.acceptWebSocket(server);
      }

      const welcome = {
        type: "CONNECTED",
        message: "Connected to PaperShip Cloudflare Edge Realtime",
        timestamp: Date.now(),
      };
      server.send(JSON.stringify(welcome));

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. REST Endpoints for Worker IPC
    if (url.pathname === "/quotes") {
      if (request.method === "GET") {
        return Response.json(Object.fromEntries(this.quotes.entries()));
      }
      if (request.method === "POST") {
        const body = (await request.json()) as LivePriceData | LivePriceData[];
        const updates = Array.isArray(body) ? body : [body];
        for (const update of updates) {
          this.pushPriceUpdate(update);
        }
        return Response.json({ success: true, count: updates.length });
      }
    }

    if (url.pathname === "/quote") {
      const symbol = (url.searchParams.get("symbol") || "BTC").toUpperCase().replace("USDT", "");
      const quote = this.quotes.get(symbol);
      if (!quote) {
        return Response.json({ error: "Quote not found" }, { status: 404 });
      }
      return Response.json(quote);
    }

    if (url.pathname === "/refresh") {
      const success = await this.refreshFromBinanceRest();
      return Response.json({ success, quotes: Object.fromEntries(this.quotes.entries()) });
    }

    return new Response("Not found", { status: 404 });
  }

  // WebSocket Hibernation: Message received
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      if (typeof message !== "string") return;
      const data = JSON.parse(message);

      if (data.type === "PING" || data.action === "ping") {
        ws.send(JSON.stringify({ type: "PONG", timestamp: Date.now() }));
        return;
      }

      if (data.type === "SUBSCRIBE" || data.action === "subscribe") {
        const asset = (data.asset || data.symbol || "BTC").toUpperCase().replace("USDT", "");
        if (!this.subscribers.has(asset)) {
          this.subscribers.set(asset, new Set());
        }
        this.subscribers.get(asset)!.add(ws);

        const current = this.quotes.get(asset);
        if (current) {
          ws.send(JSON.stringify({ type: "PRICE_UPDATE", ...current }));
        }
        return;
      }

      if (data.type === "UNSUBSCRIBE" || data.action === "unsubscribe") {
        const asset = (data.asset || data.symbol || "BTC").toUpperCase().replace("USDT", "");
        this.subscribers.get(asset)?.delete(ws);
        return;
      }
    } catch (err) {
      console.error("[DO WebSocket] Invalid message:", err);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    for (const set of this.subscribers.values()) {
      set.delete(ws);
    }
    ws.close(code, reason);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("[DO WebSocket] Error:", error);
    for (const set of this.subscribers.values()) {
      set.delete(ws);
    }
  }

  // Push trade update and fan-out to subscribers
  pushPriceUpdate(priceData: LivePriceData): void {
    const symbol = priceData.symbol.toUpperCase().replace("USDT", "");
    this.quotes.set(symbol, priceData);

    const message = JSON.stringify({
      type: "PRICE_UPDATE",
      ...priceData,
    });

    const targetSet = this.subscribers.get(symbol);
    if (targetSet) {
      for (const ws of targetSet) {
        try {
          ws.send(message);
        } catch {
          targetSet.delete(ws);
        }
      }
    }
  }

  // On-demand REST fetch from Binance for self-healing
  async refreshFromBinanceRest(): Promise<boolean> {
    try {
      const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "DOGEUSDT", "XRPUSDT"];
      const res = await fetch("https://api.binance.com/api/v3/ticker/24hr", {
        headers: { "User-Agent": "PaperShip-Cloudflare/1.0" },
      });
      if (!res.ok) return false;
      const data = (await res.json()) as Array<{ symbol: string; lastPrice: string }>;
      const now = Date.now();

      for (const item of data) {
        if (symbols.includes(item.symbol)) {
          const midPrice = Math.round(parseFloat(item.lastPrice) * 10000);
          const spread = Math.floor(midPrice * 0.005);
          const rawSymbol = item.symbol.replace("USDT", "");

          const priceData: LivePriceData = {
            symbol: rawSymbol,
            askPrice: midPrice + spread,
            bidPrice: midPrice - spread,
            decimals: 4,
            time: now,
            tradeId: now,
            price: midPrice,
            quantity: "1.0",
            source: "Binance-REST-Edge",
          };
          this.pushPriceUpdate(priceData);
        }
      }
      return true;
    } catch (err) {
      console.error("[DO] Binance REST refresh failed:", err);
      return false;
    }
  }
}
