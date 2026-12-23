-- Finalized payment evidence is append-only.
--
-- Final states:
--   Receipt.status    = 'finalized'
--   Settlement.status IN ('confirmed', 'settled')
--   UptoSessionSettlement and ReceiptCorrection rows are final once inserted.
--
-- See docs/migrations/20261220000000-receipt-evidence-immutability.md for the
-- preflight queries, upgrade steps, and recovery path.

-- 1. Pre-migration integrity check. Locking in evidence that is incomplete or
--    contradictory would make it permanent, so abort before changing anything.
--    The lock keeps writers out until the triggers below are in place.
DO $$
DECLARE
  incomplete_settlements BIGINT;
  incomplete_receipts BIGINT;
  contradictory_receipts BIGINT;
BEGIN
  LOCK TABLE "Settlement", "Receipt", "UptoSessionSettlement" IN SHARE ROW EXCLUSIVE MODE;

  SELECT count(*) INTO incomplete_settlements
  FROM "Settlement"
  WHERE "status" IN ('confirmed', 'settled')
    AND ("transactionHash" IS NULL OR "ledger" IS NULL OR "ledger" <= 0 OR "settledAt" IS NULL);

  SELECT count(*) INTO incomplete_receipts
  FROM "Receipt"
  WHERE "status" = 'finalized'
    AND ("transactionHash" IS NULL OR "ledger" IS NULL OR "ledger" <= 0 OR "settledAt" IS NULL);

  SELECT count(*) INTO contradictory_receipts
  FROM "Receipt" r
  LEFT JOIN "Settlement" s ON s."paymentAttemptId" = r."paymentAttemptId"
  WHERE r."status" = 'finalized'
    AND (
      s."id" IS NULL
      OR s."status" NOT IN ('confirmed', 'settled')
      OR r."transactionHash" IS DISTINCT FROM s."transactionHash"
      OR r."ledger" IS DISTINCT FROM s."ledger"
      OR r."network" IS DISTINCT FROM s."network"
      OR r."amount" IS DISTINCT FROM s."amount"
      OR r."assetCode" IS DISTINCT FROM s."assetCode"
      OR r."assetIssuer" IS DISTINCT FROM s."assetIssuer"
    );

  IF incomplete_settlements + incomplete_receipts + contradictory_receipts > 0 THEN
    RAISE EXCEPTION
      'Payment evidence integrity check failed: % incomplete final settlement(s), % incomplete finalized receipt(s), % finalized receipt(s) contradicting their settlement',
      incomplete_settlements, incomplete_receipts, contradictory_receipts
      USING HINT = 'Run the preflight queries in docs/migrations/20261220000000-receipt-evidence-immutability.md and resolve every row first.';
  END IF;
END;
$$;

-- 2. A row cannot reach a final state without complete chain evidence.
ALTER TABLE "Settlement"
  ADD CONSTRAINT "Settlement_final_evidence_check"
  CHECK (
    "status" NOT IN ('confirmed', 'settled')
    OR ("transactionHash" IS NOT NULL AND "ledger" IS NOT NULL AND "ledger" > 0 AND "settledAt" IS NOT NULL)
  );

ALTER TABLE "Receipt"
  ADD CONSTRAINT "Receipt_final_evidence_check"
  CHECK (
    "status" <> 'finalized'
    OR ("transactionHash" IS NOT NULL AND "ledger" IS NOT NULL AND "ledger" > 0 AND "settledAt" IS NOT NULL)
  );

-- 3. Append-only revisions of receipt attribution. Amount, asset, network,
--    transaction hash, and ledger deliberately have no column here.
CREATE TABLE "ReceiptCorrection" (
  "id" TEXT NOT NULL,
  "receiptId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "resourceId" TEXT,
  "sellerId" TEXT,
  "reasonCode" VARCHAR(64) NOT NULL,
  "reasonNote" VARCHAR(500),
  "actorId" TEXT NOT NULL,
  "actorType" TEXT NOT NULL,
  "correlationId" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReceiptCorrection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ReceiptCorrection_revision_check" CHECK ("revision" >= 1),
  CONSTRAINT "ReceiptCorrection_reasonCode_check" CHECK (char_length("reasonCode") >= 1),
  CONSTRAINT "ReceiptCorrection_actorId_check" CHECK (char_length("actorId") >= 1),
  CONSTRAINT "ReceiptCorrection_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "Receipt" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ReceiptCorrection_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "Resource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ReceiptCorrection_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Seller" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ReceiptCorrection_receiptId_revision_key" ON "ReceiptCorrection" ("receiptId", "revision");
CREATE INDEX "ReceiptCorrection_resourceId_idx" ON "ReceiptCorrection" ("resourceId");
CREATE INDEX "ReceiptCorrection_sellerId_idx" ON "ReceiptCorrection" ("sellerId");
CREATE INDEX "ReceiptCorrection_correlationId_idx" ON "ReceiptCorrection" ("correlationId");

-- 4. Reject changes to final rows.
CREATE FUNCTION reject_payment_evidence_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION '% holds immutable payment evidence and cannot be truncated', TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation';
  END IF;
  RAISE EXCEPTION '% % is immutable payment evidence: % rejected', TG_TABLE_NAME, OLD."id", TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "Receipt_finalized_immutable"
  BEFORE UPDATE OR DELETE ON "Receipt"
  FOR EACH ROW WHEN (OLD."status" = 'finalized')
  EXECUTE FUNCTION reject_payment_evidence_mutation();

CREATE TRIGGER "Settlement_final_undeletable"
  BEFORE DELETE ON "Settlement"
  FOR EACH ROW WHEN (OLD."status" IN ('confirmed', 'settled'))
  EXECUTE FUNCTION reject_payment_evidence_mutation();

-- Only reconciliation bookkeeping may change on a final settlement. Comparing
-- everything else keeps columns added later locked by default.
CREATE TRIGGER "Settlement_final_immutable"
  BEFORE UPDATE ON "Settlement"
  FOR EACH ROW WHEN (
    OLD."status" IN ('confirmed', 'settled')
    AND (to_jsonb(OLD) - ARRAY['reconciliationState', 'reconciliationReason', 'reconciliationAttempts', 'lastReconciledAt'])
      IS DISTINCT FROM
        (to_jsonb(NEW) - ARRAY['reconciliationState', 'reconciliationReason', 'reconciliationAttempts', 'lastReconciledAt'])
  )
  EXECUTE FUNCTION reject_payment_evidence_mutation();

CREATE TRIGGER "UptoSessionSettlement_immutable"
  BEFORE UPDATE OR DELETE ON "UptoSessionSettlement"
  FOR EACH ROW EXECUTE FUNCTION reject_payment_evidence_mutation();

CREATE TRIGGER "ReceiptCorrection_immutable"
  BEFORE UPDATE OR DELETE ON "ReceiptCorrection"
  FOR EACH ROW EXECUTE FUNCTION reject_payment_evidence_mutation();

-- Row triggers do not fire for TRUNCATE.
CREATE TRIGGER "Receipt_no_truncate" BEFORE TRUNCATE ON "Receipt"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_evidence_mutation();
CREATE TRIGGER "Settlement_no_truncate" BEFORE TRUNCATE ON "Settlement"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_evidence_mutation();
CREATE TRIGGER "UptoSessionSettlement_no_truncate" BEFORE TRUNCATE ON "UptoSessionSettlement"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_evidence_mutation();
CREATE TRIGGER "ReceiptCorrection_no_truncate" BEFORE TRUNCATE ON "ReceiptCorrection"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_evidence_mutation();

-- 5. A correction must target a finalized receipt, name the evidence it
--    annotates, and extend the revision history without gaps.
CREATE FUNCTION validate_receipt_correction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  latest_revision INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "Receipt"
    WHERE "id" = NEW."receiptId" AND "status" = 'finalized' AND "evidenceHash" = NEW."evidenceHash"
  ) THEN
    RAISE EXCEPTION 'Receipt correction must reference a finalized receipt and its evidence hash'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(max("revision"), 0) INTO latest_revision
  FROM "ReceiptCorrection" WHERE "receiptId" = NEW."receiptId";

  -- A stale revision number is left to the unique index, which reports it as a conflict.
  IF NEW."revision" > latest_revision + 1 THEN
    RAISE EXCEPTION 'Receipt correction revision % would leave a gap after %', NEW."revision", latest_revision
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ReceiptCorrection_validate"
  BEFORE INSERT ON "ReceiptCorrection"
  FOR EACH ROW EXECUTE FUNCTION validate_receipt_correction();
