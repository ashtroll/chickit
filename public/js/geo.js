// Same point-in-zone test as src/lib/geo.js, so the checkout can tell the
// customer straight away whether the shop delivers to their pin. The server
// checks again when the order is placed.

/** True when the point lies inside the polygon ([[lat, lng], ...], corners in order). */
export function pointInPolygon({ lat, lng }, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [latI, lngI] = polygon[i];
    const [latJ, lngJ] = polygon[j];
    if (lngI > lng !== lngJ > lng && lat < ((latJ - latI) * (lng - lngI)) / (lngJ - lngI) + latI) inside = !inside;
  }
  return inside;
}

/** True when the point is inside any of the shop's zones. */
export const insideAny = (point, polygons) => polygons.some((polygon) => pointInPolygon(point, polygon));
