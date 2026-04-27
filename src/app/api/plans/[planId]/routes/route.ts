import { NextResponse } from "next/server";

import { computePersistedPlanRoutes } from "@/server/services/plan-service";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const plan = await computePersistedPlanRoutes(planId);

  if (!plan) {
    return NextResponse.json(
      { error: "Plan not found or route computation failed" },
      { status: 404 },
    );
  }

  return NextResponse.json({ plan });
}
