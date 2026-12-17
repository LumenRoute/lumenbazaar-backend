import { type Job, type Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { createInMemoryWebhookDeliveryControl } from "./webhookDeliveryControl.js";
import { handleWebhookDelivery } from "./webhookDeliveryJob.js";
import { type WebhookDeliveryJobInput, type WebhookDeliveryResult } from "./webhookDelivery.js";

const input: WebhookDeliveryJobInput = {
  eventId: "event-1",
  endpointId: "endpoint-1",
  sellerId: "seller-1",
  url: "https://example.com/webhook",
  payload: {
    schemaVersion: "1.0.0",
    eventId: "event-1",
    eventType: "settlement.finalized",
    timestamp: "2026-01-01T00:00:00.000Z",
    paymentId: "pay-1",
    settlementId: "settle-1",
    status: "confirmed",
    network: "testnet",
    amount: "100000000",
    assetCode: "USDC",
    assetIssuer: localIssuerPublicKey,
    transactionHash: "tx-test-1"
  },
  secret: "test-secret",
  attemptNumber: 0
};

function createJob(): Job<unknown> {
  return {
    id: "job-1",
    data: {
      payload: input
    },
    token: "token-1",
    moveToDelayed: vi.fn(async () => undefined)
  } as unknown as Job<unknown>;
}

function createQueue(counts: Record<string, number> = {}): Queue {
  return {
    name: "webhook-delivery",
    add: vi.fn(async () => undefined),
    getJobCounts: vi.fn(async () => counts)
  } as unknown as Queue;
}

function config() {
  return loadConfig({
    WEBHOOK_DELIVERY_CIRCUIT_FAILURE_THRESHOLD: "1",
    WEBHOOK_DELIVERY_MAX_QUEUE_DEPTH: "100"
  }).webhookDelivery;
}

describe("webhook delivery job controls", () => {
  it("defers deliveries for a tripped circuit without attempting delivery", async () => {
    const deliveryControl = createInMemoryWebhookDeliveryControl(config());
    await deliveryControl.acquire({
      jobId: "trip",
      endpointId: input.endpointId,
      sellerId: input.sellerId
    });
    await deliveryControl.recordResult({
      jobId: "trip",
      endpointId: input.endpointId,
      sellerId: input.sellerId,
      success: false,
      retryable: true
    });

    const deliver = vi.fn(
      async (): Promise<WebhookDeliveryResult> => ({
        success: true,
        latencyMs: 1,
        shouldRetry: false
      })
    );
    const job = createJob();

    const result = await handleWebhookDelivery(job, {
      config: config(),
      control: deliveryControl,
      queue: createQueue(),
      deliver
    });

    expect(result).toBeUndefined();
    expect(deliver).not.toHaveBeenCalled();
    expect(job.moveToDelayed).toHaveBeenCalled();
  });

  it("re-enqueues retries with stable IDs and bounded queue depth", async () => {
    const deliveryControl = createInMemoryWebhookDeliveryControl(config());
    const deliver = vi.fn(
      async (): Promise<WebhookDeliveryResult> => ({
        success: false,
        statusCode: 503,
        latencyMs: 1,
        shouldRetry: true,
        nextAttemptDelayMs: 50
      })
    );
    const queue = createQueue();

    await handleWebhookDelivery(createJob(), {
      config: config(),
      control: deliveryControl,
      queue,
      deliver
    });

    expect(queue.add).toHaveBeenCalledWith(
      "webhook-delivery",
      expect.anything(),
      expect.objectContaining({
        jobId: "event-1:endpoint-1:attempt-1",
        delay: 50,
        removeOnFail: false
      })
    );

    const saturatedQueue = createQueue({ waiting: 100 });
    const saturatedJob = createJob();
    const saturatedControl = createInMemoryWebhookDeliveryControl(config());
    await handleWebhookDelivery(saturatedJob, {
      config: config(),
      control: saturatedControl,
      queue: saturatedQueue,
      deliver
    });

    expect(saturatedJob.moveToDelayed).toHaveBeenCalledWith(50, "token-1");
    const snapshot = await saturatedControl.snapshot();
    expect(snapshot.saturation.queue_depth).toBe(1);
  });

  it("records terminal rejections and persists durable attempt records", async () => {
    const deliveryControl = createInMemoryWebhookDeliveryControl(config());
    const persistAttempt = vi.fn(async () => undefined);

    await handleWebhookDelivery(createJob(), {
      config: config(),
      control: deliveryControl,
      queue: createQueue(),
      persistAttempt,
      deliver: async () => ({
        success: false,
        latencyMs: 1,
        errorClass: "SELLER_SUSPENDED",
        shouldRetry: false
      })
    });

    expect(persistAttempt).toHaveBeenCalledTimes(1);
    const snapshot = await deliveryControl.snapshot();
    expect(snapshot.rejections.seller_suspended).toBe(1);
    expect(snapshot.inFlightGlobal).toBe(0);
  });
});
