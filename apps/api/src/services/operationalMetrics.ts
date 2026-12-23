import { Queue } from "bullmq";
import { Redis } from "ioredis";

import {
  boundedWebhookCounts,
  countWebhookCircuitStates,
  emptyWebhookDeliveryTelemetrySnapshot,
  parseWebhookCircuitRecord,
  type AppConfig,
  type WebhookCircuitRecord,
  type WebhookDeliveryTelemetrySnapshot,
  webhookControlKeyPrefix,
  webhookControlKeys,
  webhookRejectionReasons,
  webhookSaturationReasons
} from "@lumenbazaar/shared";
import { createPrismaClientForWorkload, type AppConfig } from "@lumenbazaar/shared";

import { knownQueues, type MetricsService } from "./metrics.js";

export type OperationalMetricsRefresher = {
  close: () => Promise<void>;
  refresh: () => Promise<void>;
};

export function createOperationalMetricsRefresher(
  config: AppConfig,
  metrics: MetricsService
): OperationalMetricsRefresher {
  if (
    process.env.VITEST !== undefined ||
    process.env.NODE_ENV === "test" ||
    config.nodeEnv !== "production" ||
    config.lumenEnv === "local"
  ) {
    return { close: async () => undefined, refresh: async () => undefined };
  }

  const db = createPrismaClientForWorkload(config.databaseUrl, config, "maintenance");
  const redis = new Redis(config.redisUrl, {
    connectTimeout: 5_000,
    enableOfflineQueue: false,
    lazyConnect: true,
    maxRetriesPerRequest: null
  });
  const queues = knownQueues.map((name) => new Queue(name, { connection: redis }));

  const readWebhookDeliveryTelemetry = async (): Promise<WebhookDeliveryTelemetrySnapshot> => {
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
      sellerKeys.length === 0 ? [0] : await Promise.all(sellerKeys.map((key) => redis.zcard(key)));
    snapshot.inFlightPerSellerMax = Math.max(...sellerCounts);
    snapshot.circuitStates = countWebhookCircuitStates(
      Object.values(circuits)
        .map((value) => parseWebhookCircuitRecord(value))
        .filter((record): record is WebhookCircuitRecord => record !== undefined)
    );
    snapshot.saturation = boundedWebhookCounts(saturation, webhookSaturationReasons);
    snapshot.rejections = boundedWebhookCounts(rejections, webhookRejectionReasons);
    return snapshot;
  };

  return {
    async refresh() {
      try {
        const threshold = new Date(Date.now() - 5 * 60_000);
        const [stuck, review] = await Promise.all([
          db.settlement.groupBy({
            by: ["network"],
            where: { reconciliationState: "pending", createdAt: { lt: threshold } },
            _count: { _all: true }
          }),
          db.settlement.groupBy({
            by: ["network"],
            where: { reconciliationState: "needs_review" },
            _count: { _all: true }
          })
        ]);
        for (const network of ["stellar:testnet", "stellar:pubnet"]) {
          metrics.setStuckSettlements(
            network,
            stuck.find((row) => row.network === network)?._count._all ?? 0
          );
          metrics.setReconciliationBacklog(
            network,
            review.find((row) => row.network === network)?._count._all ?? 0
          );
        }
        metrics.setDependencyStatus("postgres", true);
      } catch {
        metrics.setDependencyStatus("postgres", false);
      }

      try {
        if (redis.status === "wait") await redis.connect();
        await Promise.all(
          queues.map(async (queue) => {
            const counts = await queue.getJobCounts("active", "delayed", "waiting");
            metrics.setQueueDepth(
              queue.name,
              (counts.active ?? 0) + (counts.delayed ?? 0) + (counts.waiting ?? 0)
            );
          })
        );
        metrics.setWebhookDeliveryTelemetry?.(await readWebhookDeliveryTelemetry());
        metrics.setDependencyStatus("redis", true);
      } catch {
        metrics.setDependencyStatus("redis", false);
      }
    },
    async close() {
      await Promise.all(queues.map((queue) => queue.close()));
      if (redis.status !== "end") redis.disconnect();
      await db.$disconnect();
    }
  };
}
