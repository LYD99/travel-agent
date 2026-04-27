import { NextResponse } from "next/server";
import { createGeneratedPlan, listPlans } from "@/server/services/plan-service";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get("sessionId") ?? undefined;
  return NextResponse.json({ plans: listPlans(sessionId) });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { sessionId?: string; prompt?: string };

  if (!body.sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }

  const plan = await createGeneratedPlan({
    sessionId: body.sessionId,
    prompt: body.prompt ?? "默认需求",
  });

  return NextResponse.json({ plan }, { status: 201 });
}
