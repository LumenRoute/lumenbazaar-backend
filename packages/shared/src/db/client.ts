import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../config.js";
import {
  createStatementTimeoutPrismaClient,
  type StatementTimeoutWorkload
} from "./statementTimeout.js";

let sharedClient: PrismaClient | undefined;

export type CreatePrismaClientOptions = {
  /** Statement timeout in milliseconds. When omitted, no timeout is applied. */
  statementTimeoutMs?: number;
  /** Bounded operation label for slow-query and timeout metrics. */
  operationLabel?: string;
  /** Workload type for metrics classification. Defaults to "api". */
  workload?: StatementTimeoutWorkload;
};

export function createPrismaClient(
  databaseUrl = process.env.DATABASE_URL,
  options: CreatePrismaClientOptions = {}
) {
  if (databaseUrl === undefined) {
    return new PrismaClient();
  }

  const baseClient = new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl
      }
    }
  });

  if (options.statementTimeoutMs !== undefined && options.statementTimeoutMs > 0) {
    return createStatementTimeoutPrismaClient(databaseUrl, {
      timeoutMs: options.statementTimeoutMs,
      operationLabel: options.operationLabel ?? "unknown",
      workload: options.workload ?? "api"
    });
  }

  return baseClient;
}

export function getPrismaClient(config?: AppConfig) {
  sharedClient ??= createPrismaClient(
    process.env.DATABASE_URL,
    config !== undefined
      ? {
          statementTimeoutMs: config.database.statementTimeoutMs.default,
          operationLabel: "worker",
          workload: "worker"
        }
      : undefined
  );
  return sharedClient;
}

export async function disconnectPrismaClient() {
  await sharedClient?.$disconnect();
  sharedClient = undefined;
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
