import { createHash } from "node:crypto";

export const webhookCircuitStates = ["closed", "open", "half_open"] as const;
export type WebhookCircuitState = (typeof webhookCircuitStates)[number];

export const webhookSaturationReasons = [
  "global_in_flight",
  "per_seller_in_flight",
  "circuit_open",
  "half_open_full",
  "queue_depth"
] as const;
export type WebhookSaturationReason = (typeof webhookSaturationReasons)[number];

export const webhookRejectionReasons = [
  "invalid_payload",
  "seller_suspended",
  "ssrf_blocked",
  "payload_too_large",
  "permanent_failure",
  "max_attempts_exhausted"
] as const;
export type WebhookRejectionReason = (typeof webhookRejectionReasons)[number];

export const webhookControlKeyPrefix = "lumenbazaar:webhook:control";

export const webhookControlKeys = {
  globalInFlight: `${webhookControlKeyPrefix}:inflight:global`,
  sellerInFlight: (sellerHash: string) =>
    `${webhookControlKeyPrefix}:inflight:seller:${sellerHash}`,
  probes: `${webhookControlKeyPrefix}:probes`,
  circuits: `${webhookControlKeyPrefix}:circuits`,
  saturation: `${webhookControlKeyPrefix}:telemetry:saturation`,
  rejections: `${webhookControlKeyPrefix}:telemetry:rejections`,
  telemetry: `${webhookControlKeyPrefix}:telemetry:snapshot`
};

export type WebhookCircuitRecord = {
  state: WebhookCircuitState;
  failureCount: number;
  openedAt: number;
  cooldownExpiresAt: number;
};

export type WebhookDeliveryTelemetrySnapshot = {
  inFlightGlobal: number;
  inFlightPerSellerMax: number;
  circuitStates: Record<WebhookCircuitState, number>;
  saturation: Partial<Record<WebhookSaturationReason, number>>;
  rejections: Partial<Record<WebhookRejectionReason, number>>;
};

export function hashWebhookIdentifier(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function emptyWebhookDeliveryTelemetrySnapshot(): WebhookDeliveryTelemetrySnapshot {
  return {
    inFlightGlobal: 0,
    inFlightPerSellerMax: 0,
    circuitStates: { closed: 0, open: 0, half_open: 0 },
    saturation: {},
    rejections: {}
  };
}

export function parseWebhookCircuitRecord(value: string): WebhookCircuitRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const candidate = parsed as Record<string, unknown>;
    if (!webhookCircuitStates.includes(candidate.state as WebhookCircuitState)) return undefined;
    if (!isFiniteNumber(candidate.failureCount)) return undefined;
    if (!isFiniteNumber(candidate.openedAt)) return undefined;
    if (!isFiniteNumber(candidate.cooldownExpiresAt)) return undefined;
    return {
      state: candidate.state as WebhookCircuitState,
      failureCount: Math.max(0, candidate.failureCount),
      openedAt: candidate.openedAt,
      cooldownExpiresAt: candidate.cooldownExpiresAt
    };
  } catch {
    return undefined;
  }
}

export function countWebhookCircuitStates(
  records: Iterable<WebhookCircuitRecord>
): Record<WebhookCircuitState, number> {
  const counts: Record<WebhookCircuitState, number> = { closed: 0, open: 0, half_open: 0 };
  for (const record of records) counts[record.state] += 1;
  return counts;
}

export function boundedWebhookCounts<T extends string>(
  values: Record<string, string | number>,
  allowed: readonly T[]
): Partial<Record<T, number>> {
  const result: Partial<Record<T, number>> = {};
  for (const key of allowed) {
    const count = Number(values[key]);
    if (Number.isFinite(count) && count >= 0) result[key] = count;
  }
  return result;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
