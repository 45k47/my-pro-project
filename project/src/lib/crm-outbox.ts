import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { mergeCrmIntent, mergeCrmProgress, serialQueue, type CrmOutbox, type LeadJob } from "@bot/crm-outbox.ts";
import { prisma } from "./prisma";

const leaseSeconds = 5 * 60;
const renewMilliseconds = 30_000;
const claimMilliseconds = 10_000;

type Lease = { id: string; owner: string };
type StoredJob = { job: Prisma.JsonValue };

function readJob(row: StoredJob | null | undefined): LeadJob | undefined {
  return row?.job as unknown as LeadJob | undefined;
}

function jsonJob(job: LeadJob): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(job)) as Prisma.InputJsonValue;
}

async function lockJob(db: Prisma.TransactionClient, id: string): Promise<LeadJob> {
  const [row] = await db.$queryRaw<StoredJob[]>`
    SELECT "job" FROM "TelegramCrmJob" WHERE "id" = ${id} FOR UPDATE
  `;
  const job = readJob(row);
  if (!job) throw new Error("Операция Bitrix24 отсутствует в очереди.");
  return job;
}

export function createPostgresCrmOutbox(): CrmOutbox {
  const serializeUser = serialQueue();
  const activeLease = new AsyncLocalStorage<Lease>();

  async function claimUser(id: string, owner: string): Promise<void> {
    const deadline = Date.now() + claimMilliseconds;
    do {
      const count = await prisma.$executeRaw`
        INSERT INTO "TelegramCrmUserLease" ("id", "owner", "leaseUntil")
        VALUES (${id}, ${owner}, clock_timestamp() + ${leaseSeconds}::integer * interval '1 second')
        ON CONFLICT ("id") DO UPDATE
        SET "owner" = EXCLUDED."owner", "leaseUntil" = EXCLUDED."leaseUntil"
        WHERE "TelegramCrmUserLease"."leaseUntil" <= clock_timestamp()
      `;
      if (count === 1) return;
      await delay(250);
    } while (Date.now() < deadline);

    throw new Error("Очередь Bitrix24 уже обрабатывается для этого пользователя.");
  }

  async function confirmLease(db: Prisma.TransactionClient): Promise<void> {
    const lease = activeLease.getStore();
    if (!lease) return;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "TelegramCrmUserLease"
      WHERE "id" = ${lease.id} AND "owner" = ${lease.owner} AND "leaseUntil" > clock_timestamp()
      FOR SHARE
    `;
    if (!rows.length) throw new Error("Блокировка очереди Bitrix24 истекла.");
  }

  return {
    async enqueue(intent) {
      const input = { ...intent };
      const { id, botId, userId, updateId } = input;
      await prisma.$transaction(async (db) => {
        await db.telegramCrmJob.createMany({
          data: [{ id, botId, userId, updateId: BigInt(updateId), job: jsonJob({ intent: input }) }],
          skipDuplicates: true,
        });
        const current = await lockJob(db, id);
        const next = mergeCrmIntent(current, input);
        if (next !== current) {
          await db.telegramCrmJob.update({ where: { id }, data: { job: jsonJob(next), completed: false } });
        }
      });
    },
    async get(id) {
      return readJob(await prisma.telegramCrmJob.findUnique({ where: { id }, select: { job: true } }));
    },
    async pending(botId, userId) {
      const rows = await prisma.telegramCrmJob.findMany({
        where: { botId, userId, completed: false },
        orderBy: { updateId: "asc" },
        select: { job: true },
      });
      return rows.map(readJob).filter((job): job is LeadJob => !!job);
    },
    async save(job) {
      const input = { ...job, intent: { ...job.intent } };
      const id = input.intent.id;
      await prisma.$transaction(async (db) => {
        await confirmLease(db);
        const current = await lockJob(db, id);
        const next = mergeCrmProgress(current, input);
        await db.telegramCrmJob.update({ where: { id }, data: { job: jsonJob(next), completed: !!next.completed } });
      });
    },
    withUser(botId, userId, operation) {
      const id = `${botId}:${userId}`;
      return serializeUser(id, async () => {
        const owner = randomUUID();
        await claimUser(id, owner);
        let renewing: Promise<unknown> | undefined;
        const heartbeat = setInterval(() => {
          renewing ??= prisma.$executeRaw`
            UPDATE "TelegramCrmUserLease"
            SET "leaseUntil" = clock_timestamp() + ${leaseSeconds}::integer * interval '1 second'
            WHERE "id" = ${id} AND "owner" = ${owner} AND "leaseUntil" > clock_timestamp()
          `.catch(() => undefined).finally(() => { renewing = undefined; });
        }, renewMilliseconds);
        heartbeat.unref();
        try {
          return await activeLease.run({ id, owner }, operation);
        } finally {
          clearInterval(heartbeat);
          await renewing;
          await prisma.telegramCrmUserLease.deleteMany({ where: { id, owner } }).catch(() => undefined);
        }
      });
    },
  };
}
