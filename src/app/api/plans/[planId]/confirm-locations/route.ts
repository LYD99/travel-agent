import { NextResponse } from "next/server";

import { confirmLocationPlan } from "@/server/services/plan-service";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const plan = await confirmLocationPlan(planId);

  if (!plan) {
    return NextResponse.json({ error: "Plan not found" }, { status: 404 });
  }

  return NextResponse.json({ plan });
}
