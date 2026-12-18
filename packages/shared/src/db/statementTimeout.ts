import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../config.js";
import { LumenError } from "../errors.js";

/**
 * Stable reason codes for database statement timeout failures.
 * These codes are used in error details and metrics labels so callers can
 * classify timeout outcomes reliably without inspecting raw SQL or error
 * messages.
 */
export const statementTimeoutReasons = {
  statement_timeout: "database_statement_timeout",
  query_canceled: "database_query_canceled",
  lock_timeout: "database_lock_timeout",
} as const;

export type StatementTimeoutReason =
  (typeof statementTimeoutReasons)[keyof typeof statementTimeoutReasons];

export type StatementTimeoutWorkload = "api" | "worker" | "maintenance";

export interface StatementTimeoutConfig {
  /** Default statement timeout in milliseconds. */
  default: number;
  /** API-specific override in milliseconds. */
  api?: number;
  /** Worker-specific override in milliseconds. */
  worker?: number;
  /** Maintenance-specific override in milliseconds. */
  maintenance?: number;
}

/** Resolve the statement timeout for a given workload. */
export function resolveStatementTimeoutMs(
  config: StatementTimeoutConfig,
  workload: StatementTimeoutWorkload
): number {
  switch (workload) {
    case "api":
      return config.api ?? config.default;
    case "worker":
      return config.worker ?? config.default;
    case "maintenance":
      return config.maintenance ?? config.default;
  }
}

/**
 * Bounded label pattern for slow-query and timeout metrics. Labels that do
 * not match are replaced with "unknown" to keep metric cardinality bounded
 * and prevent caller data or raw SQL from leaking into labels.
 */
const operationLabelPattern = /^[a-z][a-z0-9_.-]{0,63}$/;

function boundedOperationLabel(operation: string): string {
  return operationLabelPattern.test(operation) ? operation : "unknown";
}

/**
 * Error thrown when a database statement exceeds its configured timeout.
 * The error uses stable reason codes and a bounded operation label so the
 * outcome can be classified and metric-tagged without leaking raw SQL.
 */
export class DatabaseStatementTimeoutError extends LumenError {
  readonly reason: StatementTimeoutReason;
  readonly operation: string;
  readonly workload: StatementTimeoutWorkload;

  constructor(options: {
    operation: string;
    workload: StatementTimeoutWorkload;
    reason: StatementTimeoutReason;
    cause: unknown;
  }) {
    super(
      "INTERNAL_ERROR",
      `Database statement timed out: ${options.operation}`,
      {
        details: {
          reason: options.reason,
          operation: options.operation,
          workload: options.workload
        }
      }
    );
    this.name = "DatabaseStatementTimeoutError";
    this.reason = options.reason;
    this.operation = options.operation;
    this.workload = options.workload;
    this.cause = options.cause;
  }
}

/**
 * Classify a database error as a statement timeout, returning the stable
 * reason code, or undefined if the error is not a timeout. Walks the cause
 * chain (bounded, cycle-safe) because Prisma and drivers may wrap the
 * underlying PostgreSQL error.
 */
export function classifyStatementTimeoutError(error: unknown): StatementTimeoutReason | undefined {
  if (error instanceof DatabaseStatementTimeoutError) {
    return error.reason;
  }

  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    if (seen.has(current)) {
      return undefined;
    }
    seen.add(current);

    const code = (current as { code?: unknown }).code;
    const sqlState = (current as { sqlstate?: unknown }).sqlstate;
    const message =
      typeof (current as { message?: unknown }).message === "string"
        ? ((current as { message: string }).message as string).toLowerCase()
        : "";

    if (
      code === "57014" ||
      sqlState === "57014" ||
      message.includes("statement timeout") ||
      message.includes("canceling statement due to statement timeout")
    ) {
      return statementTimeoutReasons.statement_timeout;
    }
    if (
      code === "57015" ||
      sqlState === "57015" ||
      message.includes("query canceled") ||
      message.includes("canceling statement due to user request")
    ) {
      return statementTimeoutReasons.query_canceled;
    }
    if (
      code === "55P03" ||
      sqlState === "55P03" ||
      message.includes("lock timeout") ||
      message.includes("canceling statement due to lock timeout")
    ) {
      return statementTimeoutReasons.lock_timeout;
    }

    current = (current as { cause?: unknown }).cause;
  }

  return undefined;
}

/**
 * Slow-query and timeout metrics. Labels are bounded operation names — raw
 * SQL, customer data, and caller data never appear in labels.
 */
type SlowQueryMetric = {
  operation: string;
  workload: StatementTimeoutWorkload;
  durationMs: number;
};

type StatementTimeoutMetric = {
  operation: string;
  workload: StatementTimeoutWorkload;
  reason: StatementTimeoutReason;
};

const slowQueryMetrics = new Map<string, SlowQueryMetric & { count: number }>();
const statementTimeoutMetrics = new Map<
  string,
  StatementTimeoutMetric & { count: number }
>();

function slowQueryKey(operation: string, workload: StatementTimeoutWorkload): string {
  return `${operation}|${workload}`;
}

function statementTimeoutKey(
  operation: string,
  workload: StatementTimeoutWorkload,
  reason: StatementTimeoutReason
): string {
  return `${operation}|${workload}|${reason}`;
}

/** Record a slow query (duration above 80% of the statement timeout). */
export function recordSlowQuery(
  operation: string,
  durationMs: number,
  workload: StatementTimeoutWorkload
): void {
  const label = boundedOperationLabel(operation);
  const key = slowQueryKey(label, workload);
  const existing = slowQueryMetrics.get(key);
  if (existing === undefined) {
    slowQueryMetrics.set(key, { operation: label, workload, durationMs, count: 1 });
  } else {
    existing.count += 1;
    existing.durationMs = Math.max(existing.durationMs, durationMs);
  }
}

/** Record a statement timeout event. */
export function recordStatementTimeout(
  operation: string,
  workload: StatementTimeoutWorkload,
  reason: StatementTimeoutReason
): void {
  const label = boundedOperationLabel(operation);
  const key = statementTimeoutKey(label, workload, reason);
  const existing = statementTimeoutMetrics.get(key);
  if (existing === undefined) {
    statementTimeoutMetrics.set(key, { operation: label, workload, reason, count: 1 });
  } else {
    existing.count += 1;
  }
}

/** Snapshot of slow-query metrics for export. */
export function getSlowQueryMetrics(): ReadonlyArray<SlowQueryMetric & { count: number }> {
  return [...slowQueryMetrics.values()].map((m) => ({ ...m })).sort((a, b) =>
    `${a.operation}|${a.workload}`.localeCompare(`${b.operation}|${b.workload}`)
  );
}

/** Snapshot of statement timeout metrics for export. */
export function getStatementTimeoutMetrics(): ReadonlyArray<
  StatementTimeoutMetric & { count: number }
> {
  return [...statementTimeoutMetrics.values()].map((m) => ({ ...m })).sort((a, b) =>
    `${a.operation}|${a.workload}|${a.reason}`.localeCompare(
      `${b.operation}|${b.workload}|${b.reason}`
    )
  );
}

/** Reset metrics counters. Intended for tests. */
export function resetStatementTimeoutMetrics(): void {
  slowQueryMetrics.clear();
  statementTimeoutMetrics.clear();
}

/**
 * Create a Prisma client that enforces a statement timeout on every model
 * query. Uses Prisma client extensions to intercept model operations and
 * issue `SET statement_timeout` before each query. Because Prisma uses a
 * connection pool, the timeout is set on every operation rather than once
 * per connection, ensuring the bound applies regardless of which pooled
 * connection is used.
 *
 * Raw queries (`$queryRaw`, `$executeRaw`, `$queryRawUnsafe`,
 * `$executeRawUnsafe`) are NOT automatically wrapped — call sites that use
 * raw SQL should use `runWithStatementTimeout` instead.
 *
 * @param databaseUrl - Postgres connection string.
 * @param options - Timeout config, bounded operation label, and workload.
 * @returns A PrismaClient with statement timeout enforcement on model queries.
 */
export function createStatementTimeoutPrismaClient(
  databaseUrl: string,
  options: {
    timeoutMs: number;
    operationLabel: string;
    workload: StatementTimeoutWorkload;
  }
): PrismaClient {
  const baseClient = new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl
      }
    }
  });

  const boundedLabel = boundedOperationLabel(options.operationLabel);

  const client = baseClient.$extends({
    query: {
      $allModels: {
        $allOperations: async (args, { query }) => {
          await baseClient.$executeRawUnsafe(
            `SET statement_timeout = ${options.timeoutMs}`
          );
          const start = Date.now();
          try {
            const result = await query(args);
            const durationMs = Date.now() - start;
            if (durationMs > options.timeoutMs * 0.8) {
              recordSlowQuery(boundedLabel, durationMs, options.workload);
            }
            return result;
          } catch (error) {
            const reason = classifyStatementTimeoutError(error);
            if (reason !== undefined) {
              recordStatementTimeout(boundedLabel, options.workload, reason);
              throw new DatabaseStatementTimeoutError({
                operation: boundedLabel,
                workload: options.workload,
                reason,
                cause: error
              });
            }
            throw error;
          }
        }
      }
    }
  });

  return client as unknown as PrismaClient;
}

/**
 * Run a standalone (non-transaction) database operation with a statement
 * timeout. Sets `SET statement_timeout` before the operation, records
 * slow-query metrics for operations exceeding 80% of the timeout, and
 * classifies timeout errors with stable reason codes.
 *
 * @param client - PrismaClient to use for the timeout-setting query and the operation.
 * @param timeoutMs - Statement timeout in milliseconds.
 * @param operationLabel - Bounded label for metrics (e.g. "payment.record_confirmed").
 * @param workload - Workload type: "api", "worker", or "maintenance".
 * @param operation - The database operation to run.
 * @returns The result of the operation.
 */
export async function runWithStatementTimeout<T>(
  client: PrismaClient,
  timeoutMs: number,
  operationLabel: string,
  workload: StatementTimeoutWorkload,
  operation: () => Promise<T>
): Promise<T> {
  const boundedLabel = boundedOperationLabel(operationLabel);
  await client.$executeRawUnsafe(`SET statement_timeout = ${timeoutMs}`);
  const start = Date.now();
  try {
    const result = await operation();
    const durationMs = Date.now() - start;
    if (durationMs > timeoutMs * 0.8) {
      recordSlowQuery(boundedLabel, durationMs, workload);
    }
    return result;
  } catch (error) {
    const reason = classifyStatementTimeoutError(error);
    if (reason !== undefined) {
      recordStatementTimeout(boundedLabel, workload, reason);
      throw new DatabaseStatementTimeoutError({
        operation: boundedLabel,
        workload,
        reason,
        cause: error
      });
    }
    throw error;
  }
}

/**
 * Run a Prisma transaction with a statement timeout. Uses `SET LOCAL
 * statement_timeout` so the timeout is scoped to the transaction and is
 * automatically rolled back when the transaction commits or rolls back,
 * releasing the connection cleanly.
 *
 * @param client - PrismaClient to use.
 * @param timeoutMs - Statement timeout in milliseconds.
 * @param operationLabel - Bounded label for metrics.
 * @param workload - Workload type.
 * @param operation - The transaction body.
 * @returns The result of the transaction.
 */
export async function runTransactionWithStatementTimeout<T>(
  client: PrismaClient,
  timeoutMs: number,
  operationLabel: string,
  workload: StatementTimeoutWorkload,
  operation: (tx: Parameters<PrismaClient["$transaction"]>[0]) => Promise<T>
): Promise<T> {
  const boundedLabel = boundedOperationLabel(operationLabel);
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const start = Date.now();
    try {
      const result = await operation(tx);
      const durationMs = Date.now() - start;
      if (durationMs > timeoutMs * 0.8) {
        recordSlowQuery(boundedLabel, durationMs, workload);
      }
      return result;
    } catch (error) {
      const reason = classifyStatementTimeoutError(error);
      if (reason !== undefined) {
        recordStatementTimeout(boundedLabel, workload, reason);
        throw new DatabaseStatementTimeoutError({
          operation: boundedLabel,
          workload,
          reason,
          cause: error
        });
      }
      throw error;
    }
  });
}

/**
 * Create a Prisma client configured with statement timeouts for a specific
 * workload type, based on the AppConfig database settings.
 *
 * @param databaseUrl - Postgres connection string.
 * @param config - Resolved AppConfig.
 * @param workload - Workload type: "api", "worker", or "maintenance".
 * @returns A PrismaClient with statement timeout enforcement.
 */
export function createPrismaClientForWorkload(
  databaseUrl: string,
  config: AppConfig,
  workload: StatementTimeoutWorkload
): PrismaClient {
  const { default: defaultTimeoutMs, api, worker, maintenance } =
    config.database.statementTimeoutMs;

  let timeoutMs: number | undefined;
  switch (workload) {
    case "api":
      timeoutMs = api ?? defaultTimeoutMs;
      break;
    case "worker":
      timeoutMs = worker ?? defaultTimeoutMs;
      break;
    case "maintenance":
      timeoutMs = maintenance ?? defaultTimeoutMs;
      break;
  }

  return createPrismaClient(databaseUrl, {
    statementTimeoutMs: timeoutMs,
    operationLabel: workload,
    workload
  });
}
