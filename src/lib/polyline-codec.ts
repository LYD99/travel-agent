/**
 * Google Encoded Polyline Algorithm Format (precision 1e5).
 * Used by OSRM, Leaflet RealMap decode, and AMap route stitching (WGS-84 lat,lng order).
 */

export function encodeGooglePolyline(points: Array<[number, number]>): string {
  let lastLat = 0;
  let lastLng = 0;
  let result = "";

  const encodeSigned = (value: number) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    let out = "";
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
    return out;
  };

  for (const [lat, lng] of points) {
    const roundedLat = Math.round(lat * 1e5);
    const roundedLng = Math.round(lng * 1e5);
    result += encodeSigned(roundedLat - lastLat);
    result += encodeSigned(roundedLng - lastLng);
    lastLat = roundedLat;
    lastLng = roundedLng;
  }
  return result;
}
