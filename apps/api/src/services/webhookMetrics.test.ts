import { describe, expect, it } from "vitest";

import { createMetricsService, knownQueues } from "./metrics.js";

describe("webhook delivery metrics", () => {
  it("tracks bounded queue depth and telemetry labels", async () => {
    expect(knownQueues).toContain("webhook-delivery");

    const metrics = createMetricsService();
    metrics.setWebhookDeliveryTelemetry?.({
      inFlightGlobal: 3,
      inFlightPerSellerMax: 2,
      circuitStates: { closed: 1, open: 0, half_open: 0 },
      saturation: { global_in_flight: 4, per_seller_in_flight: 2 },
      rejections: { ssrf_blocked: 1 }
    });

    const output = await metrics.collect();
    expect(output).toContain('lumenbazaar_queue_depth{queue="webhook-delivery"} 0');
    expect(output).toContain('lumenbazaar_webhook_delivery_in_flight{scope="global"} 3');
    expect(output).toContain('lumenbazaar_webhook_delivery_in_flight{scope="per_seller_max"} 2');
    expect(output).toContain(
      'lumenbazaar_webhook_delivery_saturation{reason="global_in_flight"} 4'
    );
    expect(output).toContain('lumenbazaar_webhook_delivery_rejections{reason="ssrf_blocked"} 1');
    expect(output).toContain('lumenbazaar_webhook_delivery_circuit_state{state="closed"} 1');
  });
});
