import { NextResponse } from "next/server";

import { runRoutePlanningPipeline } from "@/server/services/plan-service";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const plan = await runRoutePlanningPipeline(planId);

  if (!plan) {
    return NextResponse.json(
      { error: "Plan not found, or locations not confirmed (call confirm-locations first)" },
      { status: 400 },
    );
  }

  return NextResponse.json({ plan });
}
