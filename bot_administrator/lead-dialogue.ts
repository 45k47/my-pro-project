export type LeadTelegramUser = {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
};

export type LeadTelegramContact = { phone_number: string; user_id?: number };

export type LeadDialogue = {
  name?: string;
  nameSource?: "dialogue" | "profile";
  request?: string;
  newRequest: boolean;
  phone?: string;
  invalidPhone: boolean;
  purchaseConfirmation?: string;
};

const phonePrompt = /(?:укажите|пришлите|сообщите|подскажите|уточните|нуж(?:ен|ны)).{0,55}(?:телефон|номер для связи)|(?:provide|share|send|need).{0,35}(?:phone|mobile number)/iu;
const namePrompt = /(?:укажите|пришлите|сообщите|подскажите|уточните).{0,45}(?:сво[её] имя|ваше имя|имя клиента)|как к вам обращаться|(?:provide|share|send).{0,35}your name/iu;
const dateOrTime = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}[.\/-]\d{1,2}(?:[.\/-]\d{2,4})?|\d{1,2}:\d{2})$/u;
const phoneNumber = /\+?\(?[0-9](?:[0-9\p{Zs}().-]*[0-9])?\)?(?![\p{L}\p{N}])/gu;
const phoneLabel = /(?<![\p{L}\p{N}])(?:мой\s+(?:телефон|номер(?:\s+телефона)?)|тел(?:ефон)?\.?\s*:|номер\s*(?:для связи)?\s*:|my\s+(?:phone(?: number)?|number)|(?:phone|mobile)\s*:|(?:телефон|номер для связи|phone number)\s+(?=\+?\(?[0-9]))(?!\p{L})/giu;
type Span = { start: number; end: number };
type PhoneObservation = { phone?: string; invalidPhone: boolean; span?: Span };

export function normalizeSuppliedPhone(value: string): string | undefined {
  const phoneText = value.trim();
  if (!/^\+?\(?[0-9][0-9\p{Zs}().-]*$/u.test(phoneText) || dateOrTime.test(phoneText)) return undefined;
  const digits = phoneText.replace(/[^0-9]/g, "");
  if (digits.length < 7 || digits.length > 15 || (phoneText.startsWith("+") && digits.startsWith("0"))) return undefined;
  return phoneText.startsWith("+") ? `+${digits}` : digits;
}

function isAnotherPhone(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 80), start);
  const after = text.slice(end, end + 50);
  return /(?<!\p{L})(?:(?:не\s+мой|не\s+моя|ваш|твой|чужой|е[её]|его|их)\s+(?:(?:контактный|мобильный)\s+)?(?:телефон|номер)(?:\s+телефона)?|(?:телефон|номер)\s+(?:салона|студии|подруги|друга|мастера|администратора|компании|мамы|папы|мужа|жены)|(?:your|his|her|their|not my)\s+(?:phone(?: number)?|number))\s*[:=—-]?\s*$/iu.test(before)
    || /^[\s,，—-]*(?:это\s+)?(?:не мой (?:номер|телефон)|(?:телефон|номер)\s+(?:салона|студии|подруги|друга|мастера|администратора|компании|мамы|папы|мужа|жены))(?:$|[^\p{L}])/iu.test(after);
}

export function observedPhone(text: string, expectPhone = false): PhoneObservation {
  const trimmed = text.trim();
  const observed: PhoneObservation[] = [];
  for (const marker of text.matchAll(phoneLabel)) {
    const markerEnd = marker.index + marker[0].length;
    const after = text.slice(markerEnd);
    const separator = /^\s*(?:[:=—-]|is\b)?\s*/iu.exec(after)?.[0].length ?? 0;
    const start = markerEnd + separator;
    const tail = text.slice(start);
    if (/^(?:не|в|какой|где|not|where|what)(?:$|[^\p{L}])/iu.test(tail)) continue;
    const candidate = [...tail.matchAll(phoneNumber)].find((match) => match.index === 0)?.[0];
    const end = start + (candidate?.length ?? (tail.match(/^[^,;.!?\n]*/u)?.[0].trimEnd().length ?? 0));
    if (isAnotherPhone(text, start, end)) continue;
    const phone = candidate && normalizeSuppliedPhone(candidate);
    observed.push({ phone, invalidPhone: !phone, span: { start: marker.index, end } });
  }

  if (dateOrTime.test(trimmed)) return { invalidPhone: false };
  if (/^\+?\(?[0-9][0-9\p{Zs}().-]*$/u.test(trimmed)) {
    const numberLength = trimmed.replace(/[^0-9]/g, "").length;
    if (expectPhone || trimmed.startsWith("+") || numberLength >= 5) {
      const phone = normalizeSuppliedPhone(trimmed);
      return { phone, invalidPhone: !phone };
    }
  }
  for (const match of text.matchAll(phoneNumber)) {
    const end = match.index + match[0].length;
    if (observed.some(({ span }) => span && match.index >= span.start && end <= span.end) ||
      isAnotherPhone(text, match.index, end)) continue;
    const numberLength = match[0].replace(/[^0-9]/g, "").length;
    const before = text.slice(0, match.index);
    const hasPlus = match[0].startsWith("+") && (expectPhone || numberLength >= 5);
    const followsCorrection = /(?:точнее|исправляю|правильный номер|correction)\s*[:=—-]?\s*$/iu.test(before);
    const expected = expectPhone && (/[()]/.test(match[0]) || (numberLength >= 10 && /[,;]\s*$/u.test(before)));
    if (hasPlus || followsCorrection || expected) {
      const phone = normalizeSuppliedPhone(match[0]);
      observed.push({ phone, invalidPhone: !phone, span: { start: match.index, end } });
    }
  }
  return observed.sort((left, right) => (right.span?.start ?? 0) - (left.span?.start ?? 0))[0] ?? { invalidPhone: false };
}

export function phoneFromUserMessage(text: string, expectPhone = false): string | undefined {
  return observedPhone(text, expectPhone).phone;
}

function observedName(text: string): { name: string; span: Span } | undefined {
  const label = /(?:^|[^\p{L}])(?:меня зовут|мо[её] имя|имя\s*[:：]|my name is|client name\s*[:：])\s*[:：—-]?\s*/iu.exec(text);
  if (!label) return undefined;
  const tail = text.slice(label.index + label[0].length);
  const nameText = tail.match(/^[\p{L}][\p{L}\p{M}'-]*(?:[\p{Zs}\t]+[\p{Lu}][\p{L}\p{M}'-]*)?/u)?.[0];
  if (!nameText) return undefined;
  const [first, candidate] = nameText.split(/\s+/u);
  const last = candidate && !/^(?:телефон|номер|мой|моя|хочу|нужн[ао]?|можно|услуга|запишите|phone|my|please|i)$/iu.test(candidate)
    ? candidate : undefined;
  if (!first || /^(?:хочу|надо|нужно|привет|салон|не|test|not)$/iu.test(first)) return undefined;
  const name = [first, last].filter(Boolean).join(" ").slice(0, 100);
  return { name, span: { start: label.index, end: label.index + label[0].length + (last ? nameText.length : first.length) } };
}

function purchaseIn(text: string): string | undefined {
  if (/(?:\b(?:if|example|not)\b|(?:^|[^\p{L}])(?:если|например|пример|не|отменяю)(?:$|[^\p{L}]))/iu.test(text)) return undefined;
  for (const match of text.matchAll(/([^.!?\n]+)([.!?]|$)/gu)) {
    const sentence = match[1].trim();
    if (match[2] === "?") continue;
    if (/^(?:(?:да|yes)[,!\s]+)?(?:я\s+)?(?:подтверждаю\s+(?:(?:эту|этот|мой|мою)\s+)?(?:покупку|заказ)|оформляйте\s+(?:(?:этот|мой)\s+)?заказ|i confirm\s+(?:(?:the|my|this)\s+)?(?:purchase|order)|please place\s+(?:(?:the|my|this)\s+)?order)(?:$|[^\p{L}])/iu.test(sentence)) return sentence;
  }
}

export function readLeadDialogue(
  text: string,
  user: LeadTelegramUser,
  previousAssistant?: string,
  contact?: LeadTelegramContact,
): LeadDialogue {
  const trimmed = text.trim();
  const standaloneName = previousAssistant && namePrompt.test(previousAssistant)
    && /^[\p{Lu}][\p{L}\p{M}'-]*(?:\s+[\p{Lu}][\p{L}\p{M}'-]*)?[.]?$/u.test(trimmed)
    ? trimmed.replace(/\.$/u, "") : undefined;
  const nameObservation = observedName(trimmed);
  const explicitName = nameObservation?.name ?? standaloneName;
  const profileName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim()
    || (user.username?.trim() ? `@${user.username.trim()}` : undefined);
  const name = explicitName ?? profileName;
  const selfContact = !!contact && contact.user_id === user.id && typeof contact.phone_number === "string";
  const phoneObservation = selfContact
    ? { phone: normalizeSuppliedPhone(contact.phone_number), invalidPhone: false }
    : observedPhone(trimmed, !!previousAssistant && phonePrompt.test(previousAssistant));
  const invalidPhone = selfContact ? !phoneObservation.phone : phoneObservation.invalidPhone;
  const purchaseConfirmation = purchaseIn(trimmed);
  const contactSpans = [nameObservation?.span, "span" in phoneObservation ? phoneObservation.span : undefined]
    .filter((span): span is Span => !!span).sort((left, right) => right.start - left.start);
  const remaining = contactSpans.reduce((body, { start, end }) => body.slice(0, start) + body.slice(end), trimmed);
  const contactOnly = !!contactSpans.length && /^(?:[\s.,;:!?—-]|\b(?:and)\b|(?<!\p{L})и(?!\p{L}))*$/iu.test(remaining);
  const standalone = !trimmed || /^\/[\w@]+(?:\s+.*)?$/u.test(trimmed)
    || /^(?:(?:добрый день|добрый вечер|доброе утро|здравствуйте|привет|hello|hi|да|нет|спасибо|понятно|хорошо|ок|yes|no|ok|thanks)[\s.,!?]*)+$/iu.test(trimmed)
    || /^[\p{N}\p{Zs}+().:/-]+$/u.test(trimmed)
    || !!standaloneName || contactOnly
    || /^(?:да[\s,!]+)?(?:подтверждаю|согласен|согласна)(?:\s+(?:запись|время|слот))?[\s.!]*$/iu.test(trimmed);
  const request = standalone || purchaseConfirmation ? undefined : trimmed;
  return {
    name, nameSource: explicitName ? "dialogue" : profileName ? "profile" : undefined,
    request, newRequest: !!request, phone: phoneObservation.phone, invalidPhone, purchaseConfirmation,
  };
}
