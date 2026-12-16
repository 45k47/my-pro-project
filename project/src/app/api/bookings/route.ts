import { NextRequest } from "next/server";
import { createBooking } from "@/lib/booking-api";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return createBooking(request);
}
