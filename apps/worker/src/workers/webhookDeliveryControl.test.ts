import { describe, expect, it } from "vitest";

import { loadConfig } from "@lumenbazaar/shared";

import {
  createInMemoryWebhookDeliveryControl,
  createInMemoryWebhookDeliveryControlState
} from "./webhookDeliveryControl.js";

function testConfig() {
  return loadConfig({
    WEBHOOK_DELIVERY_MAX_IN_FLIGHT_GLOBAL: "2",
    WEBHOOK_DELIVERY_MAX_IN_FLIGHT_PER_SELLER: "1",
    WEBHOOK_DELIVERY_CIRCUIT_FAILURE_THRESHOLD: "2",
    WEBHOOK_DELIVERY_CIRCUIT_COOLDOWN_MS: "1000",
    WEBHOOK_DELIVERY_CIRCUIT_HALF_OPEN_MAX_PROBES: "1",
    WEBHOOK_DELIVERY_DEFER_MS: "25",
    WEBHOOK_DELIVERY_REQUEST_TIMEOUT_MS: "500",
    WEBHOOK_DELIVERY_LEASE_TTL_MS: "1000"
  }).webhookDelivery;
}

describe("webhook delivery control store", () => {
  it("bounds global and per-seller in-flight work without blocking other sellers", async () => {
    const control = createInMemoryWebhookDeliveryControl(testConfig());

    expect(
      await control.acquire({ jobId: "job-1", endpointId: "endpoint-a", sellerId: "seller-a" })
    ).toEqual({ acquired: true, circuitState: "closed" });
    expect(
      await control.acquire({ jobId: "job-2", endpointId: "endpoint-a", sellerId: "seller-a" })
    ).toMatchObject({ acquired: false, reason: "per_seller_in_flight" });
    expect(
      await control.acquire({ jobId: "job-3", endpointId: "endpoint-b", sellerId: "seller-b" })
    ).toEqual({ acquired: true, circuitState: "closed" });
    expect(
      await control.acquire({ jobId: "job-4", endpointId: "endpoint-c", sellerId: "seller-c" })
    ).toMatchObject({ acquired: false, reason: "global_in_flight" });

    const snapshot = await control.snapshot();
    expect(snapshot.inFlightGlobal).toBe(2);
    expect(snapshot.inFlightPerSellerMax).toBe(1);
    expect(snapshot.saturation).toMatchObject({ global_in_flight: 1, per_seller_in_flight: 1 });

    await control.release({ jobId: "job-1", endpointId: "endpoint-a", sellerId: "seller-a" });
    expect(
      await control.acquire({ jobId: "job-5", endpointId: "endpoint-a", sellerId: "seller-a" })
    ).toEqual({ acquired: true, circuitState: "closed" });
  });

  it("trips, defers, probes, and recovers a destination circuit", async () => {
    let time = 10_000;
    const control = createInMemoryWebhookDeliveryControl(testConfig(), { now: () => time });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await control.acquire({
        jobId: `failure-${attempt}`,
        endpointId: "endpoint-a",
        sellerId: "seller-a"
      });
      await control.recordResult({
        jobId: `failure-${attempt}`,
        endpointId: "endpoint-a",
        sellerId: "seller-a",
        success: false,
        retryable: true
      });
    }

    const deferred = await control.acquire({
      jobId: "deferred",
      endpointId: "endpoint-a",
      sellerId: "seller-b"
    });
    expect(deferred).toMatchObject({ acquired: false, reason: "circuit_open" });
    if (!deferred.acquired) expect(deferred.retryAfterMs).toBeGreaterThan(0);

    time += 1_001;
    const probe = await control.acquire({
      jobId: "probe",
      endpointId: "endpoint-a",
      sellerId: "seller-a"
    });
    expect(probe).toEqual({ acquired: true, circuitState: "half_open" });
    expect(
      await control.acquire({
        jobId: "probe-2",
        endpointId: "endpoint-a",
        sellerId: "seller-b"
      })
    ).toMatchObject({ acquired: false, reason: "half_open_full" });

    await control.recordResult({
      jobId: "probe",
      endpointId: "endpoint-a",
      sellerId: "seller-a",
      success: true,
      retryable: false
    });
    expect(
      await control.acquire({
        jobId: "recovered",
        endpointId: "endpoint-a",
        sellerId: "seller-a"
      })
    ).toEqual({ acquired: true, circuitState: "closed" });
  });

  it("keeps circuit state across control-store restarts", async () => {
    const state = createInMemoryWebhookDeliveryControlState();
    const first = createInMemoryWebhookDeliveryControl(testConfig(), { state, now: () => 1 });
    const second = createInMemoryWebhookDeliveryControl(testConfig(), { state, now: () => 2 });

    for (const jobId of ["failure-1", "failure-2"]) {
      await first.acquire({ jobId, endpointId: "endpoint-a", sellerId: "seller-a" });
      await first.recordResult({
        jobId,
        endpointId: "endpoint-a",
        sellerId: "seller-a",
        success: false,
        retryable: true
      });
    }

    expect(
      await second.acquire({
        jobId: "after-restart",
        endpointId: "endpoint-a",
        sellerId: "seller-a"
      })
    ).toMatchObject({ acquired: false, reason: "circuit_open" });
  });
});
