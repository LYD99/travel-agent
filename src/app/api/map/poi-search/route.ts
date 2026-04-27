import { NextResponse } from "next/server";
import { amapPoiTextSearch, isAmapConfigured } from "@/server/services/amap-service";

export const runtime = "nodejs";

type Body = {
  keywords?: string;
  city?: string;
  types?: string;
  limit?: number;
};

export async function POST(request: Request) {
  if (!isAmapConfigured()) {
    return NextResponse.json({ error: "AMAP_KEY not configured" }, { status: 503 });
  }

  const body = (await request.json().catch(() => ({}))) as Body;
  const keywords = typeof body.keywords === "string" ? body.keywords.trim() : "";
  if (!keywords) {
    return NextResponse.json({ error: "keywords is required" }, { status: 400 });
  }

  const city = typeof body.city === "string" ? body.city.trim() : undefined;
  const types = typeof body.types === "string" ? body.types.trim() : undefined;
  const limit =
    typeof body.limit === "number"
      ? Math.min(25, Math.max(1, Math.round(body.limit)))
      : 12;

  try {
    const pois = await amapPoiTextSearch({
      keywords,
      types,
      city,
      cityLimit: Boolean(city),
      offset: limit,
    });
    return NextResponse.json({
      pois: pois.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        typecode: p.typecode,
        address: p.address,
        city: p.city,
        latitude: p.latitude,
        longitude: p.longitude,
        locationGcj: p.gcj02
          ? { latitude: p.gcj02.latitude, longitude: p.gcj02.longitude }
          : undefined,
      })),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: reason }, { status: 500 });
  }
}
