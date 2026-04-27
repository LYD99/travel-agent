/**
 * WGS-84 <-> GCJ-02 coordinate conversion (eviltransform).
 * Shared by server (AMap ingest) and client (高德瓦片 + WGS 存库时的显示对齐).
 */

const A = 6378245.0;
const EE = 0.006693421622965943;

export type LngLat = { longitude: number; latitude: number };

function outOfChina(lng: number, lat: number): boolean {
  if (lng < 72.004 || lng > 137.8347) return true;
  if (lat < 0.8293 || lat > 55.8271) return true;
  return false;
}

/** 粗略判断是否在中国大陆 bbox 内（与 GCJ 偏移适用范围一致）。 */
export function isRoughlyChinaMainland(lat: number, lng: number): boolean {
  return !outOfChina(lng, lat);
}

function transformLat(x: number, y: number): number {
  let ret =
    -100.0 +
    2.0 * x +
    3.0 * y +
    0.2 * y * y +
    0.1 * x * y +
    0.2 * Math.sqrt(Math.abs(x));
  ret +=
    ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30.0)) * 2.0) /
    3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret =
    300.0 +
    x +
    2.0 * y +
    0.1 * x * x +
    0.1 * x * y +
    0.1 * Math.sqrt(Math.abs(x));
  ret +=
    ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) /
    3.0;
  return ret;
}

function delta(lng: number, lat: number): { dLng: number; dLat: number } {
  const dLat = transformLat(lng - 105.0, lat - 35.0);
  const dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  return {
    dLat:
      (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * Math.PI),
    dLng: (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * Math.PI),
  };
}

/** WGS-84 → GCJ-02 */
export function wgs84ToGcj02(lng: number, lat: number): LngLat {
  if (outOfChina(lng, lat)) {
    return { longitude: lng, latitude: lat };
  }
  const d = delta(lng, lat);
  return { longitude: lng + d.dLng, latitude: lat + d.dLat };
}

/** GCJ-02 → WGS-84（迭代反算） */
export function gcj02ToWgs84(lng: number, lat: number, maxIterations = 10): LngLat {
  if (outOfChina(lng, lat)) {
    return { longitude: lng, latitude: lat };
  }
  let wgsLng = lng;
  let wgsLat = lat;
  for (let i = 0; i < maxIterations; i += 1) {
    const encoded = wgs84ToGcj02(wgsLng, wgsLat);
    const dLng = lng - encoded.longitude;
    const dLat = lat - encoded.latitude;
    wgsLng += dLng;
    wgsLat += dLat;
    if (Math.abs(dLng) < 1e-9 && Math.abs(dLat) < 1e-9) break;
  }
  return { longitude: wgsLng, latitude: wgsLat };
}

/** 解析高德 `"lng,lat"` 串为 GCJ-02（不做 WGS 转换，与 JS API / 栅格瓦片一致） */
export function parseAmapGcjLngLat(value: unknown): LngLat | null {
  if (typeof value !== "string" || !value.includes(",")) return null;
  const [lngRaw, latRaw] = value.split(",", 2);
  const lng = Number.parseFloat(lngRaw);
  const lat = Number.parseFloat(latRaw);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lng === 0 && lat === 0) return null;
  return { longitude: lng, latitude: lat };
}

/** 解析高德 `"lng,lat"` 串（GCJ-02）→ WGS-84 */
export function parseAmapLngLat(value: unknown): LngLat | null {
  const g = parseAmapGcjLngLat(value);
  if (!g) return null;
  return gcj02ToWgs84(g.longitude, g.latitude);
}
