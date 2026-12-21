import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import {
  createQueueReadinessProbe,
  createRedisConnectionTelemetry,
  redactRedisErrorCode,
  redactRedisUrl,
  type RedisConnectionClientLike,
  type RedisConnectionTransition
} from "./observabilityConfig.js";
import { redactSensitiveText } from "./redaction.js";

const SECRET_URL =
  "rediss://queue_user:S3cr3tPassw0rd@redis.internal.example:6380/3?token=tok_live_secret";

describe("Redis observability redaction", () => {
  it("reduces Redis URLs to scheme and host without credentials, db or query", () => {
    expect(redactRedisUrl(SECRET_URL)).toBe("rediss://redis.internal.example:6380");
    expect(redactRedisUrl("redis://:only-password@localhost:6379/0")).toBe(
      "redis://localhost:6379"
    );
  });

  it("never echoes unparseable or non-Redis connection strings", () => {
    expect(redactRedisUrl("not a url with secret")).toBe("redis://[redacted]");
    expect(redactRedisUrl("https://user:pass@example.test/path")).toBe("https://[redacted]");
    expect(redactRedisUrl(null)).toBe("redis://[redacted]");
    expect(redactRedisUrl("")).toBe("redis://[redacted]");
  });

  it("redacts Redis URLs and credentials from log text", () => {
    const line = `connect failed for ${SECRET_URL} password=S3cr3tPassw0rd`;
    const redacted = redactSensitiveText(line);
    expect(redacted).not.toContain("S3cr3tPassw0rd");
    expect(redacted).not.toContain("tok_live_secret");
    expect(redacted).not.toContain("queue_user");
    expect(redacted).not.toContain("redis.internal.example");
  });

  it("returns only a bounded error code and never the raw error message", () => {
    expect(redactRedisErrorCode({ code: "ECONNREFUSED", message: SECRET_URL })).toBe(
      "ECONNREFUSED"
    );
    expect(redactRedisErrorCode(new Error(`cannot reach ${SECRET_URL}`))).toBe("connection_error");
    expect(redactRedisErrorCode({ code: "bad code with spaces" })).toBe("connection_error");
  });
});

describe("Redis connection telemetry", () => {
  it("records connect, ready, reconnect, error and close transitions with a redacted target", () => {
    const client = new EventEmitter() as unknown as EventEmitter & RedisConnectionClientLike;
    const emitted: RedisConnectionTransition[] = [];
    let tick = 0;
    const telemetry = createRedisConnectionTelemetry(SECRET_URL, {
      service: "worker",
      emit: (transition) => emitted.push(transition),
      now: () => new Date(Date.UTC(2026, 11, 18, 12, 0, tick++))
    });
    const detach = telemetry.attach(client);

    expect(telemetry.target).toBe("rediss://redis.internal.example:6380");
    client.emit("connect");
    client.emit("ready");
    client.emit("error", new Error(`failed ${SECRET_URL}`));
    client.emit("reconnecting", 40);
    client.emit("ready");
    client.emit("close");

    expect(
      emitted.map((transition) => [transition.trigger, transition.state, transition.previousState])
    ).toEqual([
      ["connect", "connected", "idle"],
      ["ready", "ready", "connected"],
      ["error", "reconnecting", "ready"],
      ["reconnecting", "reconnecting", "reconnecting"],
      ["ready", "ready", "reconnecting"],
      ["close", "closed", "ready"]
    ]);
    const snapshot = telemetry.snapshot();
    expect(snapshot).toMatchObject({
      service: "worker",
      target: "rediss://redis.internal.example:6380",
      state: "closed",
      reconnectCount: 1,
      transitionCount: 6,
      lastErrorCode: "connection_error"
    });
    expect(snapshot.latestTransition?.trigger).toBe("close");
    expect(snapshot.history).toHaveLength(6);
    expect(JSON.stringify({ emitted, snapshot })).not.toMatch(
      /S3cr3tPassw0rd|queue_user|tok_live_secret/u
    );

    detach();
    client.emit("ready");
    expect(telemetry.snapshot().transitionCount).toBe(6);
  });

  it("bounds transition history and detaches safely when removeListener is absent", () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const minimalClient: RedisConnectionClientLike = {
      on: (event, listener) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      }
    };
    const telemetry = createRedisConnectionTelemetry("redis://localhost:6379", {
      emit: () => undefined,
      maxHistory: 2
    });
    const detach = telemetry.attach(minimalClient);
    expect(listeners.size).toBe(6);
    expect(() => detach()).not.toThrow();
    expect(telemetry.snapshot().history).toEqual([]);
  });

  it("uses a single JSON log line by default outside test environments", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const originalVitest = process.env.VITEST;
    const originalNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    delete process.env.NODE_ENV;
    try {
      const client = new EventEmitter() as unknown as EventEmitter & RedisConnectionClientLike;
      const telemetry = createRedisConnectionTelemetry(SECRET_URL);
      const detach = telemetry.attach(client);
      client.emit("reconnecting", 25);
      detach();
      expect(log).toHaveBeenCalledTimes(1);
      const payload = String(log.mock.calls[0]?.[0]);
      expect(JSON.parse(payload)).toMatchObject({
        event: "redis.connection.transition",
        target: "rediss://redis.internal.example:6380",
        trigger: "reconnecting",
        state: "reconnecting"
      });
      expect(payload).not.toContain("S3cr3tPassw0rd");
    } finally {
      log.mockRestore();
      if (originalVitest !== undefined) {
        process.env.VITEST = originalVitest;
      }
      if (originalNodeEnv !== undefined) {
        process.env.NODE_ENV = originalNodeEnv;
      }
    }
  });
});

describe("queue readiness probe", () => {
  it("reports ready only when every required queue operation succeeds", async () => {
    const waiting = vi.fn(async () => ({ waiting: 1 }));
    const probe = createQueueReadinessProbe(
      [
        { name: "resource-indexing", queue: { getJobCounts: waiting } },
        { name: "dead-letter", queue: { getJobCounts: waiting } }
      ],
      { now: () => new Date("2026-12-18T12:00:00.000Z") }
    );

    const report = await probe.check();

    expect(report).toMatchObject({ ok: true, checkedAt: "2026-12-18T12:00:00.000Z" });
    expect(report.queues.map((entry) => [entry.queue, entry.status])).toEqual([
      ["resource-indexing", "ready"],
      ["dead-letter", "ready"]
    ]);
    expect(waiting).toHaveBeenCalledWith("waiting");
    expect(waiting).toHaveBeenCalledTimes(2);
  });

  it("fails closed when a queue operation throws and never leaks the error", async () => {
    const probe = createQueueReadinessProbe([
      { name: "resource-indexing", queue: { getJobCounts: async () => ({ waiting: 0 }) } },
      {
        name: "settlement-confirmation",
        queue: {
          getJobCounts: async () => {
            throw new Error(`READONLY ${SECRET_URL}`);
          }
        }
      }
    ]);

    const report = await probe.check();

    expect(report.ok).toBe(false);
    expect(report.queues[1]).toMatchObject({
      queue: "settlement-confirmation",
      status: "unavailable",
      reason: "queue_operation_failed"
    });
    expect(JSON.stringify(report)).not.toMatch(/S3cr3tPassw0rd|redis\.internal|READONLY/u);
  });

  it("times out a queue operation that never settles", async () => {
    const probe = createQueueReadinessProbe(
      [{ name: "search-sync", queue: { getJobCounts: () => new Promise(() => undefined) } }],
      { timeoutMs: 5 }
    );

    const report = await probe.check();

    expect(report.ok).toBe(false);
    expect(report.queues[0]).toMatchObject({
      queue: "search-sync",
      status: "timeout",
      reason: "queue_operation_timeout"
    });
  });

  it("fails closed when no queues are registered", async () => {
    const report = await createQueueReadinessProbe([]).check();
    expect(report.queues).toEqual([]);
    expect(report.ok).toBe(false);
  });
});
