import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const configuredUrl = process.env.MIGRATION_TEST_DATABASE_URL;
const describePostgres = configuredUrl === undefined ? describe.skip : describe;

const migrationName = "20261220000000_receipt_evidence_immutability";
const timeoutMs = 120_000;

describePostgres("receipt evidence immutability migration", () => {
  describe("after the migration", () => {
    let database: TestDatabase;
    let db: PrismaClient;

    beforeAll(async () => {
      database = await createDatabase();
      db = database.client;
      await deploy(database.url, resolve("prisma"));
    }, timeoutMs);

    afterAll(async () => {
      await database?.drop();
    }, timeoutMs);

    it.each([
      ["amount", `"amount" = 999`],
      ["transactionHash", `"transactionHash" = 'tx_forged'`],
      ["ledger", `"ledger" = 1`],
      ["network", `"network" = 'stellar:mainnet'`],
      ["assetIssuer", `"assetIssuer" = 'GFORGED'`],
      ["evidenceHash", `"evidenceHash" = 'forged'`],
      ["settledAt", `"settledAt" = now() + interval '1 day'`],
      ["sellerId", `"sellerId" = NULL`],
      ["resourceId", `"resourceId" = NULL`],
      ["status", `"status" = 'pending'`]
    ])("rejects changing %s on a finalized receipt", async (_column, assignment) => {
      const { receiptId } = await seedPayment(db, { withCatalog: true });
      const before = await db.receipt.findUniqueOrThrow({ where: { id: receiptId } });

      await expect(
        db.$executeRawUnsafe(`UPDATE "Receipt" SET ${assignment} WHERE "id" = $1`, receiptId)
      ).rejects.toThrow(/immutable payment evidence/u);
      await expect(db.receipt.findUniqueOrThrow({ where: { id: receiptId } })).resolves.toEqual(
        before
      );
    });

    it.each([
      ["amount", `"amount" = 999`],
      ["transactionHash", `"transactionHash" = 'tx_forged'`],
      ["ledger", `"ledger" = 1`],
      ["settledAt", `"settledAt" = now() + interval '1 day'`],
      ["status", `"status" = 'failed'`]
    ])("rejects changing %s on a confirmed settlement", async (_column, assignment) => {
      const { settlementId } = await seedPayment(db);

      await expect(
        db.$executeRawUnsafe(`UPDATE "Settlement" SET ${assignment} WHERE "id" = $1`, settlementId)
      ).rejects.toThrow(/immutable payment evidence/u);
    });

    it("rejects Prisma updates, upserts, and deletes of final rows", async () => {
      const { attemptId, receiptId, settlementId } = await seedPayment(db);

      await expect(
        db.receipt.update({ where: { id: receiptId }, data: { amount: "2" } })
      ).rejects.toThrow(/immutable payment evidence/u);
      await expect(
        db.receipt.upsert({
          where: { paymentAttemptId: attemptId },
          create: { ...paymentFacts(attemptId), evidenceHash: "unused" },
          update: { ledger: 5 }
        })
      ).rejects.toThrow(/immutable payment evidence/u);
      await expect(db.receipt.delete({ where: { id: receiptId } })).rejects.toThrow(
        /immutable payment evidence/u
      );
      await expect(db.settlement.delete({ where: { id: settlementId } })).rejects.toThrow(
        /immutable payment evidence/u
      );
    });

    it.each(["Receipt", "Settlement", "UptoSessionSettlement", "ReceiptCorrection"])(
      "rejects truncating %s",
      async (table) => {
        await expect(db.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`)).rejects.toThrow(
          /cannot be truncated/u
        );
      }
    );

    it("keeps sellers and resources that finalized receipts refer to", async () => {
      const { receiptId, resourceId, sellerId } = await seedPayment(db, { withCatalog: true });

      await expect(db.resource.delete({ where: { id: resourceId! } })).rejects.toThrow(
        /immutable payment evidence/u
      );
      // Soft deletion, the supported path, still works.
      await db.resource.update({
        where: { id: resourceId! },
        data: { purgedAt: new Date(), name: "[Purged]" }
      });
      await expect(
        db.receipt.findUniqueOrThrow({ where: { id: receiptId } })
      ).resolves.toMatchObject({ resourceId, sellerId });
    });

    it("allows reconciliation bookkeeping on a confirmed settlement", async () => {
      const { settlementId } = await seedPayment(db);

      await expect(
        db.settlement.update({
          where: { id: settlementId },
          data: {
            reconciliationState: "needs_review",
            reconciliationReason: "Operator check",
            reconciliationAttempts: { increment: 1 },
            lastReconciledAt: new Date()
          }
        })
      ).resolves.toMatchObject({ status: "confirmed", reconciliationState: "needs_review" });
    });

    it.each(["pending", "failed"])(
      "lets a %s receipt be finalized exactly once",
      async (status) => {
        const { receiptId } = await seedPayment(db, { receiptStatus: status });

        await db.receipt.update({ where: { id: receiptId }, data: { status: "finalized" } });
        await expect(
          db.receipt.update({ where: { id: receiptId }, data: { status: "finalized" } })
        ).rejects.toThrow(/immutable payment evidence/u);
      }
    );

    it("refuses final states without complete chain evidence", async () => {
      const { receiptId, settlementId } = await seedPayment(db, {
        receiptStatus: "pending",
        settlementStatus: "submitted"
      });

      await expect(
        db.settlement.update({
          where: { id: settlementId },
          data: { status: "confirmed", ledger: null }
        })
      ).rejects.toThrow(/Settlement_final_evidence_check/u);
      await expect(
        db.receipt.update({
          where: { id: receiptId },
          data: { status: "finalized", transactionHash: null }
        })
      ).rejects.toThrow(/Receipt_final_evidence_check/u);
    });

    it("makes metered session settlements append-only", async () => {
      const session = await db.paymentSession.create({
        data: {
          network: "stellar:testnet",
          buyer: "GBUYER",
          payTo: "GPAYTO",
          assetCode: "USDC",
          assetIssuer: "GISSUER",
          assetContractId: "CASSET",
          capAmount: "10",
          spentAmount: "1",
          remainingAmount: "9",
          contractId: "CCONTRACT",
          contractSessionId: randomUUID(),
          resourceHash: "resource_hash",
          expiresAtLedger: 1000
        }
      });
      const settlement = await db.uptoSessionSettlement.create({
        data: {
          sessionId: session.id,
          network: "stellar:testnet",
          amount: "1",
          transactionHash: randomUUID(),
          ledger: 10,
          usageHash: "usage_hash",
          settledAt: new Date()
        }
      });

      await expect(
        db.uptoSessionSettlement.update({ where: { id: settlement.id }, data: { amount: "2" } })
      ).rejects.toThrow(/immutable payment evidence/u);
      await expect(db.paymentSession.delete({ where: { id: session.id } })).rejects.toThrow(
        /immutable payment evidence/u
      );
    });

    it("accepts corrections only for finalized receipts and locks them", async () => {
      const finalized = await seedPayment(db);
      const pending = await seedPayment(db, { receiptStatus: "pending" });
      const correction = (receiptId: string, evidenceHash: string, revision: number) => ({
        receiptId,
        evidenceHash,
        revision,
        reasonCode: "seller_migrated",
        actorId: "operator_1",
        actorType: "system",
        correlationId: "corr_correction"
      });

      const created = await db.receiptCorrection.create({
        data: correction(finalized.receiptId, finalized.evidenceHash, 1)
      });
      await expect(
        db.receiptCorrection.update({ where: { id: created.id }, data: { actorId: "someone" } })
      ).rejects.toThrow(/immutable payment evidence/u);
      await expect(db.receiptCorrection.delete({ where: { id: created.id } })).rejects.toThrow(
        /immutable payment evidence/u
      );

      await expect(
        db.receiptCorrection.create({ data: correction(finalized.receiptId, "wrong_hash", 2) })
      ).rejects.toThrow(/must reference a finalized receipt/u);
      await expect(
        db.receiptCorrection.create({
          data: correction(finalized.receiptId, finalized.evidenceHash, 3)
        })
      ).rejects.toThrow(/would leave a gap/u);
      await expect(
        db.receiptCorrection.create({
          data: correction(pending.receiptId, pending.evidenceHash, 1)
        })
      ).rejects.toThrow(/must reference a finalized receipt/u);
    });
  });

  describe("upgrading existing data", () => {
    it(
      "aborts without side effects on contradictory evidence, then applies once it is resolved",
      async () => {
        const database = await createDatabase();
        const previousPrisma = await mkdtemp(join(tmpdir(), "lumenbazaar-prisma-"));
        try {
          await cp(resolve("prisma"), previousPrisma, {
            recursive: true,
            filter: (source) => !source.includes(migrationName)
          });
          await deploy(database.url, previousPrisma);

          const { receiptId } = await seedPayment(database.client);
          await database.client.receipt.update({ where: { id: receiptId }, data: { amount: "2" } });

          await expect(deploy(database.url, resolve("prisma"))).rejects.toMatchObject({
            stderr: expect.stringContaining("1 finalized receipt(s) contradicting their settlement")
          });
          const [state] = await database.client.$queryRawUnsafe<
            Array<{ corrections: string | null; triggers: bigint }>
          >(
            `SELECT to_regclass('"ReceiptCorrection"')::text AS corrections,
                    (SELECT count(*) FROM pg_trigger WHERE tgname = 'Receipt_finalized_immutable') AS triggers`
          );
          expect(state).toEqual({ corrections: null, triggers: 0n });

          await database.client.receipt.update({ where: { id: receiptId }, data: { amount: "1" } });
          await prisma(database.url, resolve("prisma"), [
            "migrate",
            "resolve",
            "--rolled-back",
            migrationName
          ]);
          await deploy(database.url, resolve("prisma"));

          await expect(
            database.client.receipt.update({ where: { id: receiptId }, data: { amount: "2" } })
          ).rejects.toThrow(/immutable payment evidence/u);
        } finally {
          await database.drop();
          await rm(previousPrisma, { recursive: true, force: true });
        }
      },
      timeoutMs
    );
  });
});

type TestDatabase = { url: string; client: PrismaClient; drop: () => Promise<void> };

async function createDatabase(): Promise<TestDatabase> {
  const name = `test_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const url = new URL(configuredUrl!);
  url.pathname = `/${name}`;
  await maintenance(`CREATE DATABASE "${name}"`);
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  return {
    url: url.toString(),
    client,
    async drop() {
      await client.$disconnect();
      await maintenance(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  };
}

async function maintenance(sql: string) {
  const url = new URL(configuredUrl!);
  url.pathname = "/postgres";
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  try {
    await client.$executeRawUnsafe(sql);
  } finally {
    await client.$disconnect();
  }
}

async function prisma(databaseUrl: string, prismaDir: string, args: string[]) {
  return execFileAsync(
    process.execPath,
    [
      resolve("node_modules/prisma/build/index.js"),
      ...args,
      "--schema",
      join(prismaDir, "schema.prisma")
    ],
    { env: { ...process.env, DATABASE_URL: databaseUrl } }
  );
}

async function deploy(databaseUrl: string, prismaDir: string) {
  return prisma(databaseUrl, prismaDir, ["migrate", "deploy"]);
}

function paymentFacts(paymentAttemptId: string) {
  return {
    correlationId: "corr_seed",
    paymentAttemptId,
    transactionHash: `tx_${paymentAttemptId}`,
    ledger: 100,
    network: "stellar:testnet",
    amount: "1",
    assetCode: "USDC",
    assetIssuer: "GISSUER",
    settledAt: new Date("2026-01-01T00:00:00Z")
  };
}

async function seedPayment(
  db: PrismaClient,
  options: { receiptStatus?: string; settlementStatus?: string; withCatalog?: boolean } = {}
) {
  const { receiptStatus = "finalized", settlementStatus = "confirmed" } = options;
  const seed = randomUUID();
  let sellerId: string | null = null;
  let resourceId: string | null = null;
  if (options.withCatalog === true) {
    const seller = await db.seller.create({
      data: { displayName: "Seller", walletAddress: `G${seed}`, domain: "example.com" }
    });
    const resource = await db.resource.create({
      data: {
        sellerId: seller.id,
        type: "http",
        name: "Resource",
        description: "Synthetic",
        url: "https://example.com",
        routeTemplate: "/",
        network: "stellar:testnet",
        payTo: "GPAYTO",
        assetCode: "USDC",
        assetIssuer: "GISSUER",
        amount: "1",
        inputSchema: {},
        outputSchema: {},
        extensions: {}
      }
    });
    sellerId = seller.id;
    resourceId = resource.id;
  }
  const attempt = await db.paymentAttempt.create({
    data: {
      correlationId: "corr_seed",
      paymentHash: `hash_${seed}`,
      idempotencyKey: `key_${seed}`,
      network: "stellar:testnet",
      assetCode: "USDC",
      assetIssuer: "GISSUER",
      amount: "1",
      payTo: "GPAYTO",
      status: "confirmed",
      sellerId,
      resourceId
    }
  });
  const evidenceHash = `evidence_${seed}`;
  const shared = paymentFacts(attempt.id);
  const settlement = await db.settlement.create({ data: { ...shared, status: settlementStatus } });
  const receipt = await db.receipt.create({
    data: { ...shared, evidenceHash, status: receiptStatus, sellerId, resourceId }
  });
  return {
    attemptId: attempt.id,
    evidenceHash,
    receiptId: receipt.id,
    resourceId,
    sellerId,
    settlementId: settlement.id
  };
}
