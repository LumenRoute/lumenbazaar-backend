import { describe, expect, it } from "vitest";

import {
  createRedisConnectionTelemetry,
  loadConfig,
  type RedisConnectionTransition
} from "@lumenbazaar/shared";

import { createBullMqConnection } from "./queues.js";

describe("BullMQ connection telemetry", () => {
  it("attaches reconnect listeners and emits a redacted target", () => {
    const config = loadConfig({
      REDIS_URL: "redis://worker_user:TopSecretPassw0rd@127.0.0.1:6399/2"
    });
    const transitions: RedisConnectionTransition[] = [];
    const telemetry = createRedisConnectionTelemetry(config.redisUrl, {
      service: "worker",
      emit: (transition) => transitions.push(transition)
    });
    const connection = createBullMqConnection(config, { telemetry });
    try {
      expect(connection.listenerCount("reconnecting")).toBeGreaterThan(0);
      expect(connection.listenerCount("ready")).toBeGreaterThan(0);
      connection.emit("reconnecting", 10);
      connection.emit("ready");
      expect(transitions.map((transition) => transition.trigger)).toEqual([
        "reconnecting",
        "ready"
      ]);
      const serialized = JSON.stringify(transitions);
      expect(serialized).toContain("redis://127.0.0.1:6399");
      expect(serialized).not.toMatch(/worker_user|TopSecretPassw0rd|\/2/u);
      expect(telemetry.snapshot().reconnectCount).toBe(1);
    } finally {
      connection.disconnect();
    }
  });
});
