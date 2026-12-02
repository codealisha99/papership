export interface Env {
  // Database & Hyperdrive
  DATABASE_URL: string;
  DIRECT_URL?: string;
  HYPERDRIVE?: {
    connectionString: string;
  };

  // Secrets
  JWT_SECRET: string;
  API_PROXY_SECRET?: string;

  // OAuth Credentials
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;

  // Durable Objects
  MARKET_COORDINATOR: DurableObjectNamespace;

  // Variables
  ENVIRONMENT: string;
  APP_URL: string;
  CORS_ORIGINS: string;
  TRADE_RETENTION_DAYS?: string;
  INITIAL_BALANCE_USD?: string;
}
