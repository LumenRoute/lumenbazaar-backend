import { PrismaClient } from "@prisma/client";
import { type Job } from "bullmq";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { receiptEvidenceHash } from "@lumenbazaar/stellar-payments";
import { resetPaymentEvidence } from "@lumenbazaar/testkit";

import {
  handleReceiptFinalizer,
  type ReceiptFinalizerJobData
} from "./workers/receiptFinalizer.js";

const databaseUrl = process.env.PAYMENT_PERSISTENCE_TEST_DATABASE_URL;
const describePostgres = databaseUrl === undefined ? describe.skip : describe;

describePostgres("receipt finalizer persistence", () => {
  const client = new PrismaClient({
    datasources: { db: { url: databaseUrl ?? "postgresql://integration-test-is-disabled" } }
  });

  beforeEach(async () => {
    await resetPaymentEvidence(client);
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  it("finalizes a failed receipt once and then leaves it locked", async () => {
    const facts = {
      correlationId: "corr_finalizer",
      network: "stellar:testnet",
      assetCode: "USDC",
      assetIssuer: "GISSUER",
      amount: "0.0500000"
    };
    const attempt = await client.paymentAttempt.create({
      data: {
        ...facts,
        paymentHash: "finalizer_hash",
        idempotencyKey: "finalizer_key",
        payTo: "GPAYTO",
        status: "confirmed"
      }
    });
    const settlement = await client.settlement.create({
      data: {
        ...facts,
        paymentAttemptId: attempt.id,
        status: "confirmed",
        transactionHash: "tx_finalizer",
        ledger: 77,
        settledAt: new Date()
      }
    });
    const receipt = await client.receipt.create({
      data: {
        ...facts,
        paymentAttemptId: attempt.id,
        status: "failed",
        failureCode: "SETTLEMENT_FAILED",
        evidenceHash: "hash_before_confirmation"
      }
    });
    const job = {
      data: { action: "retry_failed" },
      log: vi.fn(async () => 1)
    } as unknown as Job<ReceiptFinalizerJobData>;

    await handleReceiptFinalizer(job, { db: client });
    const finalized = await client.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    await handleReceiptFinalizer(job, { db: client });

    expect(finalized).toMatchObject({
      status: "finalized",
      transactionHash: "tx_finalizer",
      ledger: 77,
      failureCode: null,
      evidenceHash: receiptEvidenceHash(attempt, {
        ...settlement,
        amount: settlement.amount.toString()
      })
    });
    await expect(client.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).resolves.toEqual(
      finalized
    );
    await expect(
      client.receipt.update({ where: { id: receipt.id }, data: { ledger: 78 } })
    ).rejects.toThrow(/immutable payment evidence/u);
  });
});
