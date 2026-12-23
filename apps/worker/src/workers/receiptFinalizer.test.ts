import { Prisma, type PrismaClient } from "@prisma/client";
import { type Job } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { receiptEvidenceHash } from "@lumenbazaar/stellar-payments";

import { handleReceiptFinalizer, type ReceiptFinalizerJobData } from "./receiptFinalizer.js";

const settledAt = new Date("2026-01-01T00:00:00Z");

describe("receipt finalizer", () => {
  it.each(["finalize_pending", "finalize_by_settlement", "retry_failed"] as const)(
    "%s writes complete evidence and a matching hash in one update",
    async (action) => {
      const status = action === "retry_failed" ? "failed" : "pending";
      const { db, updateMany } = mockDb(receiptRow({ status }));

      await handleReceiptFinalizer(testJob(action), { db });

      expect(updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: "receipt_1", status },
        data: {
          status: "finalized",
          transactionHash: "tx_1",
          ledger: 42,
          settledAt,
          failureCode: null,
          failureReason: null,
          evidenceHash: receiptEvidenceHash(
            { id: "attempt_1", paymentHash: "payment_hash_1" },
            {
              transactionHash: "tx_1",
              ledger: 42,
              network: "stellar:testnet",
              amount: "0.05",
              assetIssuer: "GISSUER"
            }
          )
        }
      });
    }
  );

  it.each([
    ["the settlement is not confirmed", { settlement: { status: "submitted" } }],
    ["the transaction hash is missing", { settlement: { transactionHash: null } }],
    ["the ledger is missing", { settlement: { ledger: null } }],
    ["the amounts disagree", { settlement: { amount: new Prisma.Decimal("9") } }],
    ["the assets disagree", { settlement: { assetIssuer: "GOTHER" } }],
    ["the networks disagree", { settlement: { network: "stellar:mainnet" } }]
  ])("leaves the receipt untouched when %s", async (_reason, overrides) => {
    const { db, updateMany } = mockDb(receiptRow(overrides));

    await handleReceiptFinalizer(testJob("finalize_pending"), { db });

    expect(updateMany).not.toHaveBeenCalled();
  });

  it("does not touch a receipt that is already finalized", async () => {
    const { db, updateMany } = mockDb(receiptRow({ status: "finalized" }));

    await handleReceiptFinalizer(testJob("finalize_by_settlement"), { db });

    expect(updateMany).not.toHaveBeenCalled();
  });
});

function receiptRow(overrides: { status?: string; settlement?: Record<string, unknown> }) {
  const facts = { network: "stellar:testnet", assetCode: "USDC", assetIssuer: "GISSUER" };
  return {
    id: "receipt_1",
    ...facts,
    amount: new Prisma.Decimal("0.0500000"),
    status: overrides.status ?? "pending",
    createdAt: new Date(),
    paymentAttempt: {
      id: "attempt_1",
      paymentHash: "payment_hash_1",
      settlement: {
        id: "settlement_1",
        paymentAttemptId: "attempt_1",
        ...facts,
        amount: new Prisma.Decimal("0.0500000"),
        status: "confirmed",
        transactionHash: "tx_1",
        ledger: 42,
        settledAt,
        ...overrides.settlement
      }
    }
  };
}

function mockDb(receipt: ReturnType<typeof receiptRow>) {
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const db = {
    receipt: {
      findMany: vi.fn(async () => [receipt]),
      findUnique: vi.fn(async () => receipt),
      updateMany
    },
    settlement: { findUnique: vi.fn(async () => receipt.paymentAttempt.settlement) }
  } as unknown as PrismaClient;
  return { db, updateMany };
}

function testJob(action: ReceiptFinalizerJobData["action"]) {
  return {
    data: { action, settlementId: "settlement_1" },
    log: vi.fn(async () => 1)
  } as unknown as Job<ReceiptFinalizerJobData>;
}
