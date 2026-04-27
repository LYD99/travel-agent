import { NextResponse } from "next/server";

import { refreshStopGeocode } from "@/server/services/plan-service";

export const runtime = "nodejs";

type RegeocodeBody = {
  dayId?: string;
};

export async function POST(
  request: Request,
  context: { params: Promise<{ planId: string; stopId: string }> },
) {
  const { planId, stopId } = await context.params;
  const body = (await request.json().catch(() => ({}))) as RegeocodeBody;

  if (!body.dayId) {
    return NextResponse.json({ error: "dayId is required in JSON body" }, { status: 400 });
  }

  const plan = await refreshStopGeocode({
    planId,
    dayId: body.dayId,
    stopId,
  });

  if (!plan) {
    return NextResponse.json(
      { error: "Plan or stop not found, or geocoding returned no result" },
      { status: 400 },
    );
  }

  return NextResponse.json({ plan });
}
