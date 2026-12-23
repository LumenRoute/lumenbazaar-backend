import { Prisma, type PrismaClient } from "@prisma/client";

import {
  createCorrelationId,
  getCorrelationId,
  LumenError,
  redactSensitiveText
} from "@lumenbazaar/shared";

const maxReasonNoteLength = 500;
const reasonCodePattern = /^[a-z][a-z0-9_]{0,63}$/u;

/**
 * The only receipt metadata that may be corrected after finalization.
 * Amount, asset, network, transaction hash, and ledger are settlement facts
 * and have no correction path.
 */
export type ReceiptAttribution = {
  resourceId: string | null;
  sellerId: string | null;
};

export type ReceiptCorrection = ReceiptAttribution & {
  id: string;
  receiptId: string;
  revision: number;
  evidenceHash: string;
  reasonCode: string;
  reasonNote: string | null;
  actorId: string;
  actorType: string;
  correlationId: string;
  createdAt: string;
};

export type RecordReceiptCorrectionInput = {
  receiptId: string;
  /** Omitted fields keep their current value. */
  changes: Partial<ReceiptAttribution>;
  reasonCode: string;
  reasonNote?: string;
  actor: { actorId: string; actorType: "seller" | "system" };
  correlationId?: string;
};

type CorrectionDatabaseClient = Pick<PrismaClient, "receipt" | "receiptCorrection">;

/**
 * Appends attribution corrections next to a finalized receipt. The receipt row
 * is never written: the highest revision is the current attribution and every
 * earlier state stays readable.
 *
 * Callers are responsible for authorizing the actor. Corrected attribution is
 * informational and does not change who may read a receipt.
 */
export class PrismaReceiptCorrectionStore {
  constructor(private readonly db: CorrectionDatabaseClient) {}

  async recordCorrection(input: RecordReceiptCorrectionInput): Promise<ReceiptCorrection> {
    if (!reasonCodePattern.test(input.reasonCode)) {
      throw new LumenError("VALIDATION_FAILED", "Receipt correction reason code is not valid.");
    }
    if (input.actor.actorId.trim() === "") {
      throw new LumenError("VALIDATION_FAILED", "Receipt correction actor is required.");
    }
    const reasonNote =
      input.reasonNote === undefined ? null : redactSensitiveText(input.reasonNote.trim());
    if (reasonNote !== null && reasonNote.length > maxReasonNoteLength) {
      throw new LumenError("VALIDATION_FAILED", "Receipt correction reason note is too long.");
    }

    const receipt = await this.requireReceipt(input.receiptId);
    if (receipt.status !== "finalized") {
      throw new LumenError("VALIDATION_FAILED", "Only finalized receipts can be corrected.");
    }
    const latest = await this.latestCorrection(input.receiptId);
    const current: ReceiptAttribution = latest ?? receipt;
    const { resourceId = current.resourceId, sellerId = current.sellerId } = input.changes;
    if (resourceId === current.resourceId && sellerId === current.sellerId) {
      throw new LumenError("VALIDATION_FAILED", "Receipt correction does not change anything.");
    }

    try {
      return mapCorrection(
        await this.db.receiptCorrection.create({
          data: {
            receiptId: receipt.id,
            revision: (latest?.revision ?? 0) + 1,
            evidenceHash: receipt.evidenceHash,
            resourceId,
            sellerId,
            reasonCode: input.reasonCode,
            reasonNote,
            actorId: input.actor.actorId,
            actorType: input.actor.actorType,
            correlationId: input.correlationId ?? getCorrelationId() ?? createCorrelationId()
          }
        })
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") {
          throw new LumenError(
            "REPLAY_DETECTED",
            "Receipt was corrected concurrently; reload it and try again."
          );
        }
        if (error.code === "P2003") {
          throw new LumenError(
            "VALIDATION_FAILED",
            "Receipt correction references an unknown seller or resource."
          );
        }
      }
      throw error;
    }
  }

  /** Corrections in the order they were applied. */
  async listCorrections(receiptId: string): Promise<ReceiptCorrection[]> {
    const rows = await this.db.receiptCorrection.findMany({
      where: { receiptId },
      orderBy: { revision: "asc" }
    });
    return rows.map(mapCorrection);
  }

  /** Attribution after all corrections; revision 0 is the original receipt. */
  async getCurrentAttribution(
    receiptId: string
  ): Promise<ReceiptAttribution & { revision: number }> {
    const receipt = await this.requireReceipt(receiptId);
    const latest = await this.latestCorrection(receiptId);
    const { resourceId, sellerId } = latest ?? receipt;
    return { resourceId, sellerId, revision: latest?.revision ?? 0 };
  }

  private async requireReceipt(receiptId: string) {
    const receipt = await this.db.receipt.findUnique({ where: { id: receiptId } });
    if (receipt === null) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Receipt was not found.");
    }
    return receipt;
  }

  private async latestCorrection(receiptId: string) {
    return this.db.receiptCorrection.findFirst({
      where: { receiptId },
      orderBy: { revision: "desc" }
    });
  }
}

function mapCorrection(row: Prisma.ReceiptCorrectionGetPayload<object>): ReceiptCorrection {
  return { ...row, createdAt: row.createdAt.toISOString() };
}
