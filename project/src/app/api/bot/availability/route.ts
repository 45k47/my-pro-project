import { NextRequest } from "next/server";
import { getAvailability } from "@/lib/booking-api";
import { botApiAuthError } from "@/lib/bot-api-auth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return botApiAuthError(request) ?? getAvailability(request);
}
