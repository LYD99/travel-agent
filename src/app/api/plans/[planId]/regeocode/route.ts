import { NextResponse } from "next/server";

import { refreshAllStopGeocodes } from "@/server/services/plan-service";

export const runtime = "nodejs";

export async function POST(
  _request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const plan = await refreshAllStopGeocodes(planId);

  if (!plan) {
    return NextResponse.json(
      { error: "Plan not found, or geocoding returned no result" },
      { status: 400 },
    );
  }

  return NextResponse.json({ plan });
}
