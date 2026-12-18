import { PrismaClient, type Prisma } from "@prisma/client";

import type { AppConfig } from "../config.js";
import { LumenError } from "../errors.js";

/** Default statement timeout (ms) when no env var or override is provided. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;

/** Default statement timeout (ms) for Prisma CLI / migration maintenance tasks. */
export const DEFAULT_MAINTENANCE_CLI_STATEMENT_TIMEOUT_MS = 30_000;

/** PostgreSQL accepts signed 32-bit integer milliseconds for `statement_timeout`. */
export const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

/**
 * Fraction of the statement timeout above which a completed query is tagged
 * as a slow query in metrics.
 */
export const SLOW_QUERY_THRESHOLD_RATIO = 0.8;

/**
 * Stable reason codes for database statement timeout failures.
 * These codes are used in error details and metrics labels so callers can
 * classify timeout outcomes reliably without inspecting raw SQL or error
 * messages.
 */
export const statementTimeoutReasons = {
  statement_timeout: "database_statement_timeout",
  query_canceled: "database_query_canceled",
  lock_timeout: "database_lock_timeout"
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

export interface TransactionTimeoutBoundaryOptions {
  /** Maximum time (ms) Prisma waits to acquire a connection/start the transaction. */
  maxWait?: number;
  /** Maximum lifetime (ms) Prisma allows for the interactive transaction. */
  timeout?: number;
}

/**
 * Validate that a statement timeout is a finite positive integer within
 * PostgreSQL's supported range (1..2,147,483,647 ms). Fails closed with a
 * `RangeError` for zero, negative, fractional, non-finite, or oversized values.
 */
export function assertValidStatementTimeoutMs(timeoutMs: number): number {
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_STATEMENT_TIMEOUT_MS
  ) {
    throw new RangeError(
      `Statement timeout must be an integer between 1 and ${MAX_STATEMENT_TIMEOUT_MS} ms; received ${String(timeoutMs)}.`
    );
  }
  return timeoutMs;
}

/** Resolve and validate the statement timeout for a given workload. */
export function resolveStatementTimeoutMs(
  config: StatementTimeoutConfig,
  workload: StatementTimeoutWorkload
): number {
  let resolved: number;
  switch (workload) {
    case "api":
      resolved = config.api ?? config.default;
      break;
    case "worker":
      resolved = config.worker ?? config.default;
      break;
    case "maintenance":
      resolved = config.maintenance ?? config.default;
      break;
  }
  return assertValidStatementTimeoutMs(resolved);
}

/**
 * Read a workload-specific statement timeout from environment variables,
 * falling back to `DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS` and then
 * `fallbackMs`. Fails closed with a `RangeError` if a configured value is
 * invalid.
 */
export function readEnvStatementTimeoutMs(
  workload: StatementTimeoutWorkload,
  env: NodeJS.ProcessEnv = process.env,
  fallbackMs: number = DEFAULT_STATEMENT_TIMEOUT_MS
): number {
  const workloadKey =
    workload === "api"
      ? "DATABASE_STATEMENT_TIMEOUT_API_MS"
      : workload === "worker"
        ? "DATABASE_STATEMENT_TIMEOUT_WORKER_MS"
        : "DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS";
  const raw = env[workloadKey] ?? env.DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS;
  if (raw === undefined || raw.trim() === "") {
    return assertValidStatementTimeoutMs(fallbackMs);
  }
  const parsed = Number(raw);
  return assertValidStatementTimeoutMs(parsed);
}

/**
 * Attach (or replace) PostgreSQL's startup `statement_timeout` option on a
 * connection URL so every pooled physical connection enforces the deadline
 * server-side from its very first statement.
 *
 * Existing query parameters (e.g. `sslmode`, `schema`, `connection_limit`),
 * unrelated `options` flags (e.g. `search_path`), and URL fragments are
 * preserved. Any pre-existing `statement_timeout` directive inside `options`
 * is replaced so a stale parameter cannot weaken the workload deadline.
 */
export function withStatementTimeoutOption(databaseUrl: string, timeoutMs: number): string {
  const validTimeoutMs = assertValidStatementTimeoutMs(timeoutMs);
  const parsed = new URL(databaseUrl);
  const existingOptions = parsed.searchParams.get("options") ?? "";
  const preservedTokens = stripStatementTimeoutOptions(existingOptions);
  preservedTokens.push("-c", `statement_timeout=${validTimeoutMs}`);
  parsed.searchParams.set("options", preservedTokens.join(" "));
  return parsed.toString();
}

function stripStatementTimeoutOptions(optionsValue: string): string[] {
  const trimmed = optionsValue.trim();
  if (trimmed === "") {
    return [];
  }
  const tokens = trimmed.split(/\s+/);
  const preserved: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    const next = tokens[i + 1];
    if (token === "-c" && typeof next === "string" && /^statement_timeout=/i.test(next)) {
      i += 1;
      continue;
    }
    if (/^-c\s*statement_timeout=/i.test(token)) {
      continue;
    }
    if (token === "--statement_timeout" && typeof next === "string") {
      i += 1;
      continue;
    }
    if (/^--statement_timeout=/i.test(token)) {
      continue;
    }
    preserved.push(token);
  }
  return preserved;
}

/**
 * Bounded label pattern for slow-query and timeout metrics. Labels that do
 * not match are replaced with "unknown" to keep metric cardinality bounded
 * and prevent caller data or raw SQL from leaking into labels.
 */
const operationLabelPattern = /^[a-z][a-z0-9_.-]{0,63}$/;

export function boundedOperationLabel(operation: string): string {
  return operationLabelPattern.test(operation) ? operation : "unknown";
}

function toSnakeCaseSegment(value: string): string {
  return value
    .replace(/^\$+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * Map a Prisma query extension invocation to a bounded, low-cardinality
 * operation label. Raw SQL text and argument values are never inspected or
 * included in the returned label.
 */
export function buildBoundedDbOperationLabel(
  baseLabel: string,
  model?: string,
  operation?: string
): string {
  const safeBase = boundedOperationLabel(baseLabel);
  if (typeof operation !== "string" || operation.length === 0) {
    return safeBase;
  }

  let rawCandidate: string;
  if (typeof model === "string" && model.length > 0) {
    rawCandidate = `${toSnakeCaseSegment(model)}.${toSnakeCaseSegment(operation)}`;
  } else if (
    operation === "$queryRaw" ||
    operation === "$queryRawUnsafe" ||
    operation === "queryRaw"
  ) {
    rawCandidate = `${safeBase}.raw_query`;
  } else if (
    operation === "$executeRaw" ||
    operation === "$executeRawUnsafe" ||
    operation === "executeRaw"
  ) {
    rawCandidate = `${safeBase}.raw_execute`;
  } else {
    rawCandidate = `${safeBase}.${toSnakeCaseSegment(operation)}`;
  }

  return operationLabelPattern.test(rawCandidate) ? rawCandidate : safeBase;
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
    const safeOperation = boundedOperationLabel(options.operation);
    super("INTERNAL_ERROR", `Database statement timed out: ${safeOperation}`, {
      details: {
        reason: options.reason,
        operation: safeOperation,
        workload: options.workload
      }
    });
    this.name = "DatabaseStatementTimeoutError";
    this.reason = options.reason;
    this.operation = safeOperation;
    this.workload = options.workload;
    this.cause = options.cause;
  }
}

/**
 * Classify a database error as a statement timeout, returning the stable
 * reason code, or undefined if the error is not a timeout. Walks the cause
 * chain (bounded, cycle-safe) and inspects Prisma's `meta` fields because
 * Prisma and drivers often wrap PostgreSQL errors (e.g. `P2010` wrapping
 * SQLSTATE `57014` or `55P03`).
 *
 * Non-timeout `LumenError` domain errors are never classified as database
 * timeouts.
 */
export function classifyStatementTimeoutError(error: unknown): StatementTimeoutReason | undefined {
  if (error instanceof DatabaseStatementTimeoutError) {
    return error.reason;
  }
  if (error instanceof LumenError) {
    return undefined;
  }

  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    if (seen.has(current)) {
      return undefined;
    }
    seen.add(current);

    const reason = classifySingleTimeoutError(current);
    if (reason !== undefined) {
      return reason;
    }

    current = (current as { cause?: unknown }).cause;
  }

  return undefined;
}

function classifySingleTimeoutError(error: object): StatementTimeoutReason | undefined {
  const codes = collectTimeoutErrorCodes(error);
  const message = collectTimeoutErrorMessage(error);

  // Check message specificity first: PostgreSQL reports user cancellations,
  // lock timeouts, and statement timeouts under overlapping SQLSTATE codes
  // (e.g. 57014 for both statement_timeout and pg_cancel_backend).
  if (
    codes.includes("55P03") ||
    message.includes("lock timeout") ||
    message.includes("canceling statement due to lock timeout")
  ) {
    return statementTimeoutReasons.lock_timeout;
  }
  if (
    codes.includes("57015") ||
    message.includes("query canceled") ||
    message.includes("canceling statement due to user request")
  ) {
    return statementTimeoutReasons.query_canceled;
  }
  if (
    codes.includes("57014") ||
    message.includes("statement timeout") ||
    message.includes("canceling statement due to statement timeout")
  ) {
    return statementTimeoutReasons.statement_timeout;
  }

  return undefined;
}

function collectTimeoutErrorCodes(error: object): string[] {
  const codes: string[] = [];
  for (const key of ["code", "sqlstate", "sqlState"] as const) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "string") {
      codes.push(value);
    }
  }
  const meta = (error as { meta?: unknown }).meta;
  if (meta !== null && typeof meta === "object") {
    for (const key of ["code", "sqlstate", "sqlState"] as const) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === "string") {
        codes.push(value);
      }
    }
  }
  return codes;
}

function collectTimeoutErrorMessage(error: object): string {
  const parts: string[] = [];
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") {
    parts.push(message.toLowerCase());
  }
  const meta = (error as { meta?: unknown }).meta;
  if (meta !== null && typeof meta === "object") {
    const metaMessage = (meta as { message?: unknown }).message;
    if (typeof metaMessage === "string") {
      parts.push(metaMessage.toLowerCase());
    }
  }
  return parts.join(" ");
}

/**
 * Slow-query and timeout metrics. Labels are bounded operation names — raw
 * SQL, customer data, and caller data never appear in labels.
 */
export type SlowQueryMetric = {
  operation: string;
  workload: StatementTimeoutWorkload;
  durationMs: number;
};

export type StatementTimeoutMetric = {
  operation: string;
  workload: StatementTimeoutWorkload;
  reason: StatementTimeoutReason;
};

const slowQueryMetrics = new Map<string, SlowQueryMetric & { count: number }>();
const statementTimeoutMetrics = new Map<string, StatementTimeoutMetric & { count: number }>();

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
  const safeDurationMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  const key = slowQueryKey(label, workload);
  const existing = slowQueryMetrics.get(key);
  if (existing === undefined) {
    slowQueryMetrics.set(key, {
      operation: label,
      workload,
      durationMs: safeDurationMs,
      count: 1
    });
  } else {
    existing.count += 1;
    existing.durationMs = Math.max(existing.durationMs, safeDurationMs);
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
  return [...slowQueryMetrics.values()]
    .map((m) => ({ ...m }))
    .sort((a, b) => `${a.operation}|${a.workload}`.localeCompare(`${b.operation}|${b.workload}`));
}

/** Snapshot of statement timeout metrics for export. */
export function getStatementTimeoutMetrics(): ReadonlyArray<
  StatementTimeoutMetric & { count: number }
> {
  return [...statementTimeoutMetrics.values()]
    .map((m) => ({ ...m }))
    .sort((a, b) =>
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

async function executeObservedOperation<T>(
  operationLabel: string,
  timeoutMs: number,
  workload: StatementTimeoutWorkload,
  operation: () => Promise<T>
): Promise<T> {
  const boundedLabel = boundedOperationLabel(operationLabel);
  const start = Date.now();
  try {
    const result = await operation();
    const durationMs = Date.now() - start;
    if (durationMs > timeoutMs * SLOW_QUERY_THRESHOLD_RATIO) {
      recordSlowQuery(boundedLabel, durationMs, workload);
    }
    return result;
  } catch (error) {
    // Already classified and recorded at an inner layer (e.g. Prisma extension).
    if (error instanceof DatabaseStatementTimeoutError) {
      throw error;
    }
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
 * Apply the statement timeout extension (timing, slow-query metrics, timeout
 * classification, and bounded operation labels) to an existing PrismaClient
 * whose datasource URL already enforces `statement_timeout` server-side.
 */
export function extendPrismaClientWithStatementTimeout(
  baseClient: PrismaClient,
  options: {
    timeoutMs: number;
    operationLabel: string;
    workload: StatementTimeoutWorkload;
  }
): PrismaClient {
  const validTimeoutMs = assertValidStatementTimeoutMs(options.timeoutMs);
  const boundedLabel = boundedOperationLabel(options.operationLabel);

  const client = baseClient.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        const opLabel = buildBoundedDbOperationLabel(boundedLabel, model, operation);
        return executeObservedOperation(opLabel, validTimeoutMs, options.workload, () =>
          query(args)
        );
      }
    }
  });

  return client as unknown as PrismaClient;
}

/**
 * Create a Prisma client that enforces a workload-specific statement timeout
 * on every query (model queries, raw queries, and transactions).
 *
 * Enforcement happens in two complementary ways:
 * 1. The datasource connection URL carries PostgreSQL's startup
 *    `options=-c statement_timeout=<ms>` so every pooled physical connection
 *    enforces the deadline server-side from its first statement with zero
 *    extra round-trips and no cross-connection pool races.
 * 2. A Prisma `$allOperations` query extension times each operation, tags
 *    slow queries and timeouts with bounded operation labels (never raw SQL
 *    or customer values), and wraps timeout errors in
 *    {@link DatabaseStatementTimeoutError} with stable reason codes.
 */
export function createStatementTimeoutPrismaClient(
  databaseUrl: string,
  options: {
    timeoutMs: number;
    operationLabel: string;
    workload: StatementTimeoutWorkload;
  }
): PrismaClient {
  const validTimeoutMs = assertValidStatementTimeoutMs(options.timeoutMs);
  const timeoutDatabaseUrl = withStatementTimeoutOption(databaseUrl, validTimeoutMs);
  const baseClient = new PrismaClient({
    datasources: {
      db: {
        url: timeoutDatabaseUrl
      }
    }
  });

  return extendPrismaClientWithStatementTimeout(baseClient, {
    timeoutMs: validTimeoutMs,
    operationLabel: options.operationLabel,
    workload: options.workload
  });
}

/**
 * Run a standalone (non-transaction) database operation with an explicit
 * statement timeout override.
 *
 * Issues `SET statement_timeout = <ms>` before the operation and best-effort
 * `RESET statement_timeout` in `finally` (restoring the connection's startup
 * option deadline rather than disabling timeouts). Because Prisma pools
 * connections, prefer {@link runTransactionWithStatementTimeout} (which scopes
 * `SET LOCAL statement_timeout` to a single transaction connection) or a
 * workload client from {@link createPrismaClientForWorkload} for guaranteed
 * per-query pool isolation.
 */
export async function runWithStatementTimeout<T>(
  client: PrismaClient,
  timeoutMs: number,
  operationLabel: string,
  workload: StatementTimeoutWorkload,
  operation: () => Promise<T>
): Promise<T> {
  const validTimeoutMs = assertValidStatementTimeoutMs(timeoutMs);
  const boundedLabel = boundedOperationLabel(operationLabel);
  await client.$executeRawUnsafe(`SET statement_timeout = ${validTimeoutMs}`);
  try {
    return await executeObservedOperation(boundedLabel, validTimeoutMs, workload, operation);
  } finally {
    try {
      await client.$executeRawUnsafe("RESET statement_timeout");
    } catch {
      // Best-effort reset: the connection may already be closed or aborted.
    }
  }
}

/**
 * Run an interactive Prisma transaction with a statement timeout. Uses
 * `SET LOCAL statement_timeout = <ms>` so the deadline is strictly scoped to
 * the transaction connection. When a statement exceeds the deadline or the
 * callback throws, Prisma rolls back the transaction, PostgreSQL automatically
 * reverts `SET LOCAL`, and the connection is released cleanly to the pool.
 */
export async function runTransactionWithStatementTimeout<T>(
  client: PrismaClient,
  timeoutMs: number,
  operationLabel: string,
  workload: StatementTimeoutWorkload,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  transactionOptions?: TransactionTimeoutBoundaryOptions
): Promise<T> {
  const validTimeoutMs = assertValidStatementTimeoutMs(timeoutMs);
  const boundedLabel = boundedOperationLabel(operationLabel);
  const effectiveTxOptions: TransactionTimeoutBoundaryOptions = {
    ...transactionOptions,
    // Keep Prisma's interactive transaction timeout from prematurely aborting
    // legitimate worker/maintenance transactions longer than its 5s default.
    timeout: transactionOptions?.timeout ?? Math.max(validTimeoutMs + 1_000, 5_000)
  };
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${validTimeoutMs}`);
    return executeObservedOperation(boundedLabel, validTimeoutMs, workload, () => operation(tx));
  }, effectiveTxOptions);
}

/**
 * Create a Prisma client configured with statement timeouts for a specific
 * workload type, based on the AppConfig database settings.
 */
export function createPrismaClientForWorkload(
  databaseUrl: string,
  config: AppConfig,
  workload: StatementTimeoutWorkload
): PrismaClient {
  const timeoutMs = resolveStatementTimeoutMs(config.database.statementTimeoutMs, workload);

  return createStatementTimeoutPrismaClient(databaseUrl, {
    timeoutMs,
    operationLabel: workload,
    workload
  });
}
