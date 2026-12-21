# Receipt evidence immutability migration

Migration `20261220000000_receipt_evidence_immutability` makes finalized payment evidence
append-only in PostgreSQL, so an application bug cannot rewrite a settled payment.

## What is locked

| Table                   | Final when                           | Still writable                                                                              |
| ----------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `Receipt`               | `status = 'finalized'`               | Nothing                                                                                     |
| `Settlement`            | `status IN ('confirmed', 'settled')` | `reconciliationState`, `reconciliationReason`, `reconciliationAttempts`, `lastReconciledAt` |
| `UptoSessionSettlement` | Inserted                             | Nothing                                                                                     |
| `ReceiptCorrection`     | Inserted                             | Nothing                                                                                     |

- Updating or deleting a final row, or truncating any of these tables, fails with SQLSTATE `23001`.
- Settlements compare every column except the four listed, so columns added later are locked by
  default.
- A receipt or settlement cannot become final without a transaction hash, a positive ledger, and a
  settlement time.
- `pending` and `failed` receipts, and settlements that are not final, change as before.
- A seller or resource that a finalized receipt refers to can no longer be hard-deleted, because
  that would clear the reference. Soft deletion, purging, and suspension are unaffected.

`PaymentAttempt` is not locked by this migration.

## Corrections

`sellerId` and `resourceId` are the only correctable fields. `PrismaReceiptCorrectionStore` appends a
`ReceiptCorrection` row with the new attribution, a reason code, the actor, and a correlation ID; the
highest `revision` is the current attribution. The receipt itself never changes, so its evidence hash
stays verifiable. Amount, asset, network, transaction hash, and ledger have no correction path.

Callers must authorize the actor. Corrections do not change who can read a receipt.

## Preflight

The migration runs these checks itself and aborts before changing anything if a row is returned. Run
them ahead of the maintenance window to find the affected rows.

```sql
-- Final settlements with incomplete evidence
SELECT "id", "status", "transactionHash", "ledger", "settledAt"
FROM "Settlement"
WHERE "status" IN ('confirmed', 'settled')
  AND ("transactionHash" IS NULL OR "ledger" IS NULL OR "ledger" <= 0 OR "settledAt" IS NULL);

-- Finalized receipts that are incomplete or contradict their settlement
SELECT r."id", r."paymentAttemptId", s."id" AS "settlementId", s."status" AS "settlementStatus"
FROM "Receipt" r
LEFT JOIN "Settlement" s ON s."paymentAttemptId" = r."paymentAttemptId"
WHERE r."status" = 'finalized'
  AND (
    r."transactionHash" IS NULL OR r."ledger" IS NULL OR r."ledger" <= 0 OR r."settledAt" IS NULL
    OR s."id" IS NULL
    OR s."status" NOT IN ('confirmed', 'settled')
    OR r."transactionHash" IS DISTINCT FROM s."transactionHash"
    OR r."ledger" IS DISTINCT FROM s."ledger"
    OR r."network" IS DISTINCT FROM s."network"
    OR r."amount" IS DISTINCT FROM s."amount"
    OR r."assetCode" IS DISTINCT FROM s."assetCode"
    OR r."assetIssuer" IS DISTINCT FROM s."assetIssuer"
  );
```

Resolve each row against Horizon. Never copy one side over the other without checking the chain.

The checks do not recompute `evidenceHash`. Before this change the receipt finalizer updated the
ledger without refreshing the hash, so receipts it finalized may carry a stale hash. Verify those
with the receipt verification endpoint before migrating; afterwards the hash is locked too.

## Upgrade

1. Back up the database and run the preflight queries.
2. Stop API and worker instances. The migration blocks writes to the payment tables while it runs.
3. Run `pnpm prisma:migrate:deploy`.
4. Start the new API and worker versions together and verify `/ready`.

If the integrity check aborts the migration, nothing has been changed. Resolve the rows, then run:

```sh
pnpm exec prisma migrate resolve --rolled-back 20261220000000_receipt_evidence_immutability
pnpm prisma:migrate:deploy
```

Two earlier migrations, `20250101000000_add_audit_hash_chaining` and
`20261120185048_add_resource_fingerprint`, contained invalid SQL and could not be applied to any
database. They were corrected in the same change. A database where they were marked as applied by
hand will report a modified migration in `prisma migrate dev`.

## Recovery

Use a correction for wrong attribution. If a settlement fact itself is wrong, treat it as a payment
incident: the database owner, not the application role, may suspend the trigger in one transaction
after a second person has checked the chain evidence.

```sql
BEGIN;
ALTER TABLE "Receipt" DISABLE TRIGGER "Receipt_finalized_immutable";
-- One reviewed statement, restricted to a single receipt id.
ALTER TABLE "Receipt" ENABLE TRIGGER "Receipt_finalized_immutable";
COMMIT;
```

Record the old and new values in the incident. The application role must not own these tables or be
a superuser, since either could disable the triggers.

## Rollback

The previous application version runs against the new schema, except that its attempts to rewrite
final evidence fail. Roll back the application first and keep the triggers. To remove the locks:

```sql
BEGIN;
DROP TRIGGER "Receipt_finalized_immutable" ON "Receipt";
DROP TRIGGER "Receipt_no_truncate" ON "Receipt";
DROP TRIGGER "Settlement_final_undeletable" ON "Settlement";
DROP TRIGGER "Settlement_final_immutable" ON "Settlement";
DROP TRIGGER "Settlement_no_truncate" ON "Settlement";
DROP TRIGGER "UptoSessionSettlement_immutable" ON "UptoSessionSettlement";
DROP TRIGGER "UptoSessionSettlement_no_truncate" ON "UptoSessionSettlement";
ALTER TABLE "Receipt" DROP CONSTRAINT "Receipt_final_evidence_check";
ALTER TABLE "Settlement" DROP CONSTRAINT "Settlement_final_evidence_check";
COMMIT;
```

Keep `ReceiptCorrection` and its triggers: it is audit history.
