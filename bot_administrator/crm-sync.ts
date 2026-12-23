import {
  BitrixWriteRejectedError, type BitrixLead, type LeadFields, type LeadStage,
  type createBitrixLeadAdapter,
} from "../integrations/bitrix/index.mts";
import type { CrmOutbox, LeadIntent, LeadJob } from "./crm-outbox.ts";

type LeadAdapter = ReturnType<typeof createBitrixLeadAdapter>;

function requestLines(intent: LeadIntent) {
  const request = intent.request?.replace(/\s+/gu, " ").trim();
  return [
    ...(request ? [`Запрос из Telegram — ${request}`] : []),
    ...(intent.confirmation ? [intent.confirmation.replace(/\s+/gu, " ").trim()] : []),
  ];
}

function leadFields(intent: LeadIntent, lead?: BitrixLead): LeadFields {
  const fields: LeadFields = {};
  if (intent.name && intent.name !== lead?.name && (intent.nameSource !== "profile" || !lead?.name)) {
    fields.name = intent.name;
  }
  if (intent.phone && !lead?.phones.includes(intent.phone)) fields.phone = intent.phone;
  const previous = lead?.comments?.trim() ?? "";
  const existingLines = new Set(previous.split(/\r?\n/u));
  const additions = requestLines(intent).filter((line) => !existingLines.has(line));
  if (additions.length) fields.comments = [previous, ...additions].filter(Boolean).join("\n");
  return fields;
}

function workingStage(stages: readonly LeadStage[], id: string | undefined) {
  return stages.find((stage) => stage.id === id && stage.semantics === "P");
}

export function createCrmSync(
  adapter: LeadAdapter,
  outbox: CrmOutbox,
  botId: string,
  confirmedStageId: string | undefined,
  onSaved: (leadId: string) => void = () => {},
) {
  const withUser = <T>(userId: string, operation: () => Promise<T>) =>
    outbox.withUser(botId, userId, operation);

  function confirmStage(stages: readonly LeadStage[], job: LeadJob, current?: LeadStage) {
    if (!job.intent.confirmation) return undefined;
    const confirmedStage = workingStage(stages, confirmedStageId);
    if (!confirmedStage) throw new Error("Укажите существующую рабочую стадию подтверждения Bitrix24.");
    return !current || (current.id !== confirmedStage.id &&
      stages.indexOf(current) < stages.indexOf(confirmedStage)) ? confirmedStage.id : undefined;
  }

  async function complete(job: LeadJob, leadId?: string, verified = true) {
    await outbox.save({ ...job, targetLeadId: leadId, completed: true });
    if (verified && leadId) onSaved(leadId);
  }

  // The caller owns this user's lock while looking up a lead and sending a mutation.
  async function apply(job: LeadJob): Promise<boolean> {
    const { intent } = job;
    const identity = { botId, userId: intent.userId };
    const marker = `Telegram · update ${intent.updateId}`;
    let lead: BitrixLead | undefined;
    let stages: LeadStage[] | undefined;
    if (job.targetLeadId) {
      lead = await adapter.getLead(job.targetLeadId);
    } else {
      const known = await adapter.findTelegramLeads(identity);
      const matching = known.filter((candidate) => candidate.sourceDescription === marker);
      if (matching.length > 1) throw new Error("В CRM найдено более одного результата операции.");
      if (matching.length === 1) {
        // A create can commit even when its response or check was lost.
        lead = await adapter.getLead(matching[0].id);
      } else if (job.attemptedCreate) {
        // A negative lookup alone does not make a second create safe.
        return false;
      } else if (known.length > 0) {
        const directory = await adapter.listLeadStages();
        stages = directory;
        if (known.some((candidate) => !directory.some((stage) => stage.id === candidate.stageId))) {
          throw new Error("Не определена стадия существующего лида Bitrix24.");
        }
        const open = known.find((candidate) => workingStage(directory, candidate.stageId));
        if (open) lead = await adapter.getLead(open.id);
      }
      if (!lead && !intent.newRequest && !(intent.confirmation && known.length === 0)) {
        await complete(job);
        return true;
      }
    }

    if (!lead) {
      const fields = leadFields(intent);
      const stageId = intent.confirmation
        ? confirmStage(stages ?? await adapter.listLeadStages(), job)
        : undefined;
      await outbox.save({ ...job, attemptedCreate: true });
      try {
        lead = await adapter.createLead(identity, {
          ...fields, title: intent.name ? `Telegram — ${intent.name}` : "Обращение из Telegram",
          stageId, sourceDescription: marker,
        });
      } catch (error) {
        if (error instanceof BitrixWriteRejectedError) await outbox.save({ ...job, attemptedCreate: false });
        throw error;
      }
      await complete(job, lead.id);
      return true;
    }

    if (lead.originatorId !== `telegram-bot-${botId}` || lead.originId !== intent.userId) {
      throw new Error("Найденный лид не соответствует отправителю Telegram.");
    }
    const directory = stages ?? await adapter.listLeadStages();
    const currentStageId = lead.stageId;
    const currentStage = directory.find((stage) => stage.id === currentStageId);
    if (!currentStage) throw new Error("Не определена текущая стадия лида Bitrix24.");
    if (currentStage.semantics !== "P") {
      await complete(job, lead.id, false);
      return true;
    }
    const fields = leadFields(intent, lead);
    const stageId = confirmStage(directory, job, currentStage);
    if (stageId) fields.stageId = stageId;
    if (Object.keys(fields).length) {
      await outbox.save({ ...job, targetLeadId: lead.id });
      lead = await adapter.updateLead(lead.id, fields, { workingOnly: true });
    }
    await complete(job, lead.id);
    return true;
  }

  async function drainUser(userId: string) {
    for (const job of await outbox.pending(botId, userId)) {
      if (!await apply(job)) break;
    }
  }

  async function retryPending() {
    const users = new Set((await outbox.pending(botId)).map(({ intent }) => intent.userId));
    for (const userId of users) {
      try {
        await withUser(userId, () => drainUser(userId));
      } catch {
        console.warn("Операция Bitrix24 остаётся в очереди.");
      }
    }
  }

  return { withUser, drainUser, enqueue: (intent: LeadIntent) => outbox.enqueue(intent), retryPending };
}
