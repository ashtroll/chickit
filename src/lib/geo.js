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

module.exports = { pointInPolygon, polygonArea };
