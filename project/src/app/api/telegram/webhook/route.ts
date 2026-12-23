import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { NextResponse } from "next/server";
import { createTelegramBot, readBotConfig, type TelegramUpdate } from "@bot/telegram-runtime.ts";
import { telegramWebhookSecret } from "@bot/webhook-secret.mjs";
import { botApiAuthError } from "@/lib/bot-api-auth";
import { createPostgresCrmOutbox } from "@/lib/crm-outbox";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const leaseMilliseconds = 5 * 60_000;
let bot: ReturnType<typeof createTelegramBot> | undefined;

function getBot(config: ReturnType<typeof readBotConfig>) {
  bot ??= createTelegramBot(
    config, resolve(process.cwd(), "../bot_administrator"), new AbortController().signal,
    config.bitrixWebhook ? createPostgresCrmOutbox() : undefined,
  ).then((instance) => {
    instance.startCrmRecovery();
    return instance;
  })
    .catch((error) => {
      bot = undefined;
      throw error;
    });
  return bot;
}

function unavailable() {
  return NextResponse.json({ error: "Telegram webhook temporarily unavailable" }, { status: 503 });
}

export async function GET(request: Request) {
  const authError = botApiAuthError(request);
  if (authError) return authError;

  try {
    const config = readBotConfig(process.env);
    if (!config.assemblyKey) return unavailable();
    const activeBot = await getBot(config);
    const checkCrm = new URL(request.url).searchParams.get("check") === "crm";
    const latest = await prisma.telegramWebhookUpdate.findFirst({
      where: { sentAt: { not: null } },
      orderBy: { sentAt: "desc" },
      select: { sentAt: true },
    });
    const status = { ready: true, commit: process.env.RENDER_GIT_COMMIT ?? null, lastReplyAt: latest?.sentAt ?? null };
    if (!checkCrm) return NextResponse.json(status);

    const botId = config.token.split(":", 1)[0];
    const [crmReady, crmPending] = await Promise.all([
      activeBot.checkCrmReady(),
      prisma.telegramCrmJob.count({ where: { botId, completed: false } }),
    ]);
    return NextResponse.json({ ...status, crmReady, crmPending });
  } catch {
    return unavailable();
  }
}

export async function POST(request: Request) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return unavailable();
  const expected = Buffer.from(telegramWebhookSecret(token));
  const supplied = Buffer.from(request.headers.get("x-telegram-bot-api-secret-token") ?? "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const update = await request.json().catch(() => null) as TelegramUpdate | null;
  if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return NextResponse.json({ error: "Invalid Telegram update" }, { status: 400 });
  }
  if (update.message?.chat?.type !== "private" || !Number.isSafeInteger(update.message.chat.id) || update.message.from?.is_bot) {
    return NextResponse.json({ ok: true });
  }

  const id = `${token.split(":", 1)[0]}:${update.update_id}`;
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + leaseMilliseconds);
  let claimed = false;
  try {
    const receipt = await prisma.telegramWebhookUpdate.upsert({ where: { id }, create: { id }, update: {} });
    if (receipt.completed) return NextResponse.json({ ok: true });

    const claimTime = new Date();
    const claim = await prisma.telegramWebhookUpdate.updateMany({
      where: { id, completed: false, leaseUntil: { lte: claimTime } },
      data: { leaseUntil },
    });
    if (claim.count !== 1) return unavailable();
    claimed = true;

    const activeBot = await getBot(readBotConfig(process.env));
    const chatId = update.message.chat.id;
    return await activeBot.withUser(update, async () => {
      const claimedReceipt = await prisma.telegramWebhookUpdate.findUniqueOrThrow({ where: { id } });
      if (Date.now() >= leaseUntil.getTime()) return unavailable();
      const reply = claimedReceipt.replyText === null
        ? await activeBot.prepare(update)
        : { chatId, text: claimedReceipt.replyText };
      let sentAt: Date | undefined;
      if (reply) {
        const prepared = await prisma.telegramWebhookUpdate.updateMany({
          where: { id, leaseUntil, completed: false },
          data: { replyText: reply.text },
        });
        if (prepared.count !== 1 || Date.now() >= leaseUntil.getTime()) return unavailable();
        if (await activeBot.send(reply)) sentAt = new Date();
      }

      const finished = await prisma.telegramWebhookUpdate.updateMany({
        where: { id, leaseUntil, completed: false },
        data: { completed: true, replyText: null, sentAt },
      });
      return finished.count === 1 ? NextResponse.json({ ok: true }) : unavailable();
    });
  } catch {
    if (claimed) {
      await prisma.telegramWebhookUpdate.updateMany({ where: { id, leaseUntil }, data: { leaseUntil: new Date() } }).catch(() => {});
    }
    console.warn("Не удалось обработать Telegram webhook. Telegram повторит запрос.");
    return unavailable();
  }
}
