import { loadAssistant, type ChatMessage } from "./assistant.ts";
import { createVoiceTranscriber } from "./voice-transcription.ts";

type Voice = { file_id: string; file_size?: number };

export type TelegramUpdate = {
  update_id: number;
  message?: {
    text?: string;
    voice?: Voice;
    chat: { id: number; type: string };
    from?: { is_bot: boolean };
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
  return { token, apiKey, appUrl, appKey, assemblyKey: env.ASSEMBLYAI_API_KEY?.trim() };
}

export async function createTelegramBot(
  config: ReturnType<typeof readBotConfig>,
  botDirectory: string,
  shutdown: AbortSignal,
) {
  const { token, apiKey, appUrl, appKey, assemblyKey } = config;
  const answer = await loadAssistant(apiKey, appUrl, appKey, botDirectory);
  const transcribe = assemblyKey ? createVoiceTranscriber(assemblyKey) : undefined;
  const chats = new Map<number, ChatMessage[]>();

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
    const message = update.message;
    if (message?.chat?.type !== "private" || !Number.isSafeInteger(message.chat.id) || message.from?.is_bot) return;
    const chatId = message.chat.id;
    let content = typeof message.text === "string" ? message.text.trim() : undefined;
    const voice = typeof message.voice?.file_id === "string" ? message.voice : undefined;
    if (!content && !voice) return;

    if (!content && voice && transcribe) {
      try {
        content = await transcribeVoice(voice, transcribe);
      } catch (error) {
        if (shutdown.aborted) throw error;
        console.warn("Не удалось расшифровать голосовое сообщение.");
      }
    }
    if (!content) return { chatId, text: "Не удалось расшифровать голосовое. Пожалуйста, отправьте вопрос текстом." };

    const userMessage: ChatMessage = { role: "user", content };
    const context = [...(chats.get(chatId) ?? []), userMessage].slice(-HISTORY_LIMIT);
    return { chatId, text: await answer(context, shutdown), context };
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

  return { prepare, send, telegram };
}
