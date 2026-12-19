import { describe, expect, it } from "vitest";
import { disconnectPrismaClient, loadConfig } from "@lumenbazaar/shared";

import { createWorkerApp, InMemoryWorkerBackend } from "./worker.js";
import { defaultJobOptions, queueNames } from "./queues.js";

describe("worker foundation", () => {
  it("configures queue names and retry policies", () => {
    expect(queueNames.resourceIndexing).toBe("resource-indexing");
    expect(queueNames.deadLetter).toBe("dead-letter");
    expect(defaultJobOptions).toMatchObject({
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 1000
      },
      removeOnFail: false
    });
  });

  it("processes a local test job through the worker lifecycle", async () => {
    const backend = new InMemoryWorkerBackend();
    const app = createWorkerApp({ backend });

    await app.start();
    await app.enqueueTestJob();

    expect(app.processedJobs()).toEqual([
      {
        id: "job_test",
        name: "worker.health-check",
        queueName: "resource-indexing",
        data: {
          ok: true
        }
      }
    ]);
    await app.stop();
  });

  it("initializes worker and maintenance timeout configuration cleanly", async () => {
    await disconnectPrismaClient();
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS: "10000",
      DATABASE_STATEMENT_TIMEOUT_WORKER_MS: "25000",
      DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS: "45000"
    });
    const app = createWorkerApp({ config, backend: new InMemoryWorkerBackend() });

    expect(app.config.database.statementTimeoutMs).toEqual({
      default: 10_000,
      worker: 25_000,
      maintenance: 45_000
    });
    await app.stop();
    await disconnectPrismaClient();
  });
});
