import { NextResponse } from "next/server";

import { getSessionById } from "@/server/services/session-service";
import { createUserMessage, listMessagesBySession } from "@/server/services/message-service";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await context.params;
  const session = getSessionById(sessionId);

  if (!session) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  return NextResponse.json({
    messages: listMessagesBySession(sessionId),
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await context.params;
  const session = getSessionById(sessionId);

  if (!session) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  const body = (await request.json().catch(() => ({}))) as { content?: string };
  const content = body.content?.trim();

  if (!content) {
    return NextResponse.json({ error: "content is required" }, { status: 400 });
  }

  const message = createUserMessage(sessionId, content);
  return NextResponse.json(
    {
      message,
      streamUrl: `/api/chat/sessions/${sessionId}/stream?message=${encodeURIComponent(content)}`,
    },
    { status: 201 }
  );
}
