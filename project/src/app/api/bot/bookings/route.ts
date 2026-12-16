import { NextRequest } from "next/server";
import { createBooking } from "@/lib/booking-api";
import { botApiAuthError } from "@/lib/bot-api-auth";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return botApiAuthError(request) ?? createBooking(request);
}
