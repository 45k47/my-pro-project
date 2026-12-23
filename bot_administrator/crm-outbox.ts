import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export type LeadIntent = {
  id: string;
  updateId: number;
  botId: string;
  userId: string;
  name?: string;
  nameSource?: "dialogue" | "profile";
  request?: string;
  newRequest?: boolean;
  phone?: string;
  confirmation?: string;
};

export type LeadJob = {
  intent: LeadIntent;
  attemptedCreate?: boolean;
  targetLeadId?: string;
  completed?: boolean;
  revision?: number;
  recordedPhone?: boolean;
  recordedConfirmation?: boolean;
};

export type CrmOutbox = {
  enqueue(intent: LeadIntent): Promise<void>;
  get(id: string): Promise<LeadJob | undefined>;
  pending(botId: string, userId?: string): Promise<LeadJob[]>;
  save(job: LeadJob): Promise<void>;
  withUser<T>(botId: string, userId: string, operation: () => Promise<T>): Promise<T>;
};

export function serialQueue() {
  const pending = new Map<string, Promise<void>>();
  return async function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const job = (pending.get(key) ?? Promise.resolve()).then(operation);
    const settled = job.then(() => undefined, () => undefined);
    pending.set(key, settled);
    try {
      return await job;
    } finally {
      if (pending.get(key) === settled) pending.delete(key);
    }
  };
}

function assertSameUpdate(first: LeadIntent, second: LeadIntent) {
  if (first.id !== second.id || first.botId !== second.botId || first.userId !== second.userId || first.updateId !== second.updateId) {
    throw new Error("Идентификатор операции Bitrix24 уже относится к другому сообщению Telegram.");
  }
}

export function mergeCrmIntent(current: LeadJob, intent: LeadIntent): LeadJob {
  const stored = current.intent;
  assertSameUpdate(stored, intent);
  const preferredName = intent.nameSource === "dialogue" && stored.nameSource !== "dialogue";
  const name = intent.name && (preferredName || (!stored.name && !current.completed));
  const phone = intent.phone && !stored.phone && !current.recordedPhone;
  const confirmation = intent.confirmation && !stored.confirmation && !current.recordedConfirmation;
  const request = intent.request && !stored.request && (!current.completed || confirmation);
  const newRequest = intent.newRequest && !stored.newRequest && !current.completed;
  if (!name && !phone && !confirmation && !request && !newRequest) return current;

  return {
    ...current,
    intent: {
      ...stored,
      ...(name && { name: intent.name, nameSource: intent.nameSource }),
      ...(phone && { phone: intent.phone }),
      ...(confirmation && { confirmation: intent.confirmation }),
      ...(request && { request: intent.request }),
      ...(newRequest && { newRequest: true }),
    },
    completed: false,
    revision: (current.revision ?? 0) + 1,
  };
}

export function mergeCrmProgress(current: LeadJob, job: LeadJob): LeadJob {
  assertSameUpdate(current.intent, job.intent);
  if ((current.revision ?? 0) > (job.revision ?? 0)) {
    return { ...job, intent: current.intent, completed: false, revision: current.revision };
  }
  if (!job.completed) return job;

  const { id, updateId, botId, userId, nameSource, newRequest, phone, confirmation } = job.intent;
  const intent = { id, updateId, botId, userId, nameSource, newRequest };
  return {
    ...job, intent,
    recordedPhone: job.recordedPhone || !!phone,
    recordedConfirmation: job.recordedConfirmation || !!confirmation,
  };
}

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function createFileCrmOutbox(botDirectory: string): CrmOutbox {
  const directory = join(botDirectory, ".state", "bitrix");
  const serializeJob = serialQueue();
  const serializeUser = serialQueue();

  function jobPath(id: string): string {
    return join(directory, `${createHash("sha256").update(id).digest("hex")}.json`);
  }

  async function read(path: string): Promise<LeadJob | undefined> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as LeadJob;
    } catch (error) {
      if (missingFile(error)) return undefined;
      throw error;
    }
  }

  async function write(path: string, job: LeadJob) {
    const draft = join(directory, `.${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const holder = await open(draft, "wx", 0o600);
      try {
        await holder.writeFile(JSON.stringify(job));
        await holder.sync();
      } finally {
        await holder.close();
      }
      await rename(draft, path);
      if (process.platform !== "win32") {
        const parent = await open(directory, "r");
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      }
    } finally {
      await unlink(draft).catch((error: unknown) => {
        if (!missingFile(error)) throw error;
      });
    }
  }

  const get = (id: string) => read(jobPath(id));

  return {
    enqueue(intent) {
      const data = { ...intent };
      return serializeJob(data.id, async () => {
        const current = await get(data.id);
        const next = current ? mergeCrmIntent(current, data) : { intent: data };
        if (next !== current) await write(jobPath(data.id), next);
      });
    },
    get,
    async pending(botId, userId) {
      let files: string[];
      try {
        files = await readdir(directory);
      } catch (error) {
        if (missingFile(error)) return [];
        throw error;
      }
      const jobs = await Promise.all(files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .map((file) => read(join(directory, file))));
      return jobs.filter((job): job is LeadJob => !!job && !job.completed && job.intent.botId === botId &&
        (userId === undefined || job.intent.userId === userId))
        .sort((first, second) => first.intent.updateId - second.intent.updateId);
    },
    save(job) {
      const data = { ...job, intent: { ...job.intent } };
      return serializeJob(data.intent.id, async () => {
        const current = await get(data.intent.id);
        if (!current) throw new Error("Операция Bitrix24 отсутствует в очереди.");
        await write(jobPath(data.intent.id), mergeCrmProgress(current, data));
      });
    },
    withUser: (botId, userId, operation) => serializeUser(`${botId}:${userId}`, operation),
  };
}
