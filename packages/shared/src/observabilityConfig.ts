/**
 * Redis observability configuration shared by the API and worker processes.
 *
 * Queue health must never be inferred from process liveness. This module
 * provides:
 * - credential-safe Redis target redaction for logs and telemetry;
 * - a bounded connection-state tracker that records reconnect transitions;
 * - a read-only queue-operation readiness probe that fails when required
 *   queue operations cannot be completed on Redis.
 */

export const redisObservabilityDefaults = {
  /** Maximum number of connection transitions retained in memory. */
  maxTransitionHistory: 25,
  /** Deadline for a single queue readiness operation. */
  queueReadinessTimeoutMs: 2_000
} as const;

const redisProtocols = new Set(["redis:", "rediss:"]);

/**
 * Reduce a Redis connection string to `scheme://host[:port]`.
 * Username, password, database path and query parameters are always removed.
 * Unparseable values are replaced with a fixed placeholder rather than echoed.
 */
export function redactRedisUrl(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "redis://[redacted]";
  }
  try {
    const parsed = new URL(value.trim());
    if (!redisProtocols.has(parsed.protocol)) {
      return `${parsed.protocol}//[redacted]`;
    }
    const host = parsed.host.length > 0 ? parsed.host : "[redacted]";
    return `${parsed.protocol}//${host}`;
  } catch {
    return "redis://[redacted]";
  }
}

/**
 * Extract a bounded, non-sensitive error code from a Redis client error.
 * Error messages are intentionally never returned because ioredis errors can
 * embed the connection URL, including credentials.
 */
export function redactRedisErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/u.test(code)) {
      return code;
    }
  }
  return "connection_error";
}

export type RedisConnectionState =
  | "idle"
  | "connected"
  | "ready"
  | "reconnecting"
  | "closed"
  | "ended";

export type RedisConnectionEventName =
  | "connect"
  | "ready"
  | "error"
  | "close"
  | "reconnecting"
  | "end";

export type RedisConnectionTransition = {
  event: "redis.connection.transition";
  service: string;
  /** Redacted target (`redis://host:port`); never contains credentials. */
  target: string;
  trigger: RedisConnectionEventName;
  state: RedisConnectionState;
  previousState: RedisConnectionState;
  reconnectCount: number;
  transitionCount: number;
  errorCode: string | null;
  at: string;
};

export type RedisConnectionSnapshot = {
  service: string;
  target: string;
  state: RedisConnectionState;
  reconnectCount: number;
  transitionCount: number;
  lastTransitionAt: string | null;
  lastErrorCode: string | null;
  latestTransition: RedisConnectionTransition | null;
  /** Bounded history of transitions, oldest first. */
  history: RedisConnectionTransition[];
};

export type RedisConnectionClientLike = {
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type RedisConnectionTelemetryOptions = {
  service?: string;
  now?: () => Date;
  /** Sink for structured transition records. Defaults to a single JSON log line. */
  emit?: (transition: RedisConnectionTransition) => void;
  maxHistory?: number;
};

export type RedisConnectionTelemetry = {
  readonly target: string;
  attach: (client: RedisConnectionClientLike) => () => void;
  snapshot: () => RedisConnectionSnapshot;
};

const eventToState: Record<RedisConnectionEventName, RedisConnectionState> = {
  connect: "connected",
  ready: "ready",
  error: "reconnecting",
  close: "closed",
  reconnecting: "reconnecting",
  end: "ended"
};

const observedEvents: readonly RedisConnectionEventName[] = [
  "connect",
  "ready",
  "error",
  "close",
  "reconnecting",
  "end"
];

function defaultEmit(transition: RedisConnectionTransition): void {
  if (process.env.VITEST !== undefined || process.env.NODE_ENV === "test") {
    return;
  }
  console.log(JSON.stringify(transition));
}

/**
 * Create a credential-safe tracker for Redis connection transitions.
 *
 * Attach it to an ioredis client (or any compatible event emitter) to make
 * connect, ready, error, close, reconnecting and end transitions observable as
 * structured log records plus an in-memory bounded snapshot. The tracker never
 * records raw error messages or the original URL.
 */
export function createRedisConnectionTelemetry(
  redisUrl: string,
  options: RedisConnectionTelemetryOptions = {}
): RedisConnectionTelemetry {
  const service = options.service ?? "lumenbazaar-backend";
  const target = redactRedisUrl(redisUrl);
  const now = options.now ?? (() => new Date());
  const emit = options.emit ?? defaultEmit;
  const maxHistory = Math.max(
    1,
    Math.floor(options.maxHistory ?? redisObservabilityDefaults.maxTransitionHistory)
  );

  let state: RedisConnectionState = "idle";
  let reconnectCount = 0;
  let transitionCount = 0;
  let lastTransitionAt: string | null = null;
  let lastErrorCode: string | null = null;
  let latestTransition: RedisConnectionTransition | null = null;
  const history: RedisConnectionTransition[] = [];

  const record = (
    trigger: RedisConnectionEventName,
    error?: unknown
  ): RedisConnectionTransition => {
    const previousState = state;
    const nextState = eventToState[trigger];
    state = nextState;
    transitionCount += 1;
    if (trigger === "reconnecting") {
      reconnectCount += 1;
    }
    const errorCode = trigger === "error" ? redactRedisErrorCode(error) : null;
    if (errorCode !== null) {
      lastErrorCode = errorCode;
    }
    const transition: RedisConnectionTransition = {
      event: "redis.connection.transition",
      service,
      target,
      trigger,
      state: nextState,
      previousState,
      reconnectCount,
      transitionCount,
      errorCode,
      at: now().toISOString()
    };
    lastTransitionAt = transition.at;
    latestTransition = transition;
    history.push(transition);
    if (history.length > maxHistory) {
      history.splice(0, history.length - maxHistory);
    }
    emit(transition);
    return transition;
  };

  return {
    target,
    attach(client) {
      const handlers: Record<RedisConnectionEventName, (...args: unknown[]) => void> = {
        connect: () => {
          record("connect");
        },
        ready: () => {
          record("ready");
        },
        error: (error) => {
          record("error", error);
        },
        close: () => {
          record("close");
        },
        reconnecting: () => {
          record("reconnecting");
        },
        end: () => {
          record("end");
        }
      };
      for (const event of observedEvents) {
        client.on(event, handlers[event]);
      }
      return () => {
        if (typeof client.removeListener !== "function") {
          return;
        }
        for (const event of observedEvents) {
          client.removeListener(event, handlers[event]);
        }
      };
    },
    snapshot() {
      return {
        service,
        target,
        state,
        reconnectCount,
        transitionCount,
        lastTransitionAt,
        lastErrorCode,
        latestTransition,
        history: [...history]
      };
    }
  };
}

export type QueueOperationTarget = {
  getJobCounts: (type: "waiting") => Promise<unknown>;
};

export type QueueReadinessStatus = "ready" | "unavailable" | "timeout";

export type QueueReadinessCheck = {
  queue: string;
  status: QueueReadinessStatus;
  latencyMs: number;
  /** Stable reason code; never carries raw errors, hosts or credentials. */
  reason?: string;
};

export type QueueReadinessReport = {
  ok: boolean;
  queues: QueueReadinessCheck[];
  checkedAt: string;
};

export type QueueReadinessProbe = {
  check: () => Promise<QueueReadinessReport>;
};

export type QueueReadinessProbeOptions = {
  timeoutMs?: number;
  now?: () => Date;
};

class QueueOperationTimeoutError extends Error {
  constructor() {
    super("Queue readiness operation timed out");
    this.name = "QueueOperationTimeoutError";
  }
}

async function checkQueueOperation(
  target: QueueOperationTarget,
  queueName: string,
  timeoutMs: number
): Promise<QueueReadinessCheck> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new QueueOperationTimeoutError());
    }, timeoutMs);
    if (typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }
  });
  try {
    await Promise.race([target.getJobCounts("waiting"), timeout]);
    return { queue: queueName, status: "ready", latencyMs: Date.now() - startedAt };
  } catch (error) {
    if (error instanceof QueueOperationTimeoutError) {
      return {
        queue: queueName,
        status: "timeout",
        latencyMs: Date.now() - startedAt,
        reason: "queue_operation_timeout"
      };
    }
    return {
      queue: queueName,
      status: "unavailable",
      latencyMs: Date.now() - startedAt,
      reason: "queue_operation_failed"
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Build a readiness probe that performs a read-only queue operation against
 * each required queue. It fails closed when any queue operation throws or
 * exceeds the deadline. Process liveness is intentionally not consulted.
 */
export function createQueueReadinessProbe(
  targets: ReadonlyArray<{ name: string; queue: QueueOperationTarget }>,
  options: QueueReadinessProbeOptions = {}
): QueueReadinessProbe {
  const timeoutMs = Math.max(
    1,
    Math.floor(options.timeoutMs ?? redisObservabilityDefaults.queueReadinessTimeoutMs)
  );
  const now = options.now ?? (() => new Date());
  return {
    async check() {
      const queues = await Promise.all(
        targets.map((target) => checkQueueOperation(target.queue, target.name, timeoutMs))
      );
      return {
        ok: queues.length > 0 && queues.every((entry) => entry.status === "ready"),
        queues,
        checkedAt: now().toISOString()
      };
    }
  };
}
