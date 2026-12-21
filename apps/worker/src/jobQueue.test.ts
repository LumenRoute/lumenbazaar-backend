import { type Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { runWithTraceparent } from "@lumenbazaar/shared";

import { enqueueResourceIndexing, createJobQueueReadinessProbe } from "./jobQueue.js";
import { queueNames } from "./queues.js";

describe("BullMQ trace propagation", () => {
  it("copies the current trace context into queued job data", async () => {
    const add = vi.fn(async () => ({}));
    const queue = { add } as unknown as Queue;
    const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

    await runWithTraceparent(traceparent, () =>
      enqueueResourceIndexing(queue, { resourceId: "resource_test", versionId: "version_test" })
    );

    expect(add).toHaveBeenCalledWith(
      "resource-indexing",
      expect.objectContaining({ traceparent }),
      expect.any(Object)
    );
  });
});

describe("job queue readiness probe", () => {
  const queue = { getJobCounts: vi.fn(async () => ({ waiting: 0 })) };

  it("checks every required queue operation and reports ready", async () => {
    const queues = {
      settlementConfirmation: queue,
      resourceIndexing: queue,
      searchSync: queue,
      networkHealth: queue,
      receiptFinalizer: queue,
      stalePaymentCleanup: queue,
      webhookDelivery: queue,
      deadLetter: queue
    } as never;

    const report = await createJobQueueReadinessProbe(queues).check();

    expect(report.ok).toBe(true);
    expect(report.queues.map((entry) => entry.queue)).toEqual([
      queueNames.settlementConfirmation,
      queueNames.resourceIndexing,
      queueNames.searchSync,
      queueNames.networkHealth,
      queueNames.receiptFinalizer,
      queueNames.stalePaymentCleanup,
      queueNames.webhookDelivery,
      queueNames.deadLetter
    ]);
    expect(queue.getJobCounts).toHaveBeenCalledTimes(8);
    expect(queue.getJobCounts).toHaveBeenCalledWith("waiting");
  });

  it("reports not ready when any required queue operation fails", async () => {
    const failing = { getJobCounts: vi.fn(async () => Promise.reject(new Error("redis down"))) };
    const queues = {
      settlementConfirmation: queue,
      resourceIndexing: failing,
      searchSync: queue,
      networkHealth: queue,
      receiptFinalizer: queue,
      stalePaymentCleanup: queue,
      webhookDelivery: queue,
      deadLetter: queue
    } as never;

    const report = await createJobQueueReadinessProbe(queues).check();

    expect(report.ok).toBe(false);
    expect(
      report.queues.find((entry) => entry.queue === queueNames.resourceIndexing)
    ).toMatchObject({
      status: "unavailable",
      reason: "queue_operation_failed"
    });
  });
});
