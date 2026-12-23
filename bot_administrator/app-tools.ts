import { normalizeSuppliedPhone, observedPhone, phoneFromUserMessage } from "./lead-dialogue.ts";

type Service = { id: string; name: string };
type Master = { id: string; name: string };
type Slot = { startISO: string; label: string };

export type BookingConfirmation = {
  id: string;
  service: string;
  master: string;
  date: string;
  time: string;
  startISO: string;
  name: string;
  phone: string;
};

export type BookingConfirmationHandler = (booking: BookingConfirmation) => void | Promise<void>;

class AppApiError extends Error {
  constructor(public status: number) {
    super(`App API HTTP ${status}`);
  }
}

const normalize = (value: string) => value.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", weekday: "long", timeZone: "UTC" });
const russianMonths = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split(" ");
const englishMonths = "january february march april may june july august september october november december".split(" ");
const bookingIntent = /(?:запиш(?:ите|и)|заброниру(?:йте|й)|бер(?:у|ем))(?=$|[\s,.!?])|хочу записаться|оформите (?:мне )?запись|выбираю|подтверждаю|\b(?:book me|schedule me|please book|please schedule|i(?:'ll| will) take|i confirm)\b/iu;
const withdrawnIntent = /передумал|просто спрашиваю|отмен(?:ите|и|ить) запись|не (?:надо |нужно |хочу )?(?:запис|брони|оформля|создава)|(?:do not|don't|never) (?:book|schedule)|\bcancel (?:my |the )?booking\b|\bjust asking\b/i;
const nonBookingConfirmation = /(?:^|[^\p{L}])не\s+(?:подтверждаю|выбираю|беру)|подтверждаю\s+(?:(?:эту|этот|мой|мою)\s+)?(?:покупку|заказ)|\bconfirm\s+(?:(?:the|my|this)\s+)?(?:purchase|order)\b/iu;

function calendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return;
  return date;
}

function datesIn(text: string) {
  const now = new Date();
  const today = new Intl.DateTimeFormat("sv-SE").format(now);
  const explicit: string[] = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  const year = today.slice(0, 4);
  const padded = (value: string | number) => String(value).padStart(2, "0");

  for (const [, day, month, statedYear] of text.matchAll(/(?:^|\s)(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?(?=\s|[,.?!]|$)/g)) {
    explicit.push(`${statedYear ?? year}-${padded(month)}-${padded(day)}`);
  }
  const months = [...russianMonths, ...englishMonths].join("|");
  const names = new RegExp(`(?:^|\\s)(\\d{1,2}) (${months})(?: (\\d{4}))?(?=$|[^\\p{L}])`, "gu");
  for (const [, day, monthName, statedYear] of text.matchAll(names)) {
    const month = Math.max(russianMonths.indexOf(monthName), englishMonths.indexOf(monthName)) + 1;
    explicit.push(`${statedYear ?? year}-${padded(month)}-${padded(day)}`);
  }
  const englishDate = new RegExp(`\\b(${englishMonths.join("|")}) (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?\\b`, "g");
  for (const [, monthName, day, statedYear] of text.matchAll(englishDate)) {
    explicit.push(`${statedYear ?? year}-${padded(englishMonths.indexOf(monthName) + 1)}-${padded(day)}`);
  }
  if (/сегодня|\btoday\b/.test(text)) explicit.push(today);
  if (/завтра|\btomorrow\b/.test(text)) {
    now.setDate(now.getDate() + (text.includes("послезавтра") ? 2 : 1));
    explicit.push(new Intl.DateTimeFormat("sv-SE").format(now));
  }
  if (!explicit.length) {
    const days = ["воскресенье|sunday", "понедельник|monday", "вторник|tuesday", "среда|среду|wednesday", "четверг|thursday", "пятница|пятницу|friday", "суббота|субботу|saturday"];
    for (const [index, day] of days.entries()) {
      if (!new RegExp(`(?:^|[^\\p{L}])(?:${day})(?:$|[^\\p{L}])`, "u").test(text)) continue;
      const candidate = new Date(now);
      candidate.setDate(now.getDate() + (index - now.getDay() + 7) % 7);
      explicit.push(new Intl.DateTimeFormat("sv-SE").format(candidate));
    }
  }
  return explicit;
}

function bookingStatements(text: string) {
  const sentences = text.match(/(?:(?<=\d)\.(?=\d)|[^.!?\n])+[.!?]?/gu) ?? [];
  return sentences.filter((sentence) => !sentence.endsWith("?") && !nonBookingConfirmation.test(sentence)
    && bookingIntent.test(sentence));
}

function confirmedBookingContact(args: Record<string, unknown>, userMessages: readonly string[]) {
  const { client_name: name, client_phone: phone, request_evidence: evidence, time, date, master } = args;
  if (typeof name !== "string" || !name.trim() || typeof phone !== "string" || typeof evidence !== "string" ||
    normalize(evidence).length < 3) return;

  const texts = userMessages.map(normalize);
  const latest = texts.at(-1) ?? "";
  const quote = normalize(evidence);
  const consent = [...texts].reverse().find((text) => text.includes(quote));
  if (!consent || withdrawnIntent.test(latest) || withdrawnIntent.test(consent) || !bookingIntent.test(quote) ||
      /например|пример запроса|если бы|\bexample\b|\bfor instance\b/.test(consent)) return;
  if (!bookingStatements(consent).some((statement) => statement.includes(quote))) return;
  const latestBookingIntent = bookingStatements(latest).length > 0;
  if (bookingIntent.test(latest) && !latestBookingIntent) return;

  const phoneNumber = normalizeSuppliedPhone(phone);
  const recentFirst = [...texts].reverse();
  const lastPhone = recentFirst.map((text) => observedPhone(text, true)).find((observation) =>
    observation.phone || observation.invalidPhone,
  );
  if (!phoneNumber || lastPhone?.phone !== phoneNumber) return;
  const matchesPhone = (text: string) => phoneFromUserMessage(text, true) === phoneNumber;
  const words = (text: string) => ` ${normalize(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const matchesName = (text: string) => words(text).includes(words(name));
  const continuing = matchesPhone(latest) || matchesName(latest) || latestBookingIntent;
  if (consent !== latest && !continuing) return;
  if (typeof master === "string" && normalize(name) === normalize(master) && !texts.some((text) =>
    matchesName(text) && /(?:меня зовут|имя клиента|мое имя|запись на имя|\bmy name is\b|\bclient name\b)/.test(text))) return;

  const explicitTimes = recentFirst.map((text) => [...text.matchAll(/(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g)]).find((matches) => matches.length);
  const explicitDates = recentFirst.map(datesIn).find((dates) => dates.length);
  const matchesTime = explicitTimes?.some(([, hour, minute]) => `${hour.padStart(2, "0")}:${minute}` === time);
  const matchesDate = typeof date === "string" && explicitDates?.includes(date);

  if (texts.some(matchesName) && matchesTime && matchesDate) {
    return { name: name.trim(), phone: phoneNumber };
  }
}

export function createAppTools(apiUrl: string, apiKey: string) {
  const base = new URL(apiUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid application API URL");
  }
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;

  async function request<T>(path: string, signal: AbortSignal, query?: Record<string, string>, body?: object) {
    const url = new URL(path, base);
    if (query) url.search = new URLSearchParams(query).toString();
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${apiKey}`, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    const expected = body ? 201 : 200;
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => {});
      throw new AppApiError(response.status);
    }
    return await response.json() as T;
  }

  return async (name: "check_availability" | "book_slot", args: Record<string, unknown>, userMessages: readonly string[],
    signal: AbortSignal, onBooking?: BookingConfirmationHandler) => {
    const writing = name === "book_slot";
    const { service: serviceName, master: masterName, date: dateString, time } = args;
    const date = typeof dateString === "string" ? calendarDate(dateString) : undefined;
    if (!date || typeof serviceName !== "string" || !serviceName.trim() || typeof masterName !== "string" || typeof time !== "string" ||
      (time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) || (writing && (!time || !masterName.trim()))) {
      return "Уточните услугу и дату. Для записи также нужны мастер и точное время.";
    }

    const contact = writing ? confirmedBookingContact(args, userMessages) : undefined;
    if (writing && !contact) {
      return "Для записи подтвердите, пожалуйста, выбранные дату и время и укажите имя и телефон для связи.";
    }

    const day = dateFormat.format(date);
    try {
      const catalog = await request<Service[]>("api/services", signal);
      const matchingServices = catalog.filter(({ name }) => normalize(name) === normalize(serviceName));
      if (matchingServices.length !== 1) return "Уточните название услуги. Я не смог однозначно найти её в каталоге.";
      const [service] = matchingServices;

      const catalogMasters = await request<Master[]>("api/masters", signal, { serviceId: service.id });
      const masters = masterName.trim() ? catalogMasters.filter(({ name }) => normalize(name) === normalize(masterName)) : catalogMasters;
      if (!masters.length) return `Для услуги «${service.name}» не нашёл ${masterName.trim() ? "этого мастера" : "доступных мастеров"}.`;
      if (masterName.trim() && masters.length !== 1) return "Уточните, пожалуйста, какого мастера Вы выбрали.";

      const options = await Promise.all(masters.map(async (master) => ({
        master,
        slots: await request<Slot[]>("api/bot/availability", signal, {
          serviceId: service.id, masterId: master.id, date: dateString as string,
        }),
      })));

      if (!writing) {
        const listings = options.flatMap(({ master, slots }) => {
          const available = time ? slots.filter((slot) => slot.label === time) : slots;
          const times = [...new Set(available.map((slot) => slot.label))].sort();
          return times.length ? [`${master.name} — ${times.join(", ")}.`] : [];
        });
        return listings.length
          ? `Свободное время на услугу «${service.name}» (${day}). ${listings.join(" ")}`
          : `На услугу «${service.name}», ${day}${time ? ` к ${time}` : ""}, свободного времени нет.`;
      }

      const [{ master, slots }] = options;
      const matches = slots.filter((slot) => slot.label === time);
      if (matches.length !== 1) return `Время ${time} (${day}) недоступно. Давайте подберём другой слот.`;
      if (!contact) return "Укажите имя и телефон для связи.";

      try {
        const result = await request<{ id?: string }>("api/bot/bookings", signal, undefined, {
          serviceId: service.id, masterId: master.id, startISO: matches[0].startISO,
          clientName: contact.name, clientPhone: contact.phone,
        });
        if (!result || typeof result.id !== "string" || !result.id.trim()) {
          return "Не удалось подтвердить, создалась ли запись. Пожалуйста, уточните её статус у администратора салона.";
        }
        try {
          await onBooking?.({
            id: result.id, service: service.name, master: master.name, date: dateString as string,
            time, startISO: matches[0].startISO, ...contact,
          });
        } catch {
          console.warn("Не удалось передать подтверждённую запись в CRM.");
        }
        console.log("API подтвердил создание записи.");
        return `Вы записаны на услугу «${service.name}» — ${day}, ${time}. Ваш мастер — ${master.name}.`;
      } catch (error) {
        if (error instanceof AppApiError && error.status === 409) {
          return `Это время уже недоступно. Давайте подберём другой слот.`;
        }
        if (error instanceof AppApiError && error.status < 500) {
          return "Создать запись не удалось. Пожалуйста, уточните детали у администратора салона.";
        }
        return "Не удалось подтвердить, создалась ли запись. Пожалуйста, уточните её статус у администратора салона.";
      }
    } catch (error) {
      if (signal.aborted) throw error;
      const status = error instanceof AppApiError ? ` (${error.status})` : "";
      console.warn(`Не удалось получить данные API приложения${status}.`);
      return "Сейчас не могу проверить расписание. Пожалуйста, уточните время у администратора салона.";
    }
  };
}
