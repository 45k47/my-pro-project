CREATE TABLE IF NOT EXISTS "TelegramWebhookUpdate" (
    "id" TEXT PRIMARY KEY,
    "leaseUntil" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replyText" TEXT,
    "completed" BOOLEAN NOT NULL DEFAULT FALSE,
    "sentAt" TIMESTAMP(3)
);

CREATE INDEX IF NOT EXISTS "TelegramWebhookUpdate_sentAt_idx"
    ON "TelegramWebhookUpdate"("sentAt");
