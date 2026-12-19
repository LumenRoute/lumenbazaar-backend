export function shutdownDeadlineMs(value = process.env.SHUTDOWN_TIMEOUT_MS): number {
  if (value === undefined || value.trim() === "") return 30_000;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 300_000 ? parsed : 30_000;
}

export function installGracefulShutdown(
  service: string,
  close: () => Promise<unknown>,
  timeoutMs = shutdownDeadlineMs()
) {
  let stopping = false;
  const report = (status: string) => console.log(JSON.stringify({ service, shutdown: status }));
  const shutdown = () => {
    if (stopping) {
      report("forced");
      process.exit(1);
    }
    stopping = true;
    report("draining");
    const deadline = setTimeout(() => {
      report("deadline_exceeded");
      process.exit(1);
    }, timeoutMs);
    void Promise.resolve().then(close).then(
      () => {
        clearTimeout(deadline);
        report("complete");
        process.exitCode = 0;
      },
      () => {
        clearTimeout(deadline);
        report("failed");
        process.exit(1);
      }
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}
