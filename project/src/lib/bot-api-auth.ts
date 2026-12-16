import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

export function botApiAuthError(request: Request) {
  const key = process.env.APP_API_KEY?.trim();
  if (!key) return NextResponse.json({ error: "API бота не настроен" }, { status: 503 });

  const authorization = request.headers.get("authorization");
  const credential = authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
  const expected = Buffer.from(key);
  const received = Buffer.from(credential);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return NextResponse.json({ error: "Требуется действующий ключ API" }, { status: 401 });
  }
}
