import { afterEach, describe, expect, it, vi } from "vitest";
import { installGracefulShutdown, shutdownDeadlineMs } from "./gracefulShutdown.js";

describe("graceful shutdown", () => {
  const disposers: Array<() => void> = [];
  const originalExitCode = process.exitCode;
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("uses a bounded configured deadline", () => {
    expect(shutdownDeadlineMs("250")).toBe(250);
    expect(shutdownDeadlineMs("-1")).toBe(30_000);
    expect(shutdownDeadlineMs("999999")).toBe(30_000);
  });

  it("drains once and clears the deadline after success", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const close = vi.fn(async () => {});
    disposers.push(installGracefulShutdown("test", close, 100));
    process.emit("SIGTERM");
    await vi.runAllTimersAsync();
    expect(close).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("forces exit when draining exceeds the deadline", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    disposers.push(installGracefulShutdown("test", () => new Promise(() => {}), 100));
    process.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
