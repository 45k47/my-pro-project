import { createHmac } from "node:crypto";

/** @param {string} token */
export function telegramWebhookSecret(token) {
  return createHmac("sha256", token).update("proservice:telegram-webhook:v1").digest("hex");
}
