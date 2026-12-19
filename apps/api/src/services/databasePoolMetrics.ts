const metrics = {
  prisma_pool_connections_busy: ["lumenbazaar_db_pool_connections_active", "gauge", "Active pool connections."],
  prisma_pool_connections_idle: ["lumenbazaar_db_pool_connections_idle", "gauge", "Idle pool connections."],
  prisma_client_queries_wait: ["lumenbazaar_db_pool_waiting_queries", "gauge", "Queries waiting for a pool connection."],
  prisma_client_queries_wait_histogram_ms: [
    "lumenbazaar_db_pool_wait_milliseconds", "histogram", "Time spent waiting for a pool connection in milliseconds."
  ]
} as const;

export function formatDatabasePoolMetrics(input: string): string {
  const lines: string[] = [];
  for (const [source, [name, type, help]] of Object.entries(metrics)) {
    const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const suffix = type === "histogram"
      ? "(?:_bucket\\{le=\"(?:[0-9.+-]+|\\+Inf)\"\\}|_sum|_count)"
      : "";
    const pattern = new RegExp(`^${escaped}(${suffix})\\s+([-+0-9.eE]+)$`);
    const samples = input.split("\n").flatMap((line) => {
      const match = pattern.exec(line.trim());
      return match ? [`${name}${match[1]} ${match[2]}`] : [];
    });
    if (samples.length > 0) lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
