import { afterEach, describe, expect, it, vi } from "vitest";
import { StellarRequestTimeoutError, stellarRequestTimeouts, withStellarDeadline } from "./requestDeadline.js";

describe("Stellar request deadlines", () => {
  afterEach(() => vi.useRealTimers());

  it("returns completed requests and removes the timer", async () => {
    vi.useFakeTimers();
    await expect(withStellarDeadline("health", async () => "ok")).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts stalled requests and rejects late results", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let finish: ((value: string) => void) | undefined;
    const request = withStellarDeadline("transactionStatus", (current) => {
      signal = current;
      return new Promise<string>((resolve) => { finish = resolve; });
    });
    const rejected = expect(request).rejects.toBeInstanceOf(StellarRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(stellarRequestTimeouts.transactionStatus);
    await rejected;
    expect(signal?.aborted).toBe(true);
    finish?.("late");
  });
});
