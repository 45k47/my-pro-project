import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { getAvailableSlots } from "@/lib/availability";
import { prisma } from "@/lib/prisma";

function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function availableService(
  serviceId: string,
  masterId: string,
  db: Pick<Prisma.TransactionClient, "service"> = prisma,
) {
  return db.service.findFirst({
    where: {
      id: serviceId,
      isActive: true,
      masters: { some: { masterId, master: { isActive: true } } },
    },
    select: { durationMin: true },
  });
}

function serviceNotFound() {
  return NextResponse.json({ error: "Выбранный мастер не оказывает эту услугу" }, { status: 404 });
}

function slotUnavailable() {
  return NextResponse.json({ error: "Это время недоступно, выберите другое" }, { status: 409 });
}

export async function getAvailability(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const masterId = params.get("masterId")?.trim();
  const serviceId = params.get("serviceId")?.trim();
  const dateString = params.get("date") ?? "";

  if (!masterId || !serviceId || !isCalendarDate(dateString)) {
    return NextResponse.json({ error: "Укажите masterId, serviceId и дату в формате YYYY-MM-DD" }, { status: 400 });
  }

  const service = await availableService(serviceId, masterId);
  if (!service) return serviceNotFound();

  const localDate = new Date(`${dateString}T00:00:00`);
  const slots = await getAvailableSlots({ masterId, durationMin: service.durationMin, date: localDate });
  return NextResponse.json(slots);
}

export async function createBooking(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Некорректный JSON" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Ожидается объект с данными записи" }, { status: 400 });
  }

  const { serviceId, masterId, startISO, clientName, clientPhone, comment } = body as Record<string, unknown>;
  if (
    typeof serviceId !== "string" || !serviceId.trim() || typeof masterId !== "string" || !masterId.trim() ||
    typeof startISO !== "string" || !startISO.trim() || typeof clientName !== "string" || !clientName.trim() ||
    typeof clientPhone !== "string" || !clientPhone.trim() || (comment != null && typeof comment !== "string")
  ) {
    return NextResponse.json({ error: "Проверьте обязательные поля записи" }, { status: 400 });
  }

  const startAt = new Date(startISO);
  const day = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(startISO)?.[1];
  if (!day || !isCalendarDate(day) || Number.isNaN(startAt.getTime())) {
    return NextResponse.json({ error: "Укажите startISO из списка свободных слотов" }, { status: 400 });
  }
  const normalizedStart = startAt.toISOString();

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(async (db) => {
        const service = await availableService(serviceId, masterId, db);
        if (!service) return serviceNotFound();

        const slots = await getAvailableSlots({ masterId, durationMin: service.durationMin, date: startAt }, db);
        if (!slots.some((slot) => slot.startISO === normalizedStart)) return slotUnavailable();

        const booking = await db.booking.create({
          data: {
            serviceId,
            masterId,
            startAt,
            endAt: new Date(startAt.getTime() + service.durationMin * 60_000),
            clientName: clientName.trim(),
            clientPhone: clientPhone.trim(),
            comment: comment?.trim() || null,
          },
          select: { id: true },
        });
        return NextResponse.json(booking, { status: 201 });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034") throw error;
    }
  }
  return slotUnavailable();
}
