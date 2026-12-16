import { NextRequest } from "next/server";
import { getAvailability } from "@/lib/booking-api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return getAvailability(request);
}
