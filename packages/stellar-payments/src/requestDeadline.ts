export const stellarRequestTimeouts = {
  health: 3_000,
  transactionStatus: 5_000,
  feeQuote: 5_000,
  finality: 5_000,
  history: 5_000
} as const;

export type StellarRequestOperation = keyof typeof stellarRequestTimeouts;

export class StellarRequestTimeoutError extends Error {
  readonly name = "TimeoutError";
  constructor(readonly operation: StellarRequestOperation) {
    super(`Stellar ${operation} request timed out.`);
  }
}

export async function withStellarDeadline<T>(
  operation: StellarRequestOperation,
  request: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new StellarRequestTimeoutError(operation);
      controller.abort(error);
      reject(error);
    }, stellarRequestTimeouts[operation]);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => request(controller.signal)), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
