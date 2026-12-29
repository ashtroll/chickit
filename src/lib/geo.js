'use strict';
/**
 * Map geometry for delivery zones, at city scale (a few km), where treating
 * latitude/longitude as flat coordinates is accurate to well under a metre.
 * public/js/geo.js has the same point-in-zone test for the checkout.
 */

/** True when the point lies inside the polygon ([[lat, lng], ...], corners in order). Ray casting. */
function pointInPolygon({ lat, lng }, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [latI, lngI] = polygon[i];
    const [latJ, lngJ] = polygon[j];
    if (lngI > lng !== lngJ > lng && lat < ((latJ - latI) * (lng - lngI)) / (lngJ - lngI) + latI) inside = !inside;
  }
  return inside;
}

/** Area in square degrees (shoelace): only used to compare zones, so the unit does not matter. */
function polygonArea(polygon) {
  let sum = 0;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    sum += polygon[j][1] * polygon[i][0] - polygon[i][1] * polygon[j][0];
  }
  return Math.abs(sum) / 2;
}

const M_PER_DEG_LAT = 111_320;

/** Shortest distance in metres from point p to the segment a-b (all [lat, lng]), on a local flat projection. */
function pointSegmentMetres(p, a, b) {
  const kx = M_PER_DEG_LAT * Math.cos((p[0] * Math.PI) / 180);
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * M_PER_DEG_LAT;
  const bx = (b[1] - p[1]) * kx, by = (b[0] - p[0]) * M_PER_DEG_LAT;
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/**
 * True when two zones touch or overlap, allowing a gap of up to `gapMetres`
 * (zones drawn by hand rarely share an edge exactly). Neighbouring zones are
 * where riders are sent when a zone has nobody on duty.
 */
function polygonsNear(a, b, gapMetres = 150) {
  if (a.some(([lat, lng]) => pointInPolygon({ lat, lng }, b))) return true;
  if (b.some(([lat, lng]) => pointInPolygon({ lat, lng }, a))) return true;
  const edges = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);
  // Two zones laid across each other like a plus sign: edges cross, no corner inside.
  if (edges(a).some(([p, q]) => edges(b).some(([r, s]) => segmentsCross(p, q, r, s)))) return true;
  const near = (poly, other) => poly.some((p) => edges(other).some(([q, r]) => pointSegmentMetres(p, q, r) <= gapMetres));
  return near(a, b) || near(b, a);
}

function segmentsCross(p, q, r, s) {
  const side = (a, b, c) => Math.sign((b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]));
  return side(p, q, r) !== side(p, q, s) && side(r, s, p) !== side(r, s, q);
}

module.exports = { pointInPolygon, polygonArea, polygonsNear };
