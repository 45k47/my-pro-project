import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppTools, type BookingConfirmation } from "./app-tools.ts";
import { readLeadDialogue } from "./lead-dialogue.ts";

const telegramUser = { id: 8, first_name: "Профиль", username: "profile" };

test("uses the name and phone given in the dialogue while preserving the request", () => {
  const text = "Меня зовут Аня Петрова. Хочу стрижку. Мой телефон 8 (000) 111-22-33";
  const result = readLeadDialogue(text, telegramUser);
  assert.equal(result.name, "Аня Петрова");
  assert.equal(result.nameSource, "dialogue");
  assert.equal(result.phone, "80001112233");
  assert.equal(result.request, text);
  assert.equal(result.newRequest, true);
});

test("handles own contacts, invalid short numbers and clarification-only replies", () => {
  const invalid = readLeadDialogue("12345", telegramUser, "Укажите Ваш телефон для связи.");
  assert.equal(invalid.phone, undefined);
  assert.equal(invalid.invalidPhone, true);
  assert.equal(invalid.newRequest, false);
  const actual = readLeadDialogue("", telegramUser, undefined, { user_id: 8, phone_number: "+7 000 111 22 33" });
  assert.equal(actual.phone, "+70001112233");
  assert.equal(actual.newRequest, false);
  const other = readLeadDialogue("", telegramUser, undefined, { user_id: 9, phone_number: "+7 000 111 22 33" });
  assert.equal(other.phone, undefined);
  const name = readLeadDialogue("Аня Петрова", telegramUser, "Укажите, пожалуйста, Ваше имя.");
  assert.equal(name.name, "Аня Петрова");
  assert.equal(name.newRequest, false);
  const withContact = readLeadDialogue("Меня зовут Аня\nМой телефон +70001112233", telegramUser);
  assert.equal(withContact.name, "Аня");
  assert.equal(withContact.newRequest, false);
});

test("preserves a short request and rejects foreign contact numbers and international +0", () => {
  const request = "Стрижка, Анна. Телефон: +70001112233";
  const lead = readLeadDialogue(request, telegramUser);
  assert.equal(lead.phone, "+70001112233");
  assert.equal(lead.request, request);
  for (const message of [
    "Ваш телефон +70001112233?", "Телефон подруги +70001112233", "Нет, это не мой телефон +70001112233",
  ]) {
    assert.equal(readLeadDialogue(message, telegramUser).phone, undefined, message);
  }
  const invalid = readLeadDialogue("Телефон: +00001112233", telegramUser);
  assert.equal(invalid.phone, undefined);
  assert.equal(invalid.invalidPhone, true);
  assert.equal(readLeadDialogue("Мой номер телефона +70001112233, точнее +70001112244", telegramUser).phone, "+70001112244");
});

test("does not treat amounts, dates, questions, examples or booking as purchase confirmation", () => {
  assert.equal(readLeadDialogue("Сколько стоит стрижка? Бюджет 30000 рублей.", telegramUser).phone, undefined);
  assert.equal(readLeadDialogue("2027-01-10", telegramUser).phone, undefined);
  for (const text of [
    "Я хочу купить шампунь.", "Подтверждаю покупку?", "Если цена подходит, подтверждаю покупку.",
    "Представьте: подтверждаю покупку.", "Да, подтверждаю запись.", "Я не подтверждаю заказ.",
  ]) {
    assert.equal(readLeadDialogue(text, telegramUser).purchaseConfirmation, undefined, text);
  }
  assert.equal(
    readLeadDialogue("Да, подтверждаю заказ шампуня. Когда забрать?", telegramUser).purchaseConfirmation,
    "Да, подтверждаю заказ шампуня",
  );
});

const bookingArgs = {
  service: "Маникюр", master: "Анна", date: "2027-01-10", time: "15:00",
  client_name: "Ирина", client_phone: "8 (000) 111-22-33", request_evidence: "Запишите меня",
};
const bookingText = [
  "Запишите меня к Анне на маникюр 2027-01-10 в 15:00, меня зовут Ирина, телефон 8 (000) 111-22-33",
];

test("the booking callback is awaited and receives an ID only after a successful API response", async (t) => {
  let bookingPhone: string | undefined;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: URL, options?: RequestInit) => {
    switch (url.pathname) {
      case "/api/services": return Response.json([{ id: "service", name: "Маникюр" }]);
      case "/api/masters": return Response.json([{ id: "master", name: "Анна" }]);
      case "/api/bot/availability": return Response.json([{ startISO: "2027-01-10T12:00:00Z", label: "15:00" }]);
      case "/api/bot/bookings":
        bookingPhone = JSON.parse(String(options?.body)).clientPhone;
        return Response.json({ id: "booking-1" }, { status: 201 });
      default: throw new Error("Unexpected API path");
    }
  });
  const tools = createAppTools("https://example.test", "test-key");
  let saved: BookingConfirmation | undefined;
  const signal = new AbortController().signal;
  const answer = await tools("book_slot", bookingArgs, bookingText, signal, async (booking) => {
    await Promise.resolve();
    saved = booking;
    throw new Error("CRM unavailable");
  });
  assert.equal(fetchMock.mock.callCount(), 4);
  assert.match(answer, /^Вы записаны/);
  assert.equal(bookingPhone, "80001112233");
  assert.deepEqual(saved, {
    id: "booking-1", service: "Маникюр", master: "Анна", date: "2027-01-10",
    time: "15:00", startISO: "2027-01-10T12:00:00Z", name: "Ирина", phone: "80001112233",
  });

  await tools("book_slot", { ...bookingArgs, client_phone: "+7 (000) 111-22-33" }, bookingText, signal, () => {
    assert.fail("Country code was guessed");
  });
  assert.equal(fetchMock.mock.callCount(), 4);
});

test("a booking question, purchase confirmation or superseded phone cannot authorize an app write", async (t) => {
  const api = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected booking API call"); });
  const tools = createAppTools("https://example.test", "test-key");
  const signal = new AbortController().signal;
  for (const latest of [
    "Подтверждаю запись?",
    "Подтверждаю покупку шампуня.",
    "Подтверждаю запись, мой телефон 8 (000) 111-22-44.",
  ]) {
    for (const request_evidence of [bookingArgs.request_evidence, "Подтверждаю"]) {
      const reply = await tools("book_slot", { ...bookingArgs, request_evidence }, [...bookingText, latest], signal);
      assert.match(reply, /^Для записи подтвердите/);
    }
  }
  assert.equal(api.mock.callCount(), 0);
});
