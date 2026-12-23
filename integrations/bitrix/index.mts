import { spawn } from "node:child_process";
import { resolve } from "node:path";

type Id = number | string;

export type TelegramIdentity = { botId: Id; userId: Id };

export type LeadFields = {
  title?: string;
  name?: string;
  lastName?: string;
  comments?: string;
  stageId?: string;
  phone?: string;
  sourceDescription?: string;
};

export type BitrixLead = {
  id: string;
  title: string;
  stageId: string;
  stageSemanticId: string | null;
  name: string | null;
  lastName: string | null;
  comments: string | null;
  phones: string[];
  sourceDescription: string | null;
  originatorId: string | null;
  originId: string | null;
};

export type LeadStage = {
  id: string;
  name: string;
  semantics: "P" | "S" | "F";
  sort: number;
};

export class BitrixWriteRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BitrixWriteRejectedError";
  }
}

type BridgeRequest =
  | { operation: "getLead"; params: { lead_id: Id } }
  | { operation: "listLeadStages"; params: Record<string, never> }
  | { operation: "findTelegramLeads"; params: { telegram: TelegramIdentity } }
  | { operation: "createLead"; params: { telegram: TelegramIdentity; fields: LeadFields } }
  | { operation: "updateLead"; params: { lead_id: Id; fields: LeadFields; working_only?: boolean } };

type BridgeResponse<T> = { ok: true; result: T } | { ok: false; error: string; writeRejected?: boolean };

function invoke<T>(
  botDirectory: string,
  webhook: string | undefined,
  operation: BridgeRequest["operation"],
  input: string,
): Promise<T> {
  const bridgePath = resolve(botDirectory, "../integrations/bitrix/bridge.py");
  const args = ["-B", "-E", "-X", "utf8", bridgePath];
  if (!webhook) args.push("--env-file", resolve(botDirectory, ".env"));

  return new Promise((resolveResult, reject) => {
    const isWrite = operation === "createLead" || operation === "updateLead";
    const failed = () => new Error(isWrite
      ? "Мост Bitrix24 не подтвердил завершение операции. Проверьте CRM перед повтором."
      : "Мост Bitrix24 не вернул результат. Проверьте наличие Python 3.9+ и доступность портала.");
    const child = spawn(process.platform === "win32" ? "python" : "python3", args, {
      env: { ...process.env, BITRIX_WEBHOOK_URL: webhook },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 120_000,
      windowsHide: true,
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 8 * 1024 * 1024) {
        child.kill();
        reject(failed());
      }
    });
    child.once("error", () => reject(failed()));
    child.stdin.on("error", () => { /* The child result or exit code supplies the error. */ });
    child.once("close", (code) => {
      let response: BridgeResponse<T>;
      try {
        response = JSON.parse(output) as BridgeResponse<T>;
      } catch {
        reject(failed());
        return;
      }
      if (code === 0 && response?.ok === true && "result" in response) {
        resolveResult(response.result);
      } else if (code === 1 && response?.ok === false && typeof response.error === "string") {
        reject(isWrite && response.writeRejected === true
          ? new BitrixWriteRejectedError(response.error)
          : new Error(response.error));
      } else {
        reject(failed());
      }
    });
    child.stdin.end(input, "utf8");
  });
}

function exactId(id: Id): string {
  if (typeof id === "number" && (!Number.isSafeInteger(id) || id <= 0)) {
    throw new Error("ID должен быть положительным безопасным целым. Большие ID передавайте десятичной строкой.");
  }
  return String(id);
}

function exactTelegramIds(telegram: TelegramIdentity) {
  return { botId: exactId(telegram.botId), userId: exactId(telegram.userId) };
}

export function createBitrixLeadAdapter(
  botDirectory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const webhook = env.BITRIX_WEBHOOK_URL?.trim();
  let pending = Promise.resolve();

  async function run<T>(request: BridgeRequest): Promise<T> {
    const input = JSON.stringify(request);
    const result = pending.then(() => invoke<T>(botDirectory, webhook, request.operation, input));
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  return {
    getLead: async (id: Id) => run<BitrixLead>({ operation: "getLead", params: { lead_id: exactId(id) } }),
    listLeadStages: () => run<LeadStage[]>({ operation: "listLeadStages", params: {} }),
    findTelegramLeads: async (telegram: TelegramIdentity) =>
      run<BitrixLead[]>({ operation: "findTelegramLeads", params: { telegram: exactTelegramIds(telegram) } }),
    createLead: async (telegram: TelegramIdentity, fields: LeadFields & { title: string }) =>
      run<BitrixLead>({ operation: "createLead", params: { telegram: exactTelegramIds(telegram), fields } }),
    updateLead: async (id: Id, fields: LeadFields, options?: { workingOnly?: boolean }) =>
      run<BitrixLead>({
        operation: "updateLead",
        params: { lead_id: exactId(id), fields, working_only: options?.workingOnly },
      }),
  };
}
