import { NextResponse } from "next/server";
import { z } from "zod";

import {
  amapPoiTextSearch,
  amapTypesForStopKind,
  isAmapConfigured,
} from "@/server/services/amap-service";

export const runtime = "nodejs";

const bodySchema = z.object({
  destination: z.string().trim().min(1).max(200),
  stops: z
    .array(
      z.object({
        id: z.string().min(1).max(80),
        title: z.string().trim().min(1).max(200),
        type: z.enum(["sight", "food", "hotel", "transport"]).optional(),
      }),
    )
    .min(1)
    .max(48),
});

function cityHintFromDestination(destination: string): string | undefined {
  const first = destination
    .trim()
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .find((s) => s.length >= 2 && s.length <= 24);
  return first;
}

/**
 * 使用高德 place/text 对行程点再检索一次，返回 **GCJ-02** 坐标，
 * 供前端在高德栅格底图上直接打点（与高德官方一致，避免仅存 WGS 再换算的偏差）。
 */
export async function POST(request: Request) {
  if (!isAmapConfigured()) {
    return NextResponse.json(
      { error: "amap_not_configured", positions: [] },
      { status: 200 },
    );
  }

  const json = (await request.json().catch(() => null)) as unknown;
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_body", details: parsed.error.flatten() }, { status: 400 });
  }

  const { destination, stops } = parsed.data;
  const city = cityHintFromDestination(destination);
  const maxConcurrent = 5;

  type Hit = {
    id: string;
    longitude: number;
    latitude: number;
    matchedName?: string;
  };

  const results: Hit[] = [];
  let index = 0;

  async function resolveOne(stop: (typeof stops)[number]): Promise<Hit | null> {
    const types = amapTypesForStopKind(stop.type);
    try {
      const pois = await amapPoiTextSearch({
        keywords: stop.title.slice(0, 80),
        types,
        city,
        cityLimit: Boolean(city),
        offset: 5,
      });
      const top = pois.find((p) => p.gcj02) ?? pois[0];
      if (!top?.gcj02) {
        return null;
      }
      return {
        id: stop.id,
        longitude: top.gcj02.longitude,
        latitude: top.gcj02.latitude,
        matchedName: top.name,
      };
    } catch {
      return null;
    }
  }

  while (index < stops.length) {
    const slice = stops.slice(index, index + maxConcurrent);
    const batch = await Promise.all(slice.map(resolveOne));
    for (const hit of batch) {
      if (hit) {
        results.push(hit);
      }
    }
    index += slice.length;
  }

  return NextResponse.json({ positions: results });
}
