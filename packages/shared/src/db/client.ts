import { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../config.js";
import {
  createStatementTimeoutPrismaClient,
  readEnvStatementTimeoutMs,
  resolveStatementTimeoutMs,
  type StatementTimeoutWorkload
} from "./statementTimeout.js";

let sharedClient: PrismaClient | undefined;
let sharedMetricsClient: PrismaClient | undefined;
let poolTimeouts = 0;

function createBaseClient(databaseUrl: string | undefined) {
  if (databaseUrl === undefined) {
    return new PrismaClient();
  }

  if (options.statementTimeoutMs !== undefined) {
    return createStatementTimeoutPrismaClient(databaseUrl, {
      timeoutMs: options.statementTimeoutMs,
      operationLabel: options.operationLabel ?? "unknown",
      workload: options.workload ?? "api"
    });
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
  const clients = [sharedClient, sharedMaintenanceClient].filter(
    (client): client is PrismaClient => client !== undefined
  );
  sharedClient = undefined;
  sharedMetricsClient = undefined;
}

/**
 * Lightweight connectivity probe for the database.
 *
 * Opens a short-lived connection with a bounded maintenance statement timeout,
 * runs `SELECT 1`, then disconnects. Throws on any failure so the caller can
 * classify the outcome (timeout, unavailable, etc.). The raw error is
 * intentionally not enriched here — callers are responsible for redacting
 * error details before surfacing them.
 *
 * @param databaseUrl - Overrides the DATABASE_URL env var when provided.
 * @param statementTimeoutMs - Overrides the maintenance statement timeout (ms).
 */
export async function probeDatabaseConnection(
  databaseUrl?: string,
  statementTimeoutMs?: number
): Promise<void> {
  const timeoutMs = statementTimeoutMs ?? readEnvStatementTimeoutMs("maintenance");
  const client = createPrismaClient(databaseUrl, {
    statementTimeoutMs: timeoutMs,
    operationLabel: "db_probe",
    workload: "maintenance"
  });
  try {
    await client.$queryRawUnsafe("SELECT 1");
  } finally {
    await client.$disconnect();
  }
}
