import { NextResponse } from "next/server";
import { getRuntimeConfig } from "@/server/config";

export const runtime = "nodejs";

export async function GET() {
  const config = getRuntimeConfig();
  return NextResponse.json({ map: config.map, workspace: config.workspace });
}
