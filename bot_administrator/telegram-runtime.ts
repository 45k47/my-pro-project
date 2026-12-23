import { loadAssistant, type ChatMessage } from "./assistant.ts";
import { createVoiceTranscriber } from "./voice-transcription.ts";
import { createBitrixLeadAdapter } from "../integrations/bitrix/index.mts";
import type { CrmOutbox, LeadIntent } from "./crm-outbox.ts";
import { createCrmSync } from "./crm-sync.ts";
import { readLeadDialogue, type LeadTelegramContact, type LeadTelegramUser } from "./lead-dialogue.ts";

type Voice = { file_id: string; file_size?: number };

export type TelegramUpdate = {
  update_id: number;
  message?: {
    text?: string;
    voice?: Voice;
    contact?: LeadTelegramContact;
    chat: { id: number; type: string };
    from?: LeadTelegramUser;
  };
};

type TelegramResult<T> =
  | { ok: true; result: T }
  | { ok: false; error_code: number; parameters?: { retry_after?: number } };

export type PreparedTelegramReply = { chatId: number; text: string; context?: ChatMessage[] };

export class TelegramError extends Error {
  constructor(public status: number, public retryAfterSeconds = 2) {
    super(`Telegram API: ${status}`);
  }
}

export class CrmOutboxError extends Error {}

export const POLL_SECONDS = 25;
const HISTORY_LIMIT = 5;
const MAX_VOICE_BYTES = 20 * 1024 * 1024;

export function readBotConfig(env: Record<string, string | undefined>) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  const appUrl = env.APP_API_URL?.trim();
  const appKey = env.APP_API_KEY?.trim();
  if (!token || !apiKey || !appUrl || !appKey) {
    const missing = [!token && "TELEGRAM_BOT_TOKEN", !apiKey && "OPENROUTER_API_KEY", !appUrl && "APP_API_URL", !appKey && "APP_API_KEY"].filter(Boolean);
    throw new Error(`Укажите ${missing.join(", ")}.`);
  }
  return {
    token, apiKey, appUrl, appKey, assemblyKey: env.ASSEMBLYAI_API_KEY?.trim(),
    bitrixWebhook: env.BITRIX_WEBHOOK_URL?.trim(),
    confirmedStageId: env.BITRIX_CONFIRMED_STAGE_ID?.trim() || "PROCESSED",
  };
}

export async function createTelegramBot(
  config: ReturnType<typeof readBotConfig>,
  botDirectory: string,
  shutdown: AbortSignal,
  outbox?: CrmOutbox,
) {
  const { token, apiKey, appUrl, appKey, assemblyKey, bitrixWebhook, confirmedStageId } = config;
  const botId = token.split(":", 1)[0];
  if (bitrixWebhook && (!outbox || !/^[1-9][0-9]*$/u.test(botId))) {
    throw new Error("Не удалось настроить очередь Bitrix24 для Telegram-бота.");
  }
  const bitrix = bitrixWebhook ? createBitrixLeadAdapter(botDirectory, { BITRIX_WEBHOOK_URL: bitrixWebhook }) : undefined;
  const crm = bitrix && outbox
    ? createCrmSync(bitrix, outbox, botId, confirmedStageId, (id) => console.log(`Bitrix24 подтвердил лид №${id}.`))
    : undefined;
  const answer = await loadAssistant(apiKey, appUrl, appKey, botDirectory);
  const transcribe = assemblyKey ? createVoiceTranscriber(assemblyKey) : undefined;
  const chats = new Map<number, ChatMessage[]>();
  const unpersistedConfirmations = new Map<number, { intent: LeadIntent; reply: PreparedTelegramReply }>();

  async function checkCrmReady() {
    if (!bitrix || !crm) return false;
    const stages = await bitrix.listLeadStages();
    return stages.some((stage) => stage.id === confirmedStageId && stage.semantics === "P");
  }

  function withUser<T>(update: TelegramUpdate, operation: () => Promise<T>): Promise<T> {
    const userId = update.message?.from?.id;
    return crm && typeof userId === "number" && Number.isSafeInteger(userId) && userId > 0
      ? crm.withUser(String(userId), operation)
      : operation();
  }

  async function drainCrm(userId: string) {
    try {
      await crm?.drainUser(userId);
    } catch {
      console.warn("Обращение Bitrix24 остаётся в очереди.");
    }
  }

  function startCrmRecovery() {
    if (!crm) return () => {};
    let recovering = false;
    const recover = async () => {
      if (recovering || shutdown.aborted) return;
      recovering = true;
      try {
        await crm.retryPending();
      } catch {
        console.warn("Не удалось проверить очередь Bitrix24.");
      } finally {
        recovering = false;
      }
    };
    const timer = setInterval(() => void recover(), 30_000).unref();
    void recover();
    return () => clearInterval(timer);
  }

  async function resumeConfirmation(updateId: number) {
    const pending = unpersistedConfirmations.get(updateId);
    if (!pending || !crm) return undefined;
    try {
      await crm.enqueue(pending.intent);
    } catch {
      throw new CrmOutboxError("Не удалось сохранить подтверждение в очереди Bitrix24.");
    }
    unpersistedConfirmations.delete(updateId);
    await drainCrm(pending.intent.userId);
    return pending.reply;
  }

  async function telegram<T>(method: string, body: object = {}): Promise<T> {
    let response: Response | undefined;
    let data: TelegramResult<T>;
    try {
      response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([shutdown, AbortSignal.timeout((POLL_SECONDS + 10) * 1_000)]),
      });
      data = (await response.json()) as TelegramResult<T>;
    } catch {
      throw new TelegramError(response?.ok ? 0 : (response?.status ?? 0));
    }

    if (!data.ok) throw new TelegramError(data.error_code, data.parameters?.retry_after);
    if (!response.ok) throw new TelegramError(response.status);
    return data.result;
  }

  async function transcribeVoice(voice: Voice, transcriber: ReturnType<typeof createVoiceTranscriber>) {
    if ((voice.file_size ?? 0) > MAX_VOICE_BYTES) throw new Error("Voice exceeds the Telegram download limit");

    const file = await telegram<{ file_path?: string; file_size?: number }>("getFile", { file_id: voice.file_id });
    const segments = file.file_path?.split("/");
    if (!segments?.length || segments.some((part) => !part || part === "." || part === "..") || (file.file_size ?? 0) > MAX_VOICE_BYTES) {
      throw new Error("Telegram did not provide a downloadable voice file");
    }

    const response = await fetch(`https://api.telegram.org/file/bot${token}/${segments.map(encodeURIComponent).join("/")}`, {
      redirect: "error",
      signal: AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_VOICE_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Could not download voice file");
    }

    const audio = Buffer.from(await response.arrayBuffer());
    if (!audio.length || audio.length > MAX_VOICE_BYTES) throw new Error("Invalid voice file size");
    shutdown.throwIfAborted();
    const text = await transcriber(audio);
    shutdown.throwIfAborted();
    console.log("Голосовое сообщение расшифровано.");
    return text;
  }

  async function prepare(update: TelegramUpdate): Promise<PreparedTelegramReply | undefined> {
    const resumed = await resumeConfirmation(update.update_id);
    if (resumed) return resumed;
    const message = update.message;
    const user = message?.from;
    if (message?.chat?.type !== "private" || !Number.isSafeInteger(message.chat.id)
      || !user || user.is_bot || !Number.isSafeInteger(user.id) || user.id < 1) return;
    const chatId = message.chat.id;
    let content = typeof message.text === "string" ? message.text.trim() : undefined;
    const voice = typeof message.voice?.file_id === "string" ? message.voice : undefined;
    const ownContact = message.contact?.user_id === user.id ? message.contact : undefined;
    if (!content && !voice && !ownContact) return;

    if (!content && voice && transcribe) {
      try {
        content = await transcribeVoice(voice, transcribe);
      } catch (error) {
        if (shutdown.aborted) throw error;
        console.warn("Не удалось расшифровать голосовое сообщение.");
      }
    }
    if (!content && !ownContact) return { chatId, text: "Не удалось расшифровать голосовое. Пожалуйста, отправьте вопрос текстом." };

    const previousAssistant = chats.get(chatId)?.findLast(({ role }) => role === "assistant")?.content;
    const dialogue = readLeadDialogue(content ?? "", user, previousAssistant, ownContact);
    const intent: LeadIntent = {
      id: `${botId}:${update.update_id}`, updateId: update.update_id, botId, userId: String(user.id),
      name: dialogue.name, nameSource: dialogue.nameSource, request: dialogue.request,
      newRequest: dialogue.newRequest, phone: dialogue.phone,
      confirmation: dialogue.purchaseConfirmation ? `Клиент подтвердил покупку — ${dialogue.purchaseConfirmation}` : undefined,
    };
    if (crm && (intent.request || intent.phone || intent.nameSource === "dialogue" || intent.confirmation)) {
      try {
        await crm.enqueue(intent);
      } catch {
        throw new CrmOutboxError("Не удалось сохранить обращение в очереди Bitrix24.");
      }
    }
    const userMessage: ChatMessage = {
      role: "user",
      content: content || (dialogue.phone ? `Телефон для связи: ${dialogue.phone}` : "Номер телефона не распознан."),
    };
    const context = [...(chats.get(chatId) ?? []), userMessage].slice(-HISTORY_LIMIT);
    const text = dialogue.invalidPhone
      ? "Уточните, пожалуйста, номер телефона целиком. Если используете международный формат, укажите код страны."
      : await answer(context, shutdown, crm ? async (booking) => {
        const confirmed: LeadIntent = {
          ...intent, name: booking.name, nameSource: "dialogue", phone: booking.phone,
          confirmation: `Подтверждена запись №${booking.id} — ${booking.service}, ${booking.master}, ${booking.date} в ${booking.time}.`,
        };
        try {
          await crm.enqueue(confirmed);
        } catch {
          unpersistedConfirmations.set(update.update_id, {
            intent: confirmed,
            reply: { chatId, text: confirmed.confirmation!, context },
          });
          throw new CrmOutboxError("Не удалось сохранить подтверждение в очереди Bitrix24.");
        }
      } : undefined);
    const reply = { chatId, text, context };
    const unpersisted = unpersistedConfirmations.get(update.update_id);
    if (unpersisted) {
      unpersisted.reply = reply;
      return resumeConfirmation(update.update_id);
    }
    await drainCrm(intent.userId);
    return reply;
  }

  async function send(reply: PreparedTelegramReply) {
    try {
      await telegram("sendMessage", { chat_id: reply.chatId, text: reply.text });
    } catch (error) {
      if (!(error instanceof TelegramError) || ![400, 403].includes(error.status)) throw error;
      console.warn(`Telegram отклонил ответ (${error.status}).`);
      return false;
    }
    if (reply.context) {
      const assistantMessage: ChatMessage = { role: "assistant", content: reply.text };
      chats.set(reply.chatId, [...reply.context, assistantMessage].slice(-HISTORY_LIMIT));
    }
    console.log("Ответ администратора отправлен.");
    return true;
  }

  return { prepare, send, telegram, withUser, startCrmRecovery, checkCrmReady };
}
