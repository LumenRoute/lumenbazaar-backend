import { type Job, type Queue } from "bullmq";

import { type SellerStatusResolver, type WebhookDeliveryConfig } from "@lumenbazaar/shared";

import { enqueueWebhookDelivery, WebhookDeliveryQueueSaturatedError } from "../jobQueue.js";
import { webhookDeliverySchemaV1 } from "../schemas.js";
import { type WebhookDeliveryControl } from "./webhookDeliveryControl.js";
import {
  createWebhookDeliveryAttemptRecord,
  deliverWebhook,
  type WebhookDeliveryAttemptRecord,
  type WebhookDeliveryJobInput,
  type WebhookDeliveryResult
} from "./webhookDelivery.js";

export type WebhookDeliveryJobDependencies = {
  config: WebhookDeliveryConfig;
  control: WebhookDeliveryControl;
  queue: Queue;
  resolveSellerStatus?: SellerStatusResolver;
  deliver?: (
    input: WebhookDeliveryJobInput,
    options: {
      resolveSellerStatus?: SellerStatusResolver;
      requestTimeoutMs: number;
      maxAttempts: number;
      initialBackoffMs: number;
      maxBackoffMs: number;
    }
  ) => Promise<WebhookDeliveryResult>;
  persistAttempt?: (record: WebhookDeliveryAttemptRecord, eventId: string) => Promise<void>;
  now?: () => number;
};

function terminalRejectionReason(
  result: WebhookDeliveryResult
):
  | "seller_suspended"
  | "ssrf_blocked"
  | "payload_too_large"
  | "permanent_failure"
  | "max_attempts_exhausted" {
  if (result.errorClass === "SELLER_SUSPENDED") return "seller_suspended";
  if (result.ssrfBlocked === true) return "ssrf_blocked";
  if (result.errorClass === "WebhookPayloadTooLarge") return "payload_too_large";
  if (!result.shouldRetry) return "permanent_failure";
  return "max_attempts_exhausted";
}

export async function handleWebhookDelivery(
  job: Job<unknown>,
  dependencies: WebhookDeliveryJobDependencies
): Promise<WebhookDeliveryResult | undefined> {
  const { config, control, queue } = dependencies;
  const jobData = job.data as { payload?: unknown } | undefined;
  const parsed = webhookDeliverySchemaV1.safeParse(jobData?.payload);
  if (!parsed.success) {
    await control.recordRejection("invalid_payload");
    throw new Error("Invalid webhook delivery payload");
  }

  const input = parsed.data as WebhookDeliveryJobInput;
  const jobId = String(job.id);
  const acquire = await control.acquire({
    jobId,
    endpointId: input.endpointId,
    sellerId: input.sellerId
  });

  if (!acquire.acquired) {
    await control.recordSaturation(acquire.reason);
    await job.moveToDelayed(acquire.retryAfterMs, job.token ?? "");
    return undefined;
  }

  let result: WebhookDeliveryResult;
  try {
    const deliver = dependencies.deliver ?? deliverWebhook;
    result = await deliver(input, {
      ...(dependencies.resolveSellerStatus === undefined
        ? {}
        : { resolveSellerStatus: dependencies.resolveSellerStatus }),
      requestTimeoutMs: config.requestTimeoutMs,
      maxAttempts: config.maxAttempts,
      initialBackoffMs: config.initialBackoffMs,
      maxBackoffMs: config.maxBackoffMs
    });
  } finally {
    await control.release({ jobId, endpointId: input.endpointId, sellerId: input.sellerId });
  }

  await control.recordResult({
    jobId,
    endpointId: input.endpointId,
    sellerId: input.sellerId,
    success: result.success,
    retryable: result.shouldRetry
  });

  const headers = {
    "content-type": "application/json",
    "x-lumenbazaar-event-id": input.eventId,
    "x-lumenbazaar-timestamp": "[recorded by worker]"
  };
  const record = createWebhookDeliveryAttemptRecord(
    input.eventId,
    input.endpointId,
    input.attemptNumber,
    input.url,
    headers,
    result
  );
  if (dependencies.persistAttempt !== undefined) {
    await dependencies.persistAttempt(record, input.eventId);
  }

  if (result.success || !result.shouldRetry) {
    if (!result.success) await control.recordRejection(terminalRejectionReason(result));
    return result;
  }

  const nextAttempt = input.attemptNumber + 1;
  if (nextAttempt >= config.maxAttempts) {
    await control.recordRejection("max_attempts_exhausted");
    return result;
  }

  const delayMs = Math.min(
    config.maxBackoffMs,
    result.nextAttemptDelayMs ?? config.initialBackoffMs
  );
  try {
    await enqueueWebhookDelivery(
      queue,
      { ...input, attemptNumber: nextAttempt },
      {
        delayMs,
        maxAttempts: config.maxAttempts,
        maxQueueDepth: config.maxQueueDepth,
        onSaturation: (reason) => control.recordSaturation(reason)
      }
    );
  } catch (error) {
    if (!(error instanceof WebhookDeliveryQueueSaturatedError)) throw error;
    await job.moveToDelayed(delayMs, job.token ?? "");
  }
  return result;
}
