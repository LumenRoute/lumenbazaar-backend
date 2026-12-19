import { describe, expect, it } from "vitest";
import { formatDatabasePoolMetrics } from "./databasePoolMetrics.js";

describe("database pool metrics", () => {
  it("exports active, idle, waiting and wait histogram samples", () => {
    const result = formatDatabasePoolMetrics([
      "prisma_pool_connections_busy 3",
      "prisma_pool_connections_idle 2",
      "prisma_client_queries_wait 1",
      'prisma_client_queries_wait_histogram_ms_bucket{le="5"} 4',
      'prisma_client_queries_wait_histogram_ms_bucket{le="+Inf"} 5',
      "prisma_client_queries_wait_histogram_ms_sum 12.5",
      "prisma_client_queries_wait_histogram_ms_count 5"
    ].join("\n"));
    expect(result).toContain("lumenbazaar_db_pool_connections_active 3");
    expect(result).toContain("lumenbazaar_db_pool_connections_idle 2");
    expect(result).toContain("lumenbazaar_db_pool_waiting_queries 1");
    expect(result).toContain('lumenbazaar_db_pool_wait_milliseconds_bucket{le="+Inf"} 5');
    expect(result).toContain("lumenbazaar_db_pool_wait_milliseconds_sum 12.5");
  });

  it("ignores other metrics and unexpected labels", () => {
    expect(formatDatabasePoolMetrics([
      'prisma_pool_connections_busy{tenant="example"} 1',
      'prisma_client_queries_wait_histogram_ms_bucket{le="5",tenant="example"} 2',
      'other_metric 7'
    ].join("\n"))).toBe("");
  });
});
