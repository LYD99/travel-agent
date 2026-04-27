import { NextResponse } from "next/server";
import { createSession, listSessions } from "@/server/services/session-service";

export async function GET() {
  return NextResponse.json({ sessions: listSessions() });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { title?: string };
  const session = createSession(body.title);
  return NextResponse.json({ session }, { status: 201 });
}
