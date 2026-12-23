import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFileCrmOutbox, type LeadIntent } from "./crm-outbox.ts";

async function storage(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "boost-crm-outbox-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, outbox: createFileCrmOutbox(directory) };
}

function intent(updateId: number, userId = "2"): LeadIntent {
  return { id: `1:${updateId}`, updateId, botId: "1", userId, request: "Тестовый запрос" };
}

test("после перезапуска очередь сохраняет порядок и признак отправленного создания", async (t) => {
  const { directory, outbox } = await storage(t);
  await outbox.enqueue(intent(12));
  await outbox.enqueue(intent(11));
  await outbox.enqueue(intent(13, "3"));
  const first = await outbox.get("1:11");
  assert.ok(first);
  await outbox.save({ ...first, attemptedCreate: true });

  const restarted = createFileCrmOutbox(directory);
  const jobs = await restarted.pending("1", "2");
  assert.deepEqual(jobs.map(({ intent: item }) => item.updateId), [11, 12]);
  assert.equal(jobs[0].attemptedCreate, true);
  assert.equal((await restarted.pending("1")).length, 3);
  if (process.platform !== "win32") {
    const state = join(directory, ".state", "bitrix");
    const files = await readdir(state);
    for (const file of files) assert.equal((await stat(join(state, file))).mode & 0o777, 0o600);
  }
});

test("запись прежнего снимка сохраняет позднее подтверждение, имя и телефон для повторной обработки", async (t) => {
  const { outbox } = await storage(t);
  const early = { ...intent(1), name: "Профиль", nameSource: "profile" as const };
  const enriched = { ...early, name: "Отклик", nameSource: "dialogue" as const, phone: "+12345678", confirmation: "Запись 7" };
  await outbox.enqueue(early);
  const before = await outbox.get(early.id);
  assert.ok(before);

  await outbox.enqueue(enriched);
  await outbox.save({ ...before, targetLeadId: "42", completed: true });
  const pending = await outbox.get(early.id);
  assert.ok(pending);
  assert.equal(pending.completed, false);
  assert.equal(pending.targetLeadId, "42");
  assert.deepEqual(pending.intent, enriched);

  await outbox.save({ ...pending, completed: true });
  await outbox.enqueue(early);
  await outbox.enqueue(enriched);
  const completed = await outbox.get(early.id);
  assert.equal(completed?.completed, true);
  assert.equal(completed.intent.phone, undefined);
  assert.equal(completed.intent.name, undefined);
  assert.equal(completed.intent.request, undefined);
  assert.equal(completed.intent.confirmation, undefined);
});

test("позднее подтверждение возвращает завершённую консультацию в очередь без потери ID лида", async (t) => {
  const { outbox } = await storage(t);
  const inquiry = intent(1);
  await outbox.enqueue(inquiry);
  const job = await outbox.get(inquiry.id);
  assert.ok(job);
  await outbox.save({ ...job, targetLeadId: "42", completed: true });
  await outbox.enqueue({ ...inquiry, confirmation: "Запись 7" });
  const [pending] = await outbox.pending("1", "2");
  assert.equal(pending.targetLeadId, "42");
  assert.equal(pending.intent.confirmation, "Запись 7");
});

test("один пользователь обрабатывается последовательно, другие могут работать одновременно", async (t) => {
  const { outbox } = await storage(t);
  const order: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = outbox.withUser("1", "2", async () => {
    order.push(1);
    await gate;
    order.push(3);
  });
  const second = outbox.withUser("1", "2", async () => { order.push(4); });
  await outbox.withUser("1", "3", async () => { order.push(2); });
  assert.deepEqual(order, [1, 2]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, [1, 2, 3, 4]);
});
