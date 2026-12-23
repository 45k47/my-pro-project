import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BitrixWriteRejectedError, type BitrixLead, type LeadFields } from "../integrations/bitrix/index.mts";
import { createFileCrmOutbox, type LeadIntent } from "./crm-outbox.ts";
import { createCrmSync } from "./crm-sync.ts";

const stages = [
  { id: "NEW", name: "Не обработан", semantics: "P", sort: 10 },
  { id: "PROCESSED", name: "Обработан", semantics: "P", sort: 30 },
  { id: "FOLLOW_UP", name: "Дальнейшая работа", semantics: "P", sort: 40 },
  { id: "JUNK", name: "Закрыт", semantics: "F", sort: 50 },
] as const;

function intent(updateId: number, request?: string): LeadIntent {
  return {
    id: `10:${updateId}`, updateId, botId: "10", userId: "20",
    name: "Ирина", nameSource: "dialogue", request, newRequest: !!request,
  };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "crm-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const portal: BitrixLead[] = [];
  const writes: string[] = [];
  const applied = (lead: BitrixLead, fields: LeadFields) => ({
    ...lead, ...fields, phones: fields.phone ? [...new Set([...lead.phones, fields.phone])] : lead.phones,
  });
  const create = async (_identity: { botId: string | number; userId: string | number }, fields: LeadFields) => {
    const id = String(portal.length + 1);
    const lead = applied({
      id, title: "Обращение из Telegram", name: null, lastName: null, comments: null,
      sourceDescription: null, phones: [], stageId: "NEW", stageSemanticId: "P",
      originatorId: "telegram-bot-10", originId: "20",
    }, fields.stageId === undefined ? { ...fields, stageId: "NEW" } : fields);
    portal.unshift(lead);
    writes.push("create");
    return lead;
  };
  const adapter = {
    getLead: async (id: number | string) => portal.find((lead) => lead.id === id)!,
    findTelegramLeads: async () => [...portal],
    listLeadStages: async () => [...stages],
    createLead: create,
    updateLead: async (id: number | string, fields: LeadFields) => {
      const index = portal.findIndex((lead) => lead.id === id);
      portal[index] = applied(portal[index], fields);
      writes.push("update");
      return portal[index];
    },
  };
  const connect = () => createCrmSync(adapter, createFileCrmOutbox(directory), "10", "PROCESSED");
  return { portal, adapter, create, writes, connect };
}

test("keeps one open lead per user and starts a new one after closure and a new request", async (t) => {
  const { connect, writes, portal } = await fixture(t);
  const sync = connect();
  await Promise.all([intent(1, "Стрижка"), intent(2, "После трёх")].map((job) =>
    sync.withUser(job.userId, async () => {
      await sync.enqueue(job);
      await sync.drainUser(job.userId);
    }),
  ));
  assert.deepEqual(writes, ["create", "update"]);
  assert.match(portal[0].comments!, /Стрижка.*\n.*После трёх/u);
  assert.deepEqual(portal[0].phones, []);
  portal[0].stageId = "JUNK";
  await sync.enqueue(intent(3));
  await sync.enqueue(intent(4, "Хочу на укладку"));
  await sync.retryPending();
  assert.deepEqual(writes, ["create", "update", "create"]);
  assert.equal(portal[0].id, "2");
});

test("confirms exactly once and preserves a later working stage", async (t) => {
  const { connect, writes, portal } = await fixture(t);
  const sync = connect();
  await sync.enqueue(intent(1, "Стрижка"));
  await sync.retryPending();
  const confirmed = { ...intent(2), confirmation: "Подтверждена запись №1.", phone: "89001234567" };
  await sync.enqueue(confirmed);
  await sync.retryPending();
  assert.equal(portal[0].stageId, "PROCESSED");
  assert.deepEqual(portal[0].phones, ["89001234567"]);
  await sync.enqueue({ ...confirmed, id: "10:3", updateId: 3 });
  await sync.retryPending();
  assert.deepEqual(writes, ["create", "update"]);
  portal[0].stageId = "FOLLOW_UP";
  await sync.enqueue({ ...confirmed, id: "10:4", updateId: 4, confirmation: "Подтверждена запись №2." });
  await sync.retryPending();
  assert.equal(portal[0].stageId, "FOLLOW_UP");
});

test("after a timeout and restart waits for a positive create match and never adds twice", async (t) => {
  const { adapter, create, connect, portal, writes } = await fixture(t);
  let delayed: BitrixLead | undefined;
  adapter.createLead = async (identity, fields) => {
    await create(identity, fields);
    delayed = portal.shift();
    throw new Error("timeout");
  };
  const original = connect();
  await original.enqueue(intent(1, "Стрижка"));
  await assert.rejects(original.withUser("20", () => original.drainUser("20")), /timeout/u);
  const resumed = connect();
  await resumed.enqueue(intent(2, "После трёх"));
  await resumed.retryPending();
  assert.deepEqual(writes, ["create"]);
  portal.push(delayed!);
  await resumed.retryPending();
  assert.deepEqual(writes, ["create", "update"]);
  assert.match(portal[0].comments!, /После трёх/u);
});

test("retries creation after a verified pre-write rejection", async (t) => {
  const { adapter, create, connect, writes } = await fixture(t);
  adapter.createLead = async () => { throw new BitrixWriteRejectedError("not sent"); };
  const sync = connect();
  await sync.enqueue(intent(1, "Стрижка"));
  await assert.rejects(sync.withUser("20", () => sync.drainUser("20")), /not sent/u);
  adapter.createLead = create;
  await connect().retryPending();
  assert.deepEqual(writes, ["create"]);
});
