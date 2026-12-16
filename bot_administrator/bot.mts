import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createTelegramBot, POLL_SECONDS, readBotConfig, TelegramError, type PreparedTelegramReply, type TelegramUpdate } from "./telegram-runtime.ts";

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

async function runBot(bot: Awaited<ReturnType<typeof createTelegramBot>>) {
  let pending: { updateId: number; reply: PreparedTelegramReply | undefined } | undefined;
  let connected = false;
  let offset = 0;
  while (!shutdown.signal.aborted) {
    try {
      if (!connected) {
        const identity = await bot.telegram<{ username: string }>("getMe");
        console.log(`Telegram подтвердил подключение @${identity.username}.`);
        connected = true;
      }

      const updates = await bot.telegram<TelegramUpdate[]>("getUpdates", {
        offset,
        timeout: POLL_SECONDS,
        allowed_updates: ["message"],
      });
      for (const update of updates) {
        if (pending?.updateId !== update.update_id) {
          pending = { updateId: update.update_id, reply: await bot.prepare(update) };
        }
        if (pending.reply) await bot.send(pending.reply);
        pending = undefined;
        offset = update.update_id + 1;
      }
    } catch (error) {
      if (shutdown.signal.aborted) return;
      if (!(error instanceof TelegramError)) throw error;
      if (error.status > 0 && error.status < 500 && error.status !== 429) throw error;
      console.warn("Telegram временно недоступен. Повторяю запрос.");
      await delay(error.retryAfterSeconds * 1_000, undefined, { signal: shutdown.signal });
    }
  }
}

async function main() {
  const config = await readFile(new URL(".env", import.meta.url), "utf8").catch(() => "");
  const env = { ...parseEnv(config), ...process.env };
  let credentials;
  try {
    credentials = readBotConfig(env);
  } catch (error) {
    if (error instanceof Error) console.error(error.message);
    process.exitCode = 1;
    return;
  }
  if (!credentials.assemblyKey) console.warn("Для голосовых сообщений настройте ASSEMBLYAI_API_KEY в .env бота.");

  try {
    const bot = await createTelegramBot(credentials, dirname(fileURLToPath(import.meta.url)), shutdown.signal);
    await runBot(bot);
  } catch (error) {
    if (shutdown.signal.aborted) return;
    const status = error instanceof TelegramError ? error.status : undefined;
    if (status === 401 || status === 404) {
      console.error("Telegram отклонил токен бота.");
    } else if (status === 409) {
      console.error("Telegram сообщил о конфликте. Проверьте, работает ли другой экземпляр этого бота или настроен ли webhook.");
    } else {
      console.error(`Бот остановлен. Проверьте конфигурацию и доступность сервисов. Код Telegram API: ${status || "недоступен"}.`);
    }
    process.exitCode = 1;
  }
}

await main();
