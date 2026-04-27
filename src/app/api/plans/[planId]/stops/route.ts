import { NextResponse } from "next/server";
import { mutatePlanStops } from "@/server/services/plan-service";

export const runtime = "nodejs";

type MutateStopsBody = {
  dayId?: string;
  action?: "insert" | "remove" | "update" | "move" | "apply_poi";
  targetDayId?: string;
  targetStopId?: string;
  stopId?: string;
  stop?: {
    time?: string;
    title?: string;
    type?: "sight" | "food" | "hotel" | "transport";
    description?: string;
  };
  poi?: {
    name: string;
    latitude: number;
    longitude: number;
    amapPoiId?: string;
    locationGcj?: { latitude: number; longitude: number };
    type?: "sight" | "food" | "hotel" | "transport";
    description?: string;
  };
};

export async function POST(
  request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const { planId } = await context.params;
  const body = (await request.json().catch(() => ({}))) as MutateStopsBody;

  if (!body.dayId || !body.action) {
    return NextResponse.json({ error: "dayId and action are required" }, { status: 400 });
  }

  if (body.action === "insert" && (!body.stop?.title || !body.stop?.type)) {
    return NextResponse.json({ error: "stop title and type are required for insert" }, { status: 400 });
  }

  if (body.action === "remove" && !body.stopId) {
    return NextResponse.json({ error: "stopId is required for remove" }, { status: 400 });
  }

  if (body.action === "update" && (!body.stopId || !body.stop?.title || !body.stop?.type)) {
    return NextResponse.json({ error: "stopId, stop title and type are required for update" }, { status: 400 });
  }

  if (body.action === "move" && (!body.stopId || !body.targetDayId)) {
    return NextResponse.json({ error: "stopId and targetDayId are required for move" }, { status: 400 });
  }

  if (body.action === "apply_poi") {
    if (!body.poi?.name || !Number.isFinite(body.poi.latitude) || !Number.isFinite(body.poi.longitude)) {
      return NextResponse.json(
        { error: "apply_poi requires poi.name, poi.latitude, poi.longitude" },
        { status: 400 },
      );
    }
  }

  const normalizedStop =
    (body.action === "insert" || body.action === "update") && body.stop?.title && body.stop?.type
      ? {
          time: body.stop.time ?? "待定",
          title: body.stop.title,
          type: body.stop.type,
          description: body.stop.description ?? "",
        }
      : undefined;

  const plan = await mutatePlanStops({
    planId,
    dayId: body.dayId,
    action: body.action,
    targetDayId: body.targetDayId,
    targetStopId: body.targetStopId,
    stopId: body.stopId,
    stop: normalizedStop,
    poi: body.poi,
  });

  if (!plan) {
    return NextResponse.json({ error: "Plan update failed" }, { status: 400 });
  }

  return NextResponse.json({ plan });
}
