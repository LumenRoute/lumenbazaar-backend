import { type Prisma, type PrismaClient } from "@prisma/client";
import { type Job } from "bullmq";

import { getPrismaClient, redactSensitiveText } from "@lumenbazaar/shared";
import { receiptEvidenceHash } from "@lumenbazaar/stellar-payments";

export type ReceiptFinalizerJobData = {
  action: "finalize_pending" | "finalize_by_settlement" | "retry_failed";
  settlementId?: string;
  maxAge?: number;
};

const withSettlement = {
  paymentAttempt: { include: { settlement: true } }
} satisfies Prisma.ReceiptInclude;

type ReceiptWithSettlement = Prisma.ReceiptGetPayload<{ include: typeof withSettlement }>;

/**
 * Receipt Finalizer Worker
 * Finalizes receipts based on settlement and payment confirmation status
 */
export async function handleReceiptFinalizer(
  job: Job<ReceiptFinalizerJobData>,
  dependencies: { db?: PrismaClient } = {}
) {
  const { action, settlementId, maxAge = 3600000 } = job.data; // Default 1 hour

  try {
    const db = dependencies.db ?? getPrismaClient();

    if (action === "finalize_pending") {
      job.log("Processing pending receipts");

      // Find all pending receipts with confirmed settlements
      const receipts = await db.receipt.findMany({
        where: {
          status: "pending"
        },
        include: withSettlement,
        take: 100
      });

      let finalizedCount = 0;
      for (const receipt of receipts) {
        try {
          if (await finalizeReceipt(db, job, receipt)) {
            finalizedCount++;
          }
        } catch (err) {
          const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
          job.log(`Failed to finalize receipt ${receipt.id}: ${errorMsg}`);
        }
      }

      job.log(`Finalized ${finalizedCount} receipts`);
    } else if (action === "finalize_by_settlement") {
      job.log(`Finalizing receipts for settlement ${settlementId}`);

      // Find settlement and its associated receipt
      if (settlementId) {
        const settlement = await db.settlement.findUnique({
          where: { id: settlementId }
        });

        if (!settlement) {
          throw new Error(`Settlement not found: ${settlementId}`);
        }

        const receipt = await db.receipt.findUnique({
          where: { paymentAttemptId: settlement.paymentAttemptId },
          include: withSettlement
        });

        if (receipt && receipt.status !== "finalized") {
          await finalizeReceipt(db, job, receipt);
        }
      }
    } else if (action === "retry_failed") {
      job.log("Retrying failed receipts");

      // Find failed receipts that might now be resolved
      const failedReceipts = await db.receipt.findMany({
        where: {
          status: "failed"
        },
        include: withSettlement,
        take: 50
      });

      let retriedCount = 0;
      const now = new Date().getTime();

      for (const receipt of failedReceipts) {
        try {
          // Only retry if created within maxAge
          const receiptAge = now - new Date(receipt.createdAt).getTime();
          if (receiptAge > maxAge) {
            job.log(`Receipt ${receipt.id} too old to retry, skipping`);
            continue;
          }

          if (await finalizeReceipt(db, job, receipt)) {
            retriedCount++;
          }
        } catch (err) {
          const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
          job.log(`Failed to retry receipt ${receipt.id}: ${errorMsg}`);
        }
      }

      job.log(`Retried ${retriedCount} failed receipts`);
    }
  } catch (err) {
    const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
    job.log(`Receipt finalizer job failed: ${errorMsg}`);
    throw err;
  }
}

/**
 * Finalizes one receipt from its confirmed settlement. Finalized rows are
 * immutable in the database, so this write must be complete and correct: the
 * chain evidence and its hash are set together, and a receipt that is missing
 * evidence or disagrees with its settlement is left untouched.
 */
async function finalizeReceipt(
  db: PrismaClient,
  job: Job<ReceiptFinalizerJobData>,
  receipt: ReceiptWithSettlement
): Promise<boolean> {
  const { settlement, ...attempt } = receipt.paymentAttempt;
  if (settlement === null || settlement.status !== "confirmed") {
    return false;
  }

  if (
    settlement.transactionHash === null ||
    settlement.ledger === null ||
    settlement.settledAt === null
  ) {
    job.log(`Receipt ${receipt.id} not finalized: settlement evidence is incomplete`);
    return false;
  }

  if (
    receipt.network !== settlement.network ||
    receipt.assetCode !== settlement.assetCode ||
    receipt.assetIssuer !== settlement.assetIssuer ||
    !receipt.amount.equals(settlement.amount)
  ) {
    job.log(`Receipt ${receipt.id} not finalized: it contradicts settlement ${settlement.id}`);
    return false;
  }

  // Claim on the status that was read, so a concurrent finalization wins once.
  const { count } = await db.receipt.updateMany({
    where: { id: receipt.id, status: receipt.status },
    data: {
      status: "finalized",
      transactionHash: settlement.transactionHash,
      ledger: settlement.ledger,
      settledAt: settlement.settledAt,
      failureCode: null,
      failureReason: null,
      evidenceHash: receiptEvidenceHash(attempt, {
        ...settlement,
        amount: settlement.amount.toString()
      })
    }
  });
  if (count === 0) {
    return false;
  }

  job.log(`Finalized receipt ${receipt.id} from settlement ${settlement.id}`);
  return true;
}
