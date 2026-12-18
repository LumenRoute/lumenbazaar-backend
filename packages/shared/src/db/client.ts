import { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../config.js";
import {
  createStatementTimeoutPrismaClient,
  readEnvStatementTimeoutMs,
  resolveStatementTimeoutMs,
  type StatementTimeoutWorkload
} from "./statementTimeout.js";

let sharedClient: PrismaClient | undefined;
let sharedMaintenanceClient: PrismaClient | undefined;

export type CreatePrismaClientOptions = {
  /** Statement timeout in milliseconds. Must be a positive integer when provided. */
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

/**
 * Return the shared worker Prisma client, configured with the workload-specific
 * worker statement timeout (`DATABASE_STATEMENT_TIMEOUT_WORKER_MS`, falling back
 * to `DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS`, then `10000` ms).
 */
export function getPrismaClient(config?: AppConfig) {
  if (sharedClient === undefined) {
    const workload: StatementTimeoutWorkload = "worker";
    const statementTimeoutMs =
      config !== undefined
        ? resolveStatementTimeoutMs(config.database.statementTimeoutMs, workload)
        : readEnvStatementTimeoutMs(workload);
    sharedClient = createPrismaClient(process.env.DATABASE_URL, {
      statementTimeoutMs,
      operationLabel: workload,
      workload
    });
  }
  return sharedClient;
}

/**
 * Return the shared maintenance Prisma client for worker cleanup/retention jobs,
 * configured with the workload-specific maintenance statement timeout
 * (`DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS`, falling back to
 * `DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS`, then `10000` ms).
 */
export function getMaintenancePrismaClient(config?: AppConfig) {
  if (sharedMaintenanceClient === undefined) {
    const workload: StatementTimeoutWorkload = "maintenance";
    const statementTimeoutMs =
      config !== undefined
        ? resolveStatementTimeoutMs(config.database.statementTimeoutMs, workload)
        : readEnvStatementTimeoutMs(workload);
    sharedMaintenanceClient = createPrismaClient(process.env.DATABASE_URL, {
      statementTimeoutMs,
      operationLabel: workload,
      workload
    });
  }
  return sharedMaintenanceClient;
}

export async function disconnectPrismaClient() {
  const clients = [sharedClient, sharedMaintenanceClient].filter(
    (client): client is PrismaClient => client !== undefined
  );
  sharedClient = undefined;
  sharedMaintenanceClient = undefined;
  await Promise.all(clients.map((client) => client.$disconnect()));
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
