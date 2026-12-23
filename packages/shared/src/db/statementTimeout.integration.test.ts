import { afterEach, describe, expect, it } from "vitest";

import {
  DatabaseStatementTimeoutError,
  classifyStatementTimeoutError,
  createStatementTimeoutPrismaClient,
  getSlowQueryMetrics,
  getStatementTimeoutMetrics,
  recordSlowQuery,
  recordStatementTimeout,
  resetStatementTimeoutMetrics,
  resolveStatementTimeoutMs,
  runTransactionWithStatementTimeout,
  runWithStatementTimeout,
  statementTimeoutReasons
} from "./statementTimeout.js";

const databaseUrl = process.env.PAYMENT_PERSISTENCE_TEST_DATABASE_URL;
const describePostgres = databaseUrl === undefined ? describe.skip : describe;

describePostgres("statement timeout enforcement", () => {
  afterEach(() => {
    resetStatementTimeoutMetrics();
  });

  it("enforces API workload statement timeout directly on raw queries via connection options", async () => {
    const client = createStatementTimeoutPrismaClient(databaseUrl!, {
      timeoutMs: 100,
      operationLabel: "api",
      workload: "api"
    });

    try {
      await expect(client.$queryRawUnsafe("SELECT pg_sleep(10)")).rejects.toMatchObject({
        name: "DatabaseStatementTimeoutError",
        operation: "api.raw_query",
        workload: "api",
        reason: statementTimeoutReasons.statement_timeout
      });
    } finally {
      await client.$disconnect();
    }
  });

  it("enforces worker workload statement timeout and releases connection for subsequent queries", async () => {
    const client = createStatementTimeoutPrismaClient(databaseUrl!, {
      timeoutMs: 100,
      operationLabel: "worker",
      workload: "worker"
    });

    try {
      await expect(
        runWithStatementTimeout(client, 100, "worker.short_timeout", "worker", () =>
          client.$queryRawUnsafe("SELECT pg_sleep(10)")
        )
      ).rejects.toThrow(DatabaseStatementTimeoutError);

      // Connection must remain healthy and usable after timeout cancellation.
      const rows = await client.$queryRawUnsafe<Array<{ ok: number }>>("SELECT 1 AS ok");
      expect(rows[0]?.ok).toBe(1);
    } finally {
      await client.$disconnect();
    }
  });

  it("rolls back transactions on statement timeout and leaves no uncommitted state", async () => {
    const client = createStatementTimeoutPrismaClient(databaseUrl!, {
      timeoutMs: 5_000,
      operationLabel: "api",
      workload: "api"
    });

    try {
      await expect(
        runTransactionWithStatementTimeout(client, 100, "test.tx_timeout", "api", async (tx) => {
          await tx.$executeRawUnsafe(
            "CREATE TEMP TABLE timeout_rollback_check (id INT) ON COMMIT DROP"
          );
          await tx.$executeRawUnsafe("INSERT INTO timeout_rollback_check VALUES (1)");
          await tx.$queryRawUnsafe("SELECT pg_sleep(10)");
        })
      ).rejects.toThrow(DatabaseStatementTimeoutError);

      // Verify connection is released and usable with original timeout restored.
      const result =
        await client.$queryRawUnsafe<Array<{ timeout: string }>>("SHOW statement_timeout");
      expect(result[0]?.timeout).toBe("5s");
    } finally {
      await client.$disconnect();
    }
  });

  it("records slow queries", () => {
    recordSlowQuery("test.slow_query", 500, "api");
    const metrics = getSlowQueryMetrics();
    expect(metrics.find((m) => m.operation === "test.slow_query")).toBeDefined();
  });

  it("records statement timeouts with bounded labels", () => {
    recordStatementTimeout(
      "raw SQL; DROP TABLE users;",
      "api",
      statementTimeoutReasons.statement_timeout
    );
    const metrics = getStatementTimeoutMetrics();
    const entry = metrics.find((m) => m.operation === "unknown");
    expect(entry).toBeDefined();
    expect(entry?.reason).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("resets metrics between tests", () => {
    recordSlowQuery("test.op", 100, "api");
    expect(getSlowQueryMetrics().length).toBeGreaterThan(0);
    resetStatementTimeoutMetrics();
    expect(getSlowQueryMetrics()).toEqual([]);
  });
});

describe("classifyStatementTimeoutError", () => {
  it("classifies PostgreSQL statement timeout SQLSTATE 57014", () => {
    const error = Object.assign(new Error("timeout"), { code: "57014" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("classifies PostgreSQL query canceled SQLSTATE 57015", () => {
    const error = Object.assign(new Error("canceled"), { code: "57015" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.query_canceled);
  });

  it("classifies PostgreSQL lock timeout SQLSTATE 55P03", () => {
    const error = Object.assign(new Error("lock timeout"), { code: "55P03" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("returns undefined for non-timeout errors", () => {
    expect(classifyStatementTimeoutError(new Error("connection refused"))).toBeUndefined();
    expect(
      classifyStatementTimeoutError(Object.assign(new Error("unique"), { code: "P2002" }))
    ).toBeUndefined();
  });

  it("classifies DatabaseStatementTimeoutError by reason", () => {
    const error = new DatabaseStatementTimeoutError({
      operation: "test.op",
      workload: "worker",
      reason: statementTimeoutReasons.lock_timeout,
      cause: new Error("lock timeout")
    });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.lock_timeout);
  });
});

describe("resolve statement timeout config", () => {
  const config = {
    database: {
      statementTimeoutMs: {
        default: 10_000,
        api: 5_000,
        worker: 30_000
      }
    }
  };

  it("resolves api timeout from config", () => {
    expect(resolveStatementTimeoutMs(config.database.statementTimeoutMs, "api")).toBe(5_000);
  });

  it("resolves worker timeout from config", () => {
    expect(resolveStatementTimeoutMs(config.database.statementTimeoutMs, "worker")).toBe(30_000);
  });

  it("falls back to default when override is missing", () => {
    expect(resolveStatementTimeoutMs(config.database.statementTimeoutMs, "maintenance")).toBe(
      10_000
    );
  });
});
