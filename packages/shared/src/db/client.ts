import { PrismaClient } from "@prisma/client";

let sharedClient: PrismaClient | undefined;
let sharedMetricsClient: PrismaClient | undefined;
let poolTimeouts = 0;

function createBaseClient(databaseUrl: string | undefined) {
  if (databaseUrl === undefined) {
    return new PrismaClient();
  }

  return new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl
      }
    }
  });
}

function trackPoolTimeouts(client: PrismaClient): PrismaClient {
  return client.$extends({
    query: {
      async $allOperations({ args, query }) {
        try {
          return await query(args);
        } catch (error) {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "P2024") {
            poolTimeouts += 1;
          }
          throw error;
        }
      }
    }
  }) as unknown as PrismaClient;
}

export function createPrismaClient(databaseUrl = process.env.DATABASE_URL) {
  return trackPoolTimeouts(createBaseClient(databaseUrl));
}

export function getPrismaClient() {
  if (sharedClient === undefined) {
    sharedMetricsClient = createBaseClient(process.env.DATABASE_URL);
    sharedClient = trackPoolTimeouts(sharedMetricsClient);
  }
  return sharedClient;
}

export async function getPrismaPoolMetrics() {
  return sharedMetricsClient?.$metrics.prometheus();
}

export function getDatabasePoolTimeoutCount() {
  return poolTimeouts;
}

export async function disconnectPrismaClient() {
  await sharedClient?.$disconnect();
  sharedClient = undefined;
  sharedMetricsClient = undefined;
}

/**
 * Lightweight connectivity probe for the database.
 *
 * Opens a short-lived connection, runs `SELECT 1`, then disconnects. Throws on
 * any failure so the caller can classify the outcome (timeout, unavailable,
 * etc.). The raw error is intentionally not enriched here — callers are
 * responsible for redacting error details before surfacing them.
 *
 * @param databaseUrl - Overrides the DATABASE_URL env var when provided.
 */
export async function probeDatabaseConnection(databaseUrl?: string): Promise<void> {
  const client = createPrismaClient(databaseUrl);
  try {
    await client.$queryRawUnsafe("SELECT 1");
  } finally {
    await client.$disconnect();
  }
}
