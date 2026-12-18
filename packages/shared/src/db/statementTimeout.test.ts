import { beforeEach, describe, expect, it } from "vitest";

import {
  DatabaseStatementTimeoutError,
  classifyStatementTimeoutError,
  getSlowQueryMetrics,
  getStatementTimeoutMetrics,
  recordSlowQuery,
  recordStatementTimeout,
  resetStatementTimeoutMetrics,
  resolveStatementTimeoutMs,
  statementTimeoutReasons
} from "./statementTimeout.js";

beforeEach(() => {
  resetStatementTimeoutMetrics();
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
});

describe("classifyStatementTimeoutError", () => {
  it("classifies PostgreSQL 57014 statement timeout SQLSTATE", () => {
    const error = Object.assign(new Error("timeout"), { code: "57014" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("classifies PostgreSQL 57015 query canceled SQLSTATE", () => {
    const error = Object.assign(new Error("canceled"), { code: "57015" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.query_canceled);
  });

  it("classifies PostgreSQL 55P03 lock timeout SQLSTATE", () => {
    const error = Object.assign(new Error("lock timeout"), { code: "55P03" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("classifies by sqlstate field", () => {
    const error = Object.assign(new Error("timeout"), { sqlstate: "57014" });
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("classifies by message text", () => {
    const error = new Error("canceling statement due to statement timeout");
    expect(classifyStatementTimeoutError(error)).toBe(statementTimeoutReasons.statement_timeout);

    const error2 = new Error("canceling statement due to user request");
    expect(classifyStatementTimeoutError(error2)).toBe(statementTimeoutReasons.query_canceled);

    const error3 = new Error("canceling statement due to lock timeout");
    expect(classifyStatementTimeoutError(error3)).toBe(statementTimeoutReasons.lock_timeout);
  });

  it("walks the cause chain for wrapped errors", () => {
    const inner = Object.assign(new Error("timeout"), { code: "57014" });
    const wrapped = new Error("query failed", { cause: inner });
    expect(classifyStatementTimeoutError(wrapped)).toBe(statementTimeoutReasons.statement_timeout);
  });

  it("returns undefined for non-timeout errors", () => {
    expect(classifyStatementTimeoutError(new Error("connection refused"))).toBeUndefined();
    expect(classifyStatementTimeoutError(Object.assign(new Error("unique"), { code: "P2002" }))).toBeUndefined();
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
    // We test through recordSlowQuery / getSlowQueryMetrics which use boundedOperationLabel
    recordSlowQuery("get_user_by_id", 150, "api");
    recordSlowQuery("raw SQL; DROP TABLE users;", 200, "api");
    const metrics = getSlowQueryMetrics();
    const safe = metrics.find((m) => m.operation === "get_user_by_id");
    const unsafe = metrics.find((m) => m.operation === "unknown");
    expect(safe).toBeDefined();
    expect(unsafe).toBeDefined();
  });

  it("bounds workload labels", () => {
    recordStatementTimeout("get_user_by_id", "api", statementTimeoutReasons.statement_timeout);
    const metrics = getStatementTimeoutMetrics();
    expect(metrics[0].workload).toBe("api");
  });
});

describe("slow-query metrics", () => {
  it("records and retrieves slow queries", () => {
    recordSlowQuery("payment.record_confirmed", 150, "api");
    recordSlowQuery("payment.record_confirmed", 200, "api");
    recordSlowQuery("resource.search", 300, "worker");

    const metrics = getSlowQueryMetrics();
    expect(metrics.length).toBe(2);

    const paymentMetric = metrics.find((m) => m.operation === "payment.record_confirmed" && m.workload === "api");
    expect(paymentMetric).toBeDefined();
    expect(paymentMetric?.count).toBe(2);
    expect(paymentMetric?.durationMs).toBe(200);

    const searchMetric = metrics.find((m) => m.operation === "resource.search" && m.workload === "worker");
    expect(searchMetric).toBeDefined();
    expect(searchMetric?.count).toBe(1);
    expect(searchMetric?.durationMs).toBe(300);
  });

  it("sorts metrics deterministically", () => {
    recordSlowQuery("zebra.op", 100, "api");
    recordSlowQuery("alpha.op", 200, "worker");
    const metrics = getSlowQueryMetrics();
    expect(metrics[0].operation).toBe("alpha.op");
    expect(metrics[1].operation).toBe("zebra.op");
  });
});

describe("statement timeout metrics", () => {
  it("records and retrieves statement timeouts", () => {
    recordStatementTimeout("payment.record_confirmed", "api", statementTimeoutReasons.statement_timeout);
    recordStatementTimeout("payment.record_confirmed", "api", statementTimeoutReasons.query_canceled);
    recordStatementTimeout("resource.search", "worker", statementTimeoutReasons.lock_timeout);

    const metrics = getStatementTimeoutMetrics();
    expect(metrics.length).toBe(3);

    const timeoutMetric = metrics.find(
      (m) => m.operation === "payment.record_confirmed" && m.reason === statementTimeoutReasons.statement_timeout
    );
    expect(timeoutMetric).toBeDefined();
    expect(timeoutMetric?.count).toBe(1);

    const canceledMetric = metrics.find(
      (m) => m.operation === "payment.record_confirmed" && m.reason === statementTimeoutReasons.query_canceled
    );
    expect(canceledMetric).toBeDefined();
    expect(canceledMetric?.count).toBe(1);

    const lockMetric = metrics.find(
      (m) => m.operation === "resource.search" && m.reason === statementTimeoutReasons.lock_timeout
    );
    expect(lockMetric).toBeDefined();
    expect(lockMetric?.workload).toBe("worker");
  });
});

describe("DatabaseStatementTimeoutError", () => {
  it("creates error with INTERNAL_ERROR code and stable reason", () => {
    const cause = new Error("original error");
    const error = new DatabaseStatementTimeoutError({
      operation: "payment.record_confirmed",
      workload: "api",
      reason: statementTimeoutReasons.statement_timeout,
      cause
    });

    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.message).toBe("Database statement timed out: payment.record_confirmed");
    expect(error.reason).toBe(statementTimeoutReasons.statement_timeout);
    expect(error.operation).toBe("payment.record_confirmed");
    expect(error.workload).toBe("api");
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({
      reason: statementTimeoutReasons.statement_timeout,
      operation: "payment.record_confirmed",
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
