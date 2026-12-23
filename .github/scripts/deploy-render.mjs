import { setTimeout as delay } from "node:timers/promises";
import { telegramWebhookSecret } from "../../bot_administrator/webhook-secret.mjs";

const renderBase = "https://api.render.com/v1";
const runtimeKeys = ["APP_API_URL", "APP_API_KEY", "TELEGRAM_BOT_TOKEN", "OPENROUTER_API_KEY", "ASSEMBLYAI_API_KEY", "BITRIX_WEBHOOK_URL"];
const errorStates = new Set(["deactivated", "build_failed", "update_failed", "canceled", "pre_deploy_failed"]);

function checkedUrl(value, label) {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
}

async function request(url, label, options = {}, expected = [200]) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new Error(`${label} could not be reached.`);
  }
  if (!expected.includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} returned HTTP ${response.status}.`);
  }
  return response;
}

async function json(response, label) {
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} did not return valid JSON.`);
  }
}

async function main() {
  const missing = [...runtimeKeys, "RENDER_API_KEY", "RENDER_DEPLOY_HOOK_URL", "GITHUB_SHA", "GITHUB_REPOSITORY", "GITHUB_ACTIONS_TOKEN"]
    .filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing deployment configuration: ${missing.join(", ")}.`);

  const hook = checkedUrl(process.env.RENDER_DEPLOY_HOOK_URL, "Render deploy hook");
  const match = hook.pathname.match(/^\/deploy\/(srv-[a-zA-Z0-9]+)\/?$/);
  if (hook.origin !== renderBase.replace("/v1", "") || !match) throw new Error("Render deploy hook does not identify a web service.");
  const origin = checkedUrl(process.env.APP_API_URL, "APP_API_URL");
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error("APP_API_URL must be the HTTPS origin of the Render service.");
  }
  const commitId = process.env.GITHUB_SHA;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!/^[a-f0-9]{40}$/.test(commitId) || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid GitHub revision configuration.");
  const mainRef = await json(await request(`https://api.github.com/repos/${repository}/git/ref/heads/main`, "GitHub main revision", {
    headers: { Authorization: `Bearer ${process.env.GITHUB_ACTIONS_TOKEN}` },
  }), "GitHub main revision");
  if (mainRef.object?.sha !== commitId) {
    console.log("Skipping outdated deploy; GitHub main has advanced.");
    return;
  }
  const servicePath = `/services/${match[1]}`;
  const renderHeaders = { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, "Content-Type": "application/json" };
  const render = (path, label, method = "GET", body, expected) => request(`${renderBase}${servicePath}${path}`, label, {
    headers: renderHeaders, method, ...(body && { body: JSON.stringify(body) }),
  }, expected);

  const service = await json(await render("", "Render service lookup"), "Render service lookup");
  const details = service.serviceDetails ?? {};
  const repo = typeof service.repo === "string" ? service.repo.replace(/\.git\/?$/, "").replace(/\/$/, "").toLowerCase() : "";
  if (service.type !== "web_service" || (details.runtime ?? details.env) !== "node" || service.branch !== "main" ||
    repo !== `https://github.com/${repository.toLowerCase()}` ||
    checkedUrl(details.url, "Render service URL").origin !== origin.origin) {
    throw new Error("The deploy hook, repository, branch or APP_API_URL do not match the existing Render Node web service.");
  }

  const rootDir = (service.rootDir ?? "").replace(/^\.\//, "").replace(/\/$/, "");
  if (rootDir && rootDir !== "project") throw new Error("Unsupported working directory for the existing Render service.");
  if (rootDir && details.preDeployCommand) throw new Error("Existing pre-deploy command needs review before changing the working directory.");
  const buildCommand = "npm ci --prefix project --include=dev && npm ci --prefix bot_administrator --omit=dev && npm --prefix project run build:render";
  const startCommand = "npm --prefix project run start:render";

  for (const name of [...runtimeKeys, "NODE_VERSION"]) {
    const value = name === "NODE_VERSION" ? "22" : process.env[name];
    const updated = await render(`/env-vars/${name}`, `Render environment update for ${name}`, "PUT", { value }, [200, 201, 204]);
    await updated.body?.cancel().catch(() => {});
  }
  const current = details.envSpecificDetails ?? {};
  const autoDeployOff = (service.autoDeployTrigger ?? (service.autoDeploy === "no" ? "off" : "commit")) === "off";
  if (rootDir || !autoDeployOff || current.buildCommand !== buildCommand || current.startCommand !== startCommand) {
    const configured = await render("", "Render service configuration", "PATCH", {
      rootDir: "",
      autoDeployTrigger: "off",
      serviceDetails: { envSpecificDetails: { buildCommand, startCommand } },
    });
    await configured.body?.cancel().catch(() => {});
  }

  const initial = await json(await render("/deploys", "Render deploy trigger", "POST", { commitId }, [201, 202]), "Render deploy trigger");
  if (typeof initial.id !== "string" || !/^dep-[a-zA-Z0-9]+$/.test(initial.id)) throw new Error("Render returned no deploy ID.");
  console.log(`Render accepted ${commitId} (${initial.id}).`);

  const deadline = Date.now() + 20 * 60_000;
  let live = false;
  let previousStatus;
  while (Date.now() < deadline) {
    const deploy = await json(await render(`/deploys/${initial.id}`, "Render deploy status"), "Render deploy status");
    if (deploy.status !== previousStatus && /^[a-z_]+$/.test(deploy.status)) console.log(`Render deploy: ${deploy.status}.`);
    if (errorStates.has(deploy.status)) throw new Error(`Render deploy ended in ${deploy.status}.`);
    if (deploy.status === "live") {
      if (deploy.commit?.id !== commitId) throw new Error("Render reports a different live commit.");
      live = true;
      break;
    }
    previousStatus = deploy.status;
    await delay(10_000);
  }
  if (!live) throw new Error("Render did not finish this deploy within 20 minutes.");

  const webhookUrl = new URL("/api/telegram/webhook", origin);
  const healthUrl = new URL(webhookUrl);
  healthUrl.searchParams.set("check", "crm");
  const ready = await json(await request(healthUrl, "Webhook and CRM health", {
    headers: { Authorization: `Bearer ${process.env.APP_API_KEY}` },
  }), "Webhook and CRM health");
  if (ready.ready !== true || ready.commit !== commitId) throw new Error("Webhook health does not report the new live commit.");
  if (ready.crmReady !== true || !Number.isSafeInteger(ready.crmPending) || ready.crmPending < 0) {
    throw new Error("Webhook health does not confirm the working CRM stage and durable queue.");
  }
  console.log(`CRM stage is ready; ${ready.crmPending} pending operation(s) in the durable queue.`);

  const unauthenticated = await request(healthUrl, "CRM health authorization check", {}, [401]);
  await unauthenticated.body?.cancel().catch(() => {});

  const privatePaths = [
    "/.env", "/.env.local", "/bot_administrator/.env", "/.state/bitrix", "/bot_administrator/.state/bitrix",
  ];
  await Promise.all(privatePaths.map(async (path) => {
    const result = await request(new URL(path, origin), `Private path check ${path}`, {}, [403, 404]);
    await result.body?.cancel().catch(() => {});
  }));
  console.log("Private environment and CRM queue paths are not served publicly.");

  const services = await json(await request(new URL("/api/services", origin), "Application API check"), "Application API check");
  if (!Array.isArray(services)) throw new Error("Application API did not return a service list.");

  const secret = telegramWebhookSecret(process.env.TELEGRAM_BOT_TOKEN);
  const probe = await request(webhookUrl, "Webhook authentication probe", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret, "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: -1 }),
  }, [400]);
  await probe.body?.cancel().catch(() => {});

  const telegram = async (method, body) => {
    const label = `Telegram ${method}`;
    const result = await json(await request(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, label, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), label);
    if (result.ok !== true) throw new Error(`${label} was rejected.`);
    return result.result;
  };
  await telegram("setWebhook", { url: webhookUrl.href, secret_token: secret, allowed_updates: ["message"], max_connections: 1, drop_pending_updates: false });
  const currentWebhook = await telegram("getWebhookInfo", {});
  if (currentWebhook.url !== webhookUrl.href) throw new Error("Telegram did not retain the deployed webhook URL.");
  console.log(`Render is live on ${commitId}; Telegram verified the webhook URL.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Deployment failed.");
  process.exitCode = 1;
}
