import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { resetPaymentEvidence } from "@lumenbazaar/testkit";

import { PrismaReceiptCorrectionStore } from "./prismaReceiptCorrectionStore.js";

const databaseUrl = process.env.PAYMENT_PERSISTENCE_TEST_DATABASE_URL;
const describePostgres = databaseUrl === undefined ? describe.skip : describe;
const actor = { actorId: "operator_1", actorType: "system" } as const;

describePostgres("PrismaReceiptCorrectionStore", () => {
  const client = new PrismaClient({
    datasources: { db: { url: databaseUrl ?? "postgresql://integration-test-is-disabled" } }
  });
  const store = new PrismaReceiptCorrectionStore(client);
  let sellerA: string;
  let sellerB: string;

  beforeEach(async () => {
    await resetPaymentEvidence(client);
    sellerA = await upsertSeller("a");
    sellerB = await upsertSeller("b");
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  it("appends auditable revisions and leaves the receipt untouched", async () => {
    const receipt = await seedReceipt("finalized");

    const first = await store.recordCorrection({
      receiptId: receipt.id,
      changes: { sellerId: sellerB },
      reasonCode: "seller_migrated",
      reasonNote: "Seller account merged",
      actor,
      correlationId: "corr_fix_1"
    });
    await store.recordCorrection({
      receiptId: receipt.id,
      changes: { sellerId: null },
      reasonCode: "attribution_removed",
      actor
    });

    expect(first).toMatchObject({
      revision: 1,
      sellerId: sellerB,
      evidenceHash: receipt.evidenceHash,
      reasonCode: "seller_migrated",
      reasonNote: "Seller account merged",
      actorId: "operator_1",
      correlationId: "corr_fix_1"
    });
    await expect(store.listCorrections(receipt.id)).resolves.toMatchObject([
      { revision: 1, sellerId: sellerB },
      { revision: 2, sellerId: null }
    ]);
    await expect(store.getCurrentAttribution(receipt.id)).resolves.toEqual({
      resourceId: null,
      sellerId: null,
      revision: 2
    });
    await expect(client.receipt.findUniqueOrThrow({ where: { id: receipt.id } })).resolves.toEqual(
      receipt
    );
  });

  it("reports the original attribution when nothing was corrected", async () => {
    const receipt = await seedReceipt("finalized");
    await expect(store.getCurrentAttribution(receipt.id)).resolves.toEqual({
      resourceId: null,
      sellerId: sellerA,
      revision: 0
    });
  });

  it("rejects corrections that are not allowed", async () => {
    const pending = await seedReceipt("pending");
    const finalized = await seedReceipt("finalized");
    const correct = async (receiptId: string, sellerId: string, reasonCode = "seller_migrated") =>
      store.recordCorrection({ receiptId, changes: { sellerId }, reasonCode, actor });

    await expect(correct(pending.id, sellerB)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(correct(finalized.id, sellerA)).rejects.toMatchObject({
      code: "VALIDATION_FAILED"
    });
    await expect(correct(finalized.id, "seller_unknown")).rejects.toMatchObject({
      code: "VALIDATION_FAILED"
    });
    await expect(correct(finalized.id, sellerB, "Free text!")).rejects.toMatchObject({
      code: "VALIDATION_FAILED"
    });
    await expect(correct("receipt_unknown", sellerB)).rejects.toMatchObject({
      code: "RESOURCE_NOT_FOUND"
    });
    await expect(client.receiptCorrection.count()).resolves.toBe(0);
  });

  it("keeps a gapless history when corrections race", async () => {
    const receipt = await seedReceipt("finalized");
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, async () =>
        store.recordCorrection({
          receiptId: receipt.id,
          changes: { sellerId: sellerB },
          reasonCode: "seller_migrated",
          actor
        })
      )
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(store.listCorrections(receipt.id)).resolves.toMatchObject([{ revision: 1 }]);
  });

  async function upsertSeller(name: string) {
    const walletAddress = `G_CORRECTION_TEST_${name}`;
    const seller = await client.seller.upsert({
      where: { walletAddress },
      create: { displayName: name, walletAddress, domain: "example.com" },
      update: {}
    });
    return seller.id;
  }

  async function seedReceipt(status: "pending" | "finalized") {
    const facts = {
      correlationId: `corr_${status}`,
      network: "stellar:testnet",
      assetCode: "USDC",
      assetIssuer: "GISSUER",
      amount: "1",
      sellerId: sellerA
    };
    const attempt = await client.paymentAttempt.create({
      data: {
        ...facts,
        paymentHash: `correction_${status}`,
        idempotencyKey: `correction_${status}`,
        payTo: "GPAYTO"
      }
    });
    return client.receipt.create({
      data: {
        ...facts,
        paymentAttemptId: attempt.id,
        transactionHash: `tx_${status}`,
        ledger: 10,
        status,
        settledAt: new Date(),
        evidenceHash: `evidence_${status}`
      }
    });
  }
});
