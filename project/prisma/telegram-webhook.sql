CREATE TABLE IF NOT EXISTS "TelegramWebhookUpdate" (
    "id" TEXT PRIMARY KEY,
    "leaseUntil" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replyText" TEXT,
    "completed" BOOLEAN NOT NULL DEFAULT FALSE,
    "sentAt" TIMESTAMP(3)
);

CREATE INDEX IF NOT EXISTS "TelegramWebhookUpdate_sentAt_idx"
    ON "TelegramWebhookUpdate"("sentAt");

CREATE TABLE IF NOT EXISTS "TelegramCrmJob" (
    "id" TEXT PRIMARY KEY,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "updateId" BIGINT NOT NULL,
    "completed" BOOLEAN NOT NULL DEFAULT FALSE,
    "job" JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS "TelegramCrmJob_botId_completed_userId_updateId_idx"
    ON "TelegramCrmJob"("botId", "completed", "userId", "updateId");

CREATE TABLE IF NOT EXISTS "TelegramCrmUserLease" (
    "id" TEXT PRIMARY KEY,
    "owner" TEXT NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3) NOT NULL
);
