import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BitrixWriteRejectedError, createBitrixLeadAdapter } from "./index.mts";

test("rejects unsafe numeric IDs before invoking the bridge", async () => {
  const adapter = createBitrixLeadAdapter("unused", {});
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  const error = /положительным безопасным целым/;
  await assert.rejects(adapter.getLead(unsafe), error);
  await assert.rejects(adapter.updateLead(unsafe, { title: "Запрос" }), error);
  await assert.rejects(adapter.findTelegramLeads({ botId: unsafe, userId: 4 }), error);
  await assert.rejects(adapter.createLead({ botId: 3, userId: unsafe }, { title: "Запрос" }), error);
});

test("preserves queued input and exact decimal strings across the process boundary", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bitrix adapter "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "integrations", "bitrix");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "bridge.py"), [
    "import json, sys",
    "request = json.load(sys.stdin)['params']",
    "result = {'id': request['lead_id']} if 'lead_id' in request else {",
    "    'title': request['fields']['title'], 'originId': request['telegram']['userId']}",
    "print(json.dumps({'ok': True, 'result': result}))",
  ].join("\n"));
  const adapter = createBitrixLeadAdapter(join(root, "bot_administrator"), {});
  const get = adapter.getLead("9007199254740993");
  const fields = { title: "Первый запрос" };
  const telegram = { botId: 3, userId: "4503599627370495" };
  const create = adapter.createLead(telegram, fields);
  fields.title = "Другой запрос";
  telegram.userId = "4";

  assert.equal((await get).id, "9007199254740993");
  assert.deepEqual(await create, { title: "Первый запрос", originId: "4503599627370495" });
});

test("reports a rejected write only when the bridge confirms no mutation was sent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bitrix adapter outcome "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "integrations", "bitrix");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "bridge.py"), [
    "import json, sys",
    "request = json.load(sys.stdin)",
    "write_rejected = request['params'].get('working_only') is True",
    "print(json.dumps({'ok': False, 'error': 'write error', 'writeRejected': write_rejected}))",
    "sys.exit(1)",
  ].join("\n"));
  const adapter = createBitrixLeadAdapter(join(root, "bot_administrator"), {});
  await assert.rejects(adapter.updateLead(99, { title: "Запрос" }, { workingOnly: true }),
    BitrixWriteRejectedError);
  await assert.rejects(adapter.createLead({ botId: 3, userId: 4 }, { title: "Запрос" }),
    (error) => error instanceof Error && !(error instanceof BitrixWriteRejectedError));
});
