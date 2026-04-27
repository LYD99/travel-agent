import { NextResponse } from "next/server";

import { reorderPlanDay } from "@/server/services/plan-service";
import type { GeoPoint, TrafficProfile } from "@/server/types";

export const runtime = "nodejs";

type ReorderRequestBody = {
  dayId?: string;
  dayIndex?: number;
  stopIds?: string[];
  coordinatesByStopId?: Record<string, GeoPoint>;
  profile?: TrafficProfile;
  legProfiles?: Array<TrafficProfile | null>;
};

export async function POST(
  request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const body = (await request.json().catch(() => ({}))) as ReorderRequestBody;

  if (!Array.isArray(body.stopIds) || body.stopIds.length === 0) {
    return NextResponse.json({ error: "stopIds is required" }, { status: 400 });
  }

  if (body.dayId === undefined && body.dayIndex === undefined) {
    return NextResponse.json({ error: "dayId or dayIndex is required" }, { status: 400 });
  }

  const plan = await reorderPlanDay({
    planId,
    dayId: body.dayId,
    dayIndex: body.dayIndex,
    stopIds: body.stopIds,
    coordinatesByStopId: body.coordinatesByStopId,
    profile: body.profile,
    legProfiles: body.legProfiles,
  });

  if (!plan) {
    return NextResponse.json({ error: "Plan or day not found" }, { status: 404 });
  }

  return NextResponse.json({ plan });
}
