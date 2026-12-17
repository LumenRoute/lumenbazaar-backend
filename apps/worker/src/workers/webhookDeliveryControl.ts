import { type Redis } from "ioredis";
import { type WebhookDeliveryConfig } from "@lumenbazaar/shared";

import {
  boundedWebhookCounts,
  countWebhookCircuitStates,
  emptyWebhookDeliveryTelemetrySnapshot,
  hashWebhookIdentifier,
  parseWebhookCircuitRecord,
  webhookControlKeyPrefix,
  webhookControlKeys,
  webhookRejectionReasons,
  webhookSaturationReasons,
  type WebhookCircuitRecord,
  type WebhookCircuitState,
  type WebhookDeliveryTelemetrySnapshot,
  type WebhookRejectionReason,
  type WebhookSaturationReason
} from "@lumenbazaar/shared";

export type WebhookDeliveryAcquireInput = {
  jobId: string;
  endpointId: string;
  sellerId: string;
};

export type WebhookDeliveryLeaseInput = WebhookDeliveryAcquireInput;

export type WebhookDeliveryResultInput = WebhookDeliveryLeaseInput & {
  success: boolean;
  retryable: boolean;
};

export type WebhookDeliveryAcquireResult =
  | { acquired: true; circuitState: WebhookCircuitState }
  | { acquired: false; reason: WebhookSaturationReason; retryAfterMs: number };

export type WebhookDeliveryControl = {
  acquire: (input: WebhookDeliveryAcquireInput) => Promise<WebhookDeliveryAcquireResult>;
  release: (input: WebhookDeliveryLeaseInput) => Promise<void>;
  recordResult: (input: WebhookDeliveryResultInput) => Promise<void>;
  recordSaturation: (reason: WebhookSaturationReason) => Promise<void>;
  recordRejection: (reason: WebhookRejectionReason) => Promise<void>;
  snapshot: () => Promise<WebhookDeliveryTelemetrySnapshot>;
};

type Lease = {
  endpointHash: string;
  sellerHash: string;
  circuitState: WebhookCircuitState;
  expiresAt: number;
};

export type InMemoryWebhookDeliveryControlState = {
  leases: Map<string, Lease>;
  sellerLeases: Map<string, Map<string, number>>;
  probes: Map<string, number>;
  circuits: Map<string, WebhookCircuitRecord>;
  saturation: Map<string, number>;
  rejections: Map<string, number>;
};

export function createInMemoryWebhookDeliveryControlState(): InMemoryWebhookDeliveryControlState {
  return {
    leases: new Map(),
    sellerLeases: new Map(),
    probes: new Map(),
    circuits: new Map(),
    saturation: new Map(),
    rejections: new Map()
  };
}

function closedCircuit(): WebhookCircuitRecord {
  return { state: "closed", failureCount: 0, openedAt: 0, cooldownExpiresAt: 0 };
}

function cloneCircuit(circuit: WebhookCircuitRecord): WebhookCircuitRecord {
  return { ...circuit };
}

function increment(counter: Map<string, number>, key: string) {
  counter.set(key, (counter.get(key) ?? 0) + 1);
}

export function createInMemoryWebhookDeliveryControl(
  config: WebhookDeliveryConfig,
  options: {
    state?: InMemoryWebhookDeliveryControlState;
    now?: () => number;
  } = {}
): WebhookDeliveryControl {
  const state = options.state ?? createInMemoryWebhookDeliveryControlState();
  const now = options.now ?? Date.now;
  const recordSaturation = (reason: WebhookSaturationReason) => {
    if (webhookSaturationReasons.includes(reason)) increment(state.saturation, reason);
  };
  const recordRejection = (reason: WebhookRejectionReason) => {
    if (webhookRejectionReasons.includes(reason)) increment(state.rejections, reason);
  };

  const prune = (currentTime: number) => {
    for (const [jobId, lease] of state.leases) {
      if (lease.expiresAt <= currentTime) {
        state.leases.delete(jobId);
        state.sellerLeases.get(lease.sellerHash)?.delete(jobId);
        state.probes.delete(`${lease.endpointHash}:${jobId}`);
      }
    }
    for (const [sellerHash, jobs] of state.sellerLeases) {
      for (const [jobId, expiresAt] of jobs) {
        if (expiresAt <= currentTime) jobs.delete(jobId);
      }
      if (jobs.size === 0) state.sellerLeases.delete(sellerHash);
    }
    for (const [probeId, expiresAt] of state.probes) {
      if (expiresAt <= currentTime) state.probes.delete(probeId);
    }
  };

  const releaseLease = (input: WebhookDeliveryLeaseInput) => {
    const endpointHash = hashWebhookIdentifier(input.endpointId);
    const sellerHash = hashWebhookIdentifier(input.sellerId);
    state.leases.delete(input.jobId);
    state.sellerLeases.get(sellerHash)?.delete(input.jobId);
    state.probes.delete(`${endpointHash}:${input.jobId}`);
  };

  return {
    async acquire(input) {
      const currentTime = now();
      prune(currentTime);
      const endpointHash = hashWebhookIdentifier(input.endpointId);
      const sellerHash = hashWebhookIdentifier(input.sellerId);
      const circuit = cloneCircuit(state.circuits.get(endpointHash) ?? closedCircuit());
      let circuitChanged = false;

      if (circuit.state === "open") {
        if (currentTime < circuit.cooldownExpiresAt) {
          await recordSaturation("circuit_open");
          return {
            acquired: false,
            reason: "circuit_open",
            retryAfterMs: Math.max(1, circuit.cooldownExpiresAt - currentTime)
          };
        }
        circuit.state = "half_open";
        circuit.failureCount = 0;
        circuit.openedAt = 0;
        circuit.cooldownExpiresAt = 0;
        circuitChanged = true;
      }

      if (circuit.state === "half_open" && state.probes.size >= config.circuit.halfOpenMaxProbes) {
        await recordSaturation("half_open_full");
        if (circuitChanged) state.circuits.set(endpointHash, circuit);
        return { acquired: false, reason: "half_open_full", retryAfterMs: config.deferMs };
      }

      if (state.leases.size >= config.maxInFlightGlobal) {
        await recordSaturation("global_in_flight");
        if (circuitChanged) state.circuits.set(endpointHash, circuit);
        return { acquired: false, reason: "global_in_flight", retryAfterMs: config.deferMs };
      }

      const sellerJobs = state.sellerLeases.get(sellerHash);
      if ((sellerJobs?.size ?? 0) >= config.maxInFlightPerSeller) {
        await recordSaturation("per_seller_in_flight");
        if (circuitChanged) state.circuits.set(endpointHash, circuit);
        return { acquired: false, reason: "per_seller_in_flight", retryAfterMs: config.deferMs };
      }

      const expiresAt = currentTime + config.leaseTtlMs;
      state.leases.set(input.jobId, {
        endpointHash,
        sellerHash,
        circuitState: circuit.state,
        expiresAt
      });
      const jobs = sellerJobs ?? new Map<string, number>();
      jobs.set(input.jobId, expiresAt);
      state.sellerLeases.set(sellerHash, jobs);
      if (circuit.state === "half_open") {
        state.probes.set(`${endpointHash}:${input.jobId}`, expiresAt);
      }
      if (circuitChanged) state.circuits.set(endpointHash, circuit);
      return { acquired: true, circuitState: circuit.state };
    },

    async release(input) {
      releaseLease(input);
    },

    async recordResult(input) {
      const currentTime = now();
      const endpointHash = hashWebhookIdentifier(input.endpointId);
      const circuit = cloneCircuit(state.circuits.get(endpointHash) ?? closedCircuit());
      releaseLease(input);

      if (input.success) {
        state.circuits.set(endpointHash, closedCircuit());
        return;
      }

      if (!input.retryable) {
        if (circuit.state === "half_open") state.circuits.set(endpointHash, closedCircuit());
        return;
      }

      if (circuit.state === "half_open") {
        state.circuits.set(endpointHash, {
          state: "open",
          failureCount: config.circuit.failureThreshold,
          openedAt: currentTime,
          cooldownExpiresAt: currentTime + config.circuit.cooldownMs
        });
        return;
      }

      circuit.failureCount += 1;
      if (circuit.failureCount >= config.circuit.failureThreshold) {
        state.circuits.set(endpointHash, {
          state: "open",
          failureCount: circuit.failureCount,
          openedAt: currentTime,
          cooldownExpiresAt: currentTime + config.circuit.cooldownMs
        });
        return;
      }
      state.circuits.set(endpointHash, circuit);
    },

    async recordSaturation(reason) {
      recordSaturation(reason);
    },

    async recordRejection(reason) {
      recordRejection(reason);
    },

    async snapshot() {
      const currentTime = now();
      prune(currentTime);
      const sellerCounts = [...state.sellerLeases.values()].map((jobs) => jobs.size);
      const snapshot = emptyWebhookDeliveryTelemetrySnapshot();
      snapshot.inFlightGlobal = state.leases.size;
      snapshot.inFlightPerSellerMax = sellerCounts.length === 0 ? 0 : Math.max(...sellerCounts);
      snapshot.circuitStates = countWebhookCircuitStates(state.circuits.values());
      snapshot.saturation = boundedWebhookCounts(
        Object.fromEntries(state.saturation),
        webhookSaturationReasons
      );
      snapshot.rejections = boundedWebhookCounts(
        Object.fromEntries(state.rejections),
        webhookRejectionReasons
      );
      return snapshot;
    }
  };
}

const acquireScript = `
local now = tonumber(ARGV[1])
local leaseTtl = tonumber(ARGV[2])
local globalLimit = tonumber(ARGV[3])
local sellerLimit = tonumber(ARGV[4])
local cooldownMs = tonumber(ARGV[6])
local maxProbes = tonumber(ARGV[7])
local endpointHash = ARGV[8]
local sellerHash = ARGV[9]
local jobId = ARGV[10]
local deferMs = tonumber(ARGV[11])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", now)
redis.call("ZREMRANGEBYSCORE", KEYS[3], "-inf", now)
local circuit = { state = "closed", failureCount = 0, openedAt = 0, cooldownExpiresAt = 0 }
local raw = redis.call("HGET", KEYS[4], endpointHash)
if raw then circuit = cjson.decode(raw) end
local changed = false
local function saveCircuit()
  if changed then redis.call("HSET", KEYS[4], endpointHash, cjson.encode(circuit)) end
end
local function deny(reason, retryAfterMs)
  saveCircuit()
  redis.call("HINCRBY", KEYS[5], reason, 1)
  return cjson.encode({ acquired = false, reason = reason, retryAfterMs = retryAfterMs })
end
if circuit.state == "open" then
  if now < circuit.cooldownExpiresAt then
    return deny("circuit_open", math.max(1, circuit.cooldownExpiresAt - now))
  end
  circuit.state = "half_open"
  circuit.failureCount = 0
  circuit.openedAt = 0
  circuit.cooldownExpiresAt = 0
  changed = true
end
if circuit.state == "half_open" and redis.call("ZCARD", KEYS[3]) >= maxProbes then
  return deny("half_open_full", deferMs)
end
if redis.call("ZCARD", KEYS[1]) >= globalLimit then
  return deny("global_in_flight", deferMs)
end
if redis.call("ZCARD", KEYS[2]) >= sellerLimit then
  return deny("per_seller_in_flight", deferMs)
end
local expiresAt = now + leaseTtl
redis.call("ZADD", KEYS[1], expiresAt, jobId)
redis.call("ZADD", KEYS[2], expiresAt, sellerHash .. ":" .. jobId)
if circuit.state == "half_open" then
  redis.call("ZADD", KEYS[3], expiresAt, endpointHash .. ":" .. jobId)
end
saveCircuit()
redis.call("HSET", KEYS[6], "in_flight_global", redis.call("ZCARD", KEYS[1]))
return cjson.encode({ acquired = true, circuitState = circuit.state })
`;

const releaseScript = `
redis.call("ZREM", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[2] .. ":" .. ARGV[1])
redis.call("ZREM", KEYS[3], ARGV[3] .. ":" .. ARGV[1])
redis.call("HSET", KEYS[4], "in_flight_global", redis.call("ZCARD", KEYS[1]))
return 1
`;

const recordResultScript = `
local now = tonumber(ARGV[4])
local threshold = tonumber(ARGV[5])
local cooldownMs = tonumber(ARGV[6])
redis.call("ZREM", KEYS[1], ARGV[1])
redis.call("ZREM", KEYS[2], ARGV[2] .. ":" .. ARGV[1])
redis.call("ZREM", KEYS[3], ARGV[3] .. ":" .. ARGV[1])
redis.call("HSET", KEYS[5], "in_flight_global", redis.call("ZCARD", KEYS[1]))
local circuit = { state = "closed", failureCount = 0, openedAt = 0, cooldownExpiresAt = 0 }
local raw = redis.call("HGET", KEYS[4], ARGV[3])
if raw then circuit = cjson.decode(raw) end
if ARGV[7] == "1" then
  circuit = { state = "closed", failureCount = 0, openedAt = 0, cooldownExpiresAt = 0 }
elseif ARGV[8] == "1" then
  if circuit.state == "half_open" then
    circuit = { state = "open", failureCount = threshold, openedAt = now, cooldownExpiresAt = now + cooldownMs }
  elseif circuit.state == "closed" then
    circuit.failureCount = circuit.failureCount + 1
    if circuit.failureCount >= threshold then
      circuit.state = "open"
      circuit.openedAt = now
      circuit.cooldownExpiresAt = now + cooldownMs
    end
  end
elseif circuit.state == "half_open" then
  circuit = { state = "closed", failureCount = 0, openedAt = 0, cooldownExpiresAt = 0 }
end
redis.call("HSET", KEYS[4], ARGV[3], cjson.encode(circuit))
return cjson.encode({ circuitState = circuit.state })
`;

function parseEvalResult(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  const parsed: unknown = JSON.parse(value);
  return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function boundedReason<T extends string>(value: unknown, allowed: readonly T[]): T {
  return typeof value === "string" && allowed.includes(value as T)
    ? (value as T)
    : (allowed[0] as T);
}

function retryAfterMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : Math.max(1, fallback);
}

export function createRedisWebhookDeliveryControl(
  redis: Redis,
  config: WebhookDeliveryConfig,
  options: { now?: () => number } = {}
): WebhookDeliveryControl {
  const now = options.now ?? Date.now;

  return {
    async acquire(input) {
      const sellerHash = hashWebhookIdentifier(input.sellerId);
      const result = parseEvalResult(
        await redis.eval(
          acquireScript,
          6,
          webhookControlKeys.globalInFlight,
          webhookControlKeys.sellerInFlight(sellerHash),
          webhookControlKeys.probes,
          webhookControlKeys.circuits,
          webhookControlKeys.saturation,
          webhookControlKeys.telemetry,
          String(now()),
          String(config.leaseTtlMs),
          String(config.maxInFlightGlobal),
          String(config.maxInFlightPerSeller),
          String(config.circuit.failureThreshold),
          String(config.circuit.cooldownMs),
          String(config.circuit.halfOpenMaxProbes),
          hashWebhookIdentifier(input.endpointId),
          sellerHash,
          input.jobId,
          String(config.deferMs)
        )
      );
      if (result.acquired === true) {
        return {
          acquired: true,
          circuitState: boundedReason(result.circuitState, ["closed", "open", "half_open"] as const)
        };
      }
      return {
        acquired: false,
        reason: boundedReason(result.reason, webhookSaturationReasons),
        retryAfterMs: retryAfterMs(result.retryAfterMs, config.deferMs)
      };
    },

    async release(input) {
      await redis.eval(
        releaseScript,
        4,
        webhookControlKeys.globalInFlight,
        webhookControlKeys.sellerInFlight(hashWebhookIdentifier(input.sellerId)),
        webhookControlKeys.probes,
        webhookControlKeys.telemetry,
        input.jobId,
        hashWebhookIdentifier(input.sellerId),
        hashWebhookIdentifier(input.endpointId)
      );
    },

    async recordResult(input) {
      await redis.eval(
        recordResultScript,
        5,
        webhookControlKeys.globalInFlight,
        webhookControlKeys.sellerInFlight(hashWebhookIdentifier(input.sellerId)),
        webhookControlKeys.probes,
        webhookControlKeys.circuits,
        webhookControlKeys.telemetry,
        input.jobId,
        hashWebhookIdentifier(input.sellerId),
        hashWebhookIdentifier(input.endpointId),
        String(now()),
        String(config.circuit.failureThreshold),
        String(config.circuit.cooldownMs),
        input.success ? "1" : "0",
        input.retryable ? "1" : "0"
      );
    },

    async recordSaturation(reason) {
      if (webhookSaturationReasons.includes(reason)) {
        await redis.hincrby(webhookControlKeys.saturation, reason, 1);
      }
    },

    async recordRejection(reason) {
      if (webhookRejectionReasons.includes(reason)) {
        await redis.hincrby(webhookControlKeys.rejections, reason, 1);
      }
    },

    async snapshot() {
      const [global, telemetry, circuits, saturation, rejections] = await Promise.all([
        redis.zcard(webhookControlKeys.globalInFlight),
        redis.hgetall(webhookControlKeys.telemetry),
        redis.hgetall(webhookControlKeys.circuits),
        redis.hgetall(webhookControlKeys.saturation),
        redis.hgetall(webhookControlKeys.rejections)
      ]);
      const snapshot = emptyWebhookDeliveryTelemetrySnapshot();
      const recordedGlobal = Number(telemetry.in_flight_global);
      snapshot.inFlightGlobal = Number.isFinite(recordedGlobal)
        ? Math.max(0, recordedGlobal)
        : Math.max(0, global);
      const sellerKeys: string[] = [];
      let cursor = "0";
      do {
        const [nextCursor, keys] = await redis.scan(
          cursor,
          "MATCH",
          `${webhookControlKeyPrefix}:inflight:seller:*`,
          "COUNT",
          "100"
        );
        cursor = nextCursor;
        sellerKeys.push(...keys);
      } while (cursor !== "0");
      const sellerCounts =
        sellerKeys.length === 0
          ? [0]
          : await Promise.all(sellerKeys.map((key) => redis.zcard(key)));
      snapshot.inFlightPerSellerMax = Math.max(...sellerCounts);
      snapshot.circuitStates = countWebhookCircuitStates(
        Object.values(circuits)
          .map((value) => parseWebhookCircuitRecord(value))
          .filter((record): record is WebhookCircuitRecord => record !== undefined)
      );
      snapshot.saturation = boundedWebhookCounts(saturation, webhookSaturationReasons);
      snapshot.rejections = boundedWebhookCounts(rejections, webhookRejectionReasons);
      return snapshot;
    }
  };
}
