// Exercise the new multi-variant geocoding for the failing 海南 plan stops.
import { geocodePoi } from "./src/server/services/geocoding-service.ts";
import { geocodeDestination } from "./src/server/services/weather-service.ts";

const destination = "海南（海口、万宁、三亚）";
const stops = [
  "抵达海口美兰国际机场",
  "入住海口市区酒店",
  "骑楼老街夜游",
  "假日海滩",
  "万宁石梅湾",
  "日月湾冲浪",
  "前往三亚亚龙湾",
  "天涯海角景区",
  "返程三亚凤凰国际机场",
];

function extractHints(dest) {
  const hints = new Set([dest]);
  const parts = dest
    .replace(/[（(]/g, " ")
    .replace(/[)）]/g, " ")
    .split(/[、，,\s/|]+/);
  parts.forEach((p) => {
    const t = p.trim();
    if (t.length >= 2 && t.length <= 16) hints.add(t);
  });
  return [...hints];
}

const destLoc = await geocodeDestination(destination);
console.log("destination center:", destLoc && { lat: destLoc.latitude, lng: destLoc.longitude });
const hints = extractHints(destination);
console.log("hints:", hints);

for (const title of stops) {
  const attempts = [
    { q: title, d: 120, bias: true },
    ...hints.map((h) => ({ q: `${title} ${h}`, d: 160, bias: true })),
    { q: title, d: 500, bias: false },
  ];
  let hit = null;
  let which = null;
  for (const a of attempts) {
    const r = await geocodePoi({
      title: a.q,
      destinationCenter: a.bias && destLoc ? { latitude: destLoc.latitude, longitude: destLoc.longitude } : null,
      maxDistanceKm: a.d,
    });
    if (r) { hit = r; which = a; break; }
  }
  console.log(
    `- ${title.padEnd(20)} -> ${hit ? `(${hit.latitude.toFixed(4)}, ${hit.longitude.toFixed(4)})  via "${which.q}"` : "FALLBACK-to-center"}`,
  );
}
