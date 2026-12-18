import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

import { LumenError } from "../errors.js";
import {
  DatabaseStatementTimeoutError,
  MAX_STATEMENT_TIMEOUT_MS,
  assertValidStatementTimeoutMs,
  boundedOperationLabel,
  buildBoundedDbOperationLabel,
  classifyStatementTimeoutError,
  extendPrismaClientWithStatementTimeout,
  getSlowQueryMetrics,
  getStatementTimeoutMetrics,
  readEnvStatementTimeoutMs,
  recordSlowQuery,
  recordStatementTimeout,
  resetStatementTimeoutMetrics,
  resolveStatementTimeoutMs,
  runTransactionWithStatementTimeout,
  runWithStatementTimeout,
  statementTimeoutReasons,
  withStatementTimeoutOption
} from "./statementTimeout.js";

beforeEach(() => {
  resetStatementTimeoutMetrics();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("assertValidStatementTimeoutMs", () => {
  it("accepts positive integers within PostgreSQL int4 range", () => {
    expect(assertValidStatementTimeoutMs(1)).toBe(1);
    expect(assertValidStatementTimeoutMs(10_000)).toBe(10_000);
    expect(assertValidStatementTimeoutMs(MAX_STATEMENT_TIMEOUT_MS)).toBe(MAX_STATEMENT_TIMEOUT_MS);
  });

  it("rejects zero, negative, fractional, non-finite, and oversized values", () => {
    for (const invalid of [
      0,
      -1,
      -100,
      100.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_STATEMENT_TIMEOUT_MS + 1
    ]) {
      expect(() => assertValidStatementTimeoutMs(invalid)).toThrow(RangeError);
    }
  });
});

describe("resolveStatementTimeoutMs", () => {
  const config = {
    default: 10_000,
    api: 5_000,
    worker: 30_000,
    maintenance: 60_000
  };

  it("uses workload-specific override for api", () => {
    expect(resolveStatementTimeoutMs(config, "api")).toBe(5_000);
  });

  it("uses workload-specific override for worker", () => {
    expect(resolveStatementTimeoutMs(config, "worker")).toBe(30_000);
  });

  it("uses workload-specific override for maintenance", () => {
    expect(resolveStatementTimeoutMs(config, "maintenance")).toBe(60_000);
  });

  it("falls back to default when override is undefined", () => {
    expect(resolveStatementTimeoutMs({ default: 10_000 }, "api")).toBe(10_000);
    expect(resolveStatementTimeoutMs({ default: 10_000 }, "worker")).toBe(10_000);
    expect(resolveStatementTimeoutMs({ default: 10_000 }, "maintenance")).toBe(10_000);
  });

  it("fails closed on invalid resolved timeout", () => {
    expect(() => resolveStatementTimeoutMs({ default: 0 }, "api")).toThrow(RangeError);
    expect(() => resolveStatementTimeoutMs({ default: 10_000, worker: -5 }, "worker")).toThrow(
      RangeError
    );
  });
});

describe("readEnvStatementTimeoutMs", () => {
  it("prefers workload-specific env var over default env var", () => {
    const env = {
      DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS: "10000",
      DATABASE_STATEMENT_TIMEOUT_WORKER_MS: "25000",
      DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS: "45000"
    };
    expect(readEnvStatementTimeoutMs("api", env)).toBe(10_000);
    expect(readEnvStatementTimeoutMs("worker", env)).toBe(25_000);
    expect(readEnvStatementTimeoutMs("maintenance", env)).toBe(45_000);
  });

  it("falls back to provided fallback when env vars are unset", () => {
    expect(readEnvStatementTimeoutMs("maintenance", {}, 30_000)).toBe(30_000);
  });

  it("fails closed on invalid env var values", () => {
    expect(() =>
      readEnvStatementTimeoutMs("worker", { DATABASE_STATEMENT_TIMEOUT_WORKER_MS: "abc" })
    ).toThrow(RangeError);
    expect(() =>
      readEnvStatementTimeoutMs("api", { DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS: "0" })
    ).toThrow(RangeError);
  });
});

describe("withStatementTimeoutOption", () => {
  it("appends statement_timeout option to plain PostgreSQL URL", () => {
    const url = withStatementTimeoutOption(
      "postgresql://postgres:postgres@localhost:5432/app",
      5_000
    );
    const parsed = new URL(url);
    expect(parsed.searchParams.get("options")).toBe("-c statement_timeout=5000");
  });

  it("preserves existing query params, unrelated options, and hash fragment", () => {
    const input =
      "postgresql://postgres:postgres@localhost:5432/app?schema=public&sslmode=require&options=-c%20search_path%3Dpublic#frag";
    const parsed = new URL(withStatementTimeoutOption(input, 12_000));
    expect(parsed.searchParams.get("schema")).toBe("public");
    expect(parsed.searchParams.get("sslmode")).toBe("require");
    expect(parsed.searchParams.get("options")).toBe(
      "-c search_path=public -c statement_timeout=12000"
    );
    expect(parsed.hash).toBe("#frag");
  });

  it("replaces pre-existing statement_timeout options instead of leaving a weaker deadline", () => {
    const input =
      "postgresql://postgres:postgres@localhost:5432/app?options=-c%20statement_timeout%3D999999%20-c%20search_path%3Dpublic";
    const parsed = new URL(withStatementTimeoutOption(input, 5_000));
    expect(parsed.searchParams.get("options")).toBe(
      "-c search_path=public -c statement_timeout=5000"
    );
  });

  it("rejects invalid timeout values", () => {
    expect(() =>
      withStatementTimeoutOption("postgresql://postgres:postgres@localhost:5432/app", 0)
    ).toThrow(RangeError);
  });
});

describe("classifyStatementTimeoutError", () => {
  it("classifies PostgreSQL 57014 statement timeout SQLSTATE", () => {
    const error = Object.assign(new Error("timeout"), { code: "57014" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("classifies PostgreSQL 57014 with user cancellation message as query_canceled", () => {
    const error = Object.assign(new Error("canceling statement due to user request"), {
      code: "57014"
    });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.query_canceled);
  });

  it("classifies PostgreSQL 57015 query canceled SQLSTATE", () => {
    const error = Object.assign(new Error("canceled"), { code: "57015" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.query_canceled);
  });

  it("classifies PostgreSQL 55P03 lock timeout SQLSTATE", () => {
    const error = Object.assign(new Error("lock timeout"), { code: "55P03" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("classifies Prisma P2010 raw query errors via meta fields", () => {
    const timeoutErr = Object.assign(new Error("Raw query failed"), {
      code: "P2010",
      meta: { code: "57014", message: "ERROR: canceling statement due to statement timeout" }
    });
    expect(classifyStatementTimeoutError(timeoutErr)).toBe(
      statementTimeoutReasons.statement_timeout
    );

    const lockErr = Object.assign(new Error("Raw query failed"), {
      code: "P2010",
      meta: { sqlstate: "55P03", message: "canceling statement due to lock timeout" }
    });
    expect(classifyStatementTimeoutError(lockErr)).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("classifies by sqlstate field", () => {
    const error = Object.assign(new Error("timeout"), { sqlstate: "57014" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("classifies by message text", () => {
    expect(
      classifyStatementTimeoutError(new Error("canceling statement due to statement timeout"))
    ).toBe(statementTimeoutReasons.statement_timeout);
    expect(
      classifyStatementTimeoutError(new Error("canceling statement due to user request"))
    ).toBe(statementTimeoutReasons.query_canceled);
    expect(
      classifyStatementTimeoutError(new Error("canceling statement due to lock timeout"))
    ).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("walks the cause chain for wrapped errors", () => {
    const inner = Object.assign(new Error("timeout"), { code: "57014" });
    const wrapped = new Error("query failed", { cause: inner });
    expect(classifyStatementTimeoutError(wrapped)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("does not misclassify non-timeout LumenError domain errors", () => {
    const domainError = new LumenError("INTERNAL_ERROR", "upstream statement timeout mentioned");
    expect(classifyStatementTimeoutError(domainError)).toBeUndefined();
  });

  it("returns undefined for non-timeout errors", () => {
    expect(classifyStatementTimeoutError(new Error("connection refused"))).toBeUndefined();
    expect(
      classifyStatementTimeoutError(Object.assign(new Error("unique"), { code: "P2002" }))
    ).toBeUndefined();
    expect(classifyStatementTimeoutError(undefined)).toBeUndefined();
  });

  it("is cycle-safe when walking causes", () => {
    const cyclic = new Error("cycle");
    cyclic.cause = cyclic;
    expect(classifyStatementTimeoutError(cyclic)).toBeUndefined();
  });
});

describe("bounded operation labels", () => {
  it("bounds operation labels to safe characters", () => {
    expect(boundedOperationLabel("get_user_by_id")).toBe("get_user_by_id");
    expect(boundedOperationLabel("raw SQL; DROP TABLE users;")).toBe("unknown");
    recordSlowQuery("get_user_by_id", 150, "api");
    recordSlowQuery("SELECT * FROM users WHERE email='alice@example.com'", 200, "api");
    const metrics = getSlowQueryMetrics();
    expect(metrics.find((m) => m.operation === "get_user_by_id")).toBeDefined();
    expect(metrics.find((m) => m.operation === "unknown")).toBeDefined();
    expect(JSON.stringify(metrics)).not.toContain("alice@example.com");
    expect(JSON.stringify(metrics)).not.toContain("SELECT");
  });

  it("builds bounded labels for Prisma model and raw operations without inspecting SQL", () => {
    expect(buildBoundedDbOperationLabel("api", "PaymentAttempt", "findMany")).toBe(
      "payment_attempt.find_many"
    );
    expect(buildBoundedDbOperationLabel("worker", undefined, "$queryRawUnsafe")).toBe(
      "worker.raw_query"
    );
    expect(buildBoundedDbOperationLabel("maintenance", undefined, "$executeRaw")).toBe(
      "maintenance.raw_execute"
    );
  });

  it("bounds workload labels", () => {
    recordStatementTimeout("get_user_by_id", "api", statementTimeoutReasons.statement_timeout);
    const metrics = getStatementTimeoutMetrics();
    expect(metrics[0]?.workload).toBe("api");
  });
});

describe("slow-query metrics", () => {
  it("records and retrieves slow queries", () => {
    recordSlowQuery("payment.record_confirmed", 150, "api");
    recordSlowQuery("payment.record_confirmed", 200, "api");
    recordSlowQuery("resource.search", 300, "worker");

    const metrics = getSlowQueryMetrics();
    expect(metrics.length).toBe(2);

    const paymentMetric = metrics.find(
      (m) => m.operation === "payment.record_confirmed" && m.workload === "api"
    );
    expect(paymentMetric?.count).toBe(2);
    expect(paymentMetric?.durationMs).toBe(200);

    const searchMetric = metrics.find(
      (m) => m.operation === "resource.search" && m.workload === "worker"
    );
    expect(searchMetric?.count).toBe(1);
    expect(searchMetric?.durationMs).toBe(300);
  });

  it("sorts metrics deterministically", () => {
    recordSlowQuery("zebra.op", 100, "api");
    recordSlowQuery("alpha.op", 200, "worker");
    const metrics = getSlowQueryMetrics();
    expect(metrics[0]?.operation).toBe("alpha.op");
    expect(metrics[1]?.operation).toBe("zebra.op");
  });
});

describe("statement timeout metrics", () => {
  it("records and retrieves statement timeouts", () => {
    recordStatementTimeout(
      "payment.record_confirmed",
      "api",
      statementTimeoutReasons.statement_timeout
    );
    recordStatementTimeout(
      "payment.record_confirmed",
      "api",
      statementTimeoutReasons.query_canceled
    );
    recordStatementTimeout("resource.search", "worker", statementTimeoutReasons.lock_timeout);

    const metrics = getStatementTimeoutMetrics();
    expect(metrics.length).toBe(3);

    expect(
      metrics.find(
        (m) =>
          m.operation === "payment.record_confirmed" &&
          m.reason === statementTimeoutReasons.statement_timeout
      )?.count
    ).toBe(1);
    expect(
      metrics.find(
        (m) =>
          m.operation === "payment.record_confirmed" &&
          m.reason === statementTimeoutReasons.query_canceled
      )?.count
    ).toBe(1);
    expect(
      metrics.find(
        (m) =>
          m.operation === "resource.search" && m.reason === statementTimeoutReasons.lock_timeout
      )?.workload
    ).toBe("worker");
  });
});

describe("DatabaseStatementTimeoutError", () => {
  it("creates error with INTERNAL_ERROR code, stable reason, and bounded operation", () => {
    const cause = new Error("original error");
    const error = new DatabaseStatementTimeoutError({
      operation: "SELECT * FROM secrets WHERE token='abc'",
      workload: "api",
      reason: statementTimeoutReasons.statement_timeout,
      cause
    });

    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.message).toBe("Database statement timed out: unknown");
    expect(error.reason).toBe(statementTimeoutReasons.statement_timeout);
    expect(error.operation).toBe("unknown");
    expect(error.workload).toBe("api");
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({
      reason: statementTimeoutReasons.statement_timeout,
      operation: "unknown",
      workload: "api"
    });
  });

  it("classifies as statement timeout via classifyStatementTimeoutError", () => {
    const error = new DatabaseStatementTimeoutError({
      operation: "test.op",
      workload: "worker",
      reason: statementTimeoutReasons.lock_timeout,
      cause: new Error("lock timeout")
    });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.lock_timeout);
  });
});

describe("extendPrismaClientWithStatementTimeout", () => {
  it("uses Prisma 6 $allOperations object signature and tags model & raw operations safely", async () => {
    let capturedExt:
      | {
          query: {
            $allOperations: (input: {
              model?: string;
              operation: string;
              args: unknown;
              query: (args: unknown) => Promise<unknown>;
            }) => Promise<unknown>;
          };
        }
      | undefined;

    const fakeBaseClient = {
      $extends: vi.fn((ext) => {
        capturedExt = ext;
        return fakeBaseClient;
      })
    } as unknown as PrismaClient;

    extendPrismaClientWithStatementTimeout(fakeBaseClient, {
      timeoutMs: 100,
      operationLabel: "api",
      workload: "api"
    });

    expect(capturedExt).toBeDefined();

    // Verify timeout error on a raw query is tagged as api.raw_query (never SQL text)
    await expect(
      capturedExt!.query.$allOperations({
        operation: "$queryRawUnsafe",
        args: ["SELECT * FROM users WHERE email='secret@example.com'"],
        query: async () => {
          throw Object.assign(new Error("Raw query failed"), {
            code: "P2010",
            meta: { code: "57014", message: "canceling statement due to statement timeout" }
          });
        }
      })
    ).rejects.toMatchObject({
      name: "DatabaseStatementTimeoutError",
      operation: "api.raw_query",
      reason: statementTimeoutReasons.statement_timeout
    });

    const timeoutMetrics = getStatementTimeoutMetrics();
    expect(timeoutMetrics).toEqual([
      {
        operation: "api.raw_query",
        workload: "api",
        reason: statementTimeoutReasons.statement_timeout,
        count: 1
      }
    ]);
    expect(JSON.stringify(timeoutMetrics)).not.toContain("secret@example.com");

    // Verify slow model query is tagged with bounded model.operation label
    vi.useFakeTimers();
    const slowPromise = capturedExt!.query.$allOperations({
      model: "PaymentAttempt",
      operation: "findMany",
      args: { where: { id: "pay_123" } },
      query: async () => {
        await vi.advanceTimersByTimeAsync(90);
        return [];
      }
    });
    await expect(slowPromise).resolves.toEqual([]);
    expect(getSlowQueryMetrics()).toEqual([
      {
        operation: "payment_attempt.find_many",
        workload: "api",
        durationMs: 90,
        count: 1
      }
    ]);
  });
});

describe("runWithStatementTimeout and runTransactionWithStatementTimeout", () => {
  it("sets and resets statement_timeout around standalone operations", async () => {
    const executedSql: string[] = [];
    const client = {
      $executeRawUnsafe: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        return 0;
      })
    } as unknown as PrismaClient;

    await expect(
      runWithStatementTimeout(client, 250, "worker.sync", "worker", async () => {
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014"
        });
      })
    ).rejects.toThrow(DatabaseStatementTimeoutError);

    expect(executedSql).toEqual(["SET statement_timeout = 250", "RESET statement_timeout"]);
  });

  it("scopes transaction timeout with SET LOCAL and extends Prisma interactive timeout", async () => {
    const executedSql: string[] = [];
    let capturedTxOptions: unknown;
    const tx = {
      $executeRawUnsafe: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        return 0;
      })
    };
    const client = {
      $transaction: vi.fn(async (fn: (txClient: typeof tx) => Promise<unknown>, opts: unknown) => {
        capturedTxOptions = opts;
        return fn(tx);
      })
    } as unknown as PrismaClient;

    await expect(
      runTransactionWithStatementTimeout(
        client,
        30_000,
        "maintenance.cleanup",
        "maintenance",
        async () => {
          throw Object.assign(new Error("canceling statement due to lock timeout"), {
            code: "55P03"
          });
        }
      )
    ).rejects.toMatchObject({
      name: "DatabaseStatementTimeoutError",
      operation: "maintenance.cleanup",
      workload: "maintenance",
      reason: statementTimeoutReasons.lock_timeout
    });

    expect(executedSql).toEqual(["SET LOCAL statement_timeout = 30000"]);
    expect(capturedTxOptions).toEqual({ timeout: 31_000 });
  });

  it("does not double-record an already wrapped DatabaseStatementTimeoutError", async () => {
    const tx = {
      $executeRawUnsafe: vi.fn(async () => 0)
    };
    const client = {
      $transaction: vi.fn(async (fn: (txClient: typeof tx) => Promise<unknown>) => fn(tx))
    } as unknown as PrismaClient;

    await expect(
      runTransactionWithStatementTimeout(client, 100, "api.outer", "api", async () => {
        recordStatementTimeout("api.raw_query", "api", statementTimeoutReasons.statement_timeout);
        throw new DatabaseStatementTimeoutError({
          operation: "api.raw_query",
          workload: "api",
          reason: statementTimeoutReasons.statement_timeout,
          cause: new Error("timeout")
        });
      })
    ).rejects.toMatchObject({ operation: "api.raw_query" });

    expect(getStatementTimeoutMetrics()).toEqual([
      {
        operation: "api.raw_query",
        workload: "api",
        reason: statementTimeoutReasons.statement_timeout,
        count: 1
      }
    ]);
  });
});

describe("resetStatementTimeoutMetrics", () => {
  it("clears all metrics", () => {
    recordSlowQuery("test.op", 100, "api");
    recordStatementTimeout("test.op", "api", statementTimeoutReasons.statement_timeout);

    expect(getSlowQueryMetrics().length).toBeGreaterThan(0);
    expect(getStatementTimeoutMetrics().length).toBeGreaterThan(0);

    resetStatementTimeoutMetrics();

    expect(getSlowQueryMetrics()).toEqual([]);
    expect(getStatementTimeoutMetrics()).toEqual([]);
  });
});
