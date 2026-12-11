// Checkout map pin: the customer drags the map until the fixed pin in the
// middle sits on their door, then confirms. "Find my location" gets them
// close first (phones are often 20-150 m off, more on Wi-Fi), so the last
// few metres are theirs to set. Leaflet + OpenStreetMap tiles, loaded only
// when the map is opened.
import { $ } from './lib.js';

const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
const INDIA = { center: [22.5, 79], zoom: 5 };
const AREA_ZOOM = 14; // the shop's area, before the customer is found
const DOOR_ZOOM = 18; // close enough to see individual buildings
const MIN_CONFIRM_ZOOM = 16; // further out, one pixel of drag is tens of metres
const ROUGH_M = 150;

let leafletPromise = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletPromise) {
    leafletPromise = new Promise((resolve, reject) => {
      const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/vendor/leaflet/leaflet.css' });
      const script = Object.assign(document.createElement('script'), { src: '/vendor/leaflet/leaflet.js', async: true });
      script.onload = () => resolve(window.L);
      script.onerror = () => {
        leafletPromise = null;
        reject(new Error('map failed to load'));
      };
      document.head.append(css, script);
    });
  }
  return leafletPromise;
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const canLocate = () => 'geolocation' in navigator && window.isSecureContext;

let map = null;
let youAreHere = null; // blue dot + accuracy circle from the phone's location

function setStatus(text) {
  $('#map-status').textContent = text;
}

function showFound(L, { latitude, longitude, accuracy }) {
  const here = [latitude, longitude];
  youAreHere?.remove();
  youAreHere = L.layerGroup([
    L.circle(here, { radius: accuracy, className: 'map-accuracy', interactive: false }),
    L.circleMarker(here, { radius: 7, className: 'map-you', interactive: false }),
  ]).addTo(map);
  // Zoom so the whole "somewhere in here" circle is visible, but never further
  // out than street level.
  const zoom = Math.max(MIN_CONFIRM_ZOOM, Math.min(DOOR_ZOOM, map.getBoundsZoom(L.latLng(here).toBounds(accuracy * 2.4))));
  map.setView(here, zoom, { animate: !reducedMotion() });
  const metres = Math.round(accuracy);
  setStatus(
    metres > ROUGH_M
      ? `Your phone found you only roughly (within about ${metres} m). Move the map so the pin sits on your door.`
      : `Found you, within about ${metres} m (the blue dot). Move the map so the pin sits exactly on your door.`,
  );
}

function findMe(L) {
  const button = $('#map-findme');
  button.disabled = true;
  button.classList.add('is-busy');
  setStatus('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      button.disabled = false;
      button.classList.remove('is-busy');
      if (map) showFound(L, pos.coords);
    },
    (err) => {
      button.disabled = false;
      button.classList.remove('is-busy');
      setStatus(
        err.code === err.PERMISSION_DENIED
          ? 'Location permission is off. Move and zoom the map to your house instead.'
          : 'Could not find your location. Move and zoom the map to your house instead.',
      );
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
  );
}

/**
 * Opens the map. Resolves to { lat, lng, accuracy: null } when the customer
 * confirms a spot (the pin is where they put it, so no accuracy radius), or
 * null if they close the map.
 *   current:    an existing pin to start from
 *   areaCenter: { lat, lng } of the shop, used when nothing better is known
 */
export async function pickLocation({ current = null, areaCenter = null } = {}) {
  const dialog = $('#map-dialog');
  const opener = document.activeElement;
  dialog.showModal();
  setStatus('Loading the map…');

  let L;
  try {
    L = await loadLeaflet();
  } catch {
    setStatus('The map could not load. Check your internet connection, or order with your address only.');
    return waitForClose(dialog, opener, () => null);
  }

  const motion = !reducedMotion();
  map = L.map($('#map-canvas'), {
    zoomControl: true,
    attributionControl: true,
    maxZoom: 19,
    minZoom: 4,
    zoomAnimation: motion,
    fadeAnimation: motion,
    markerZoomAnimation: motion,
    inertia: motion,
  });
  map.attributionControl.setPrefix(false);
  L.tileLayer(TILE_URL, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);

  if (current) {
    map.setView([current.lat, current.lng], DOOR_ZOOM);
    setStatus('This is your pin. Move the map to change it.');
  } else if (areaCenter) {
    map.setView([areaCenter.lat, areaCenter.lng], AREA_ZOOM);
  } else {
    map.setView(INDIA.center, INDIA.zoom);
  }
  // The dialog was laid out before the map existed; measure again.
  requestAnimationFrame(() => map?.invalidateSize());

  const findButton = $('#map-findme');
  findButton.hidden = !canLocate();
  findButton.onclick = () => findMe(L);
  if (!current) {
    if (canLocate()) findMe(L);
    else setStatus('Move and zoom the map until the pin sits on your door.');
  }

  const confirm = $('#map-confirm');
  confirm.onclick = () => {
    if (map.getZoom() < MIN_CONFIRM_ZOOM) {
      map.setZoom(Math.min(DOOR_ZOOM, map.getZoom() + 3), { animate: motion });
      setStatus('Zoomed in so you can place the pin on your house. Check it, then confirm.');
      return;
    }
    dialog.returnValue = 'confirm';
    dialog.close();
  };

  return waitForClose(dialog, opener, () => {
    if (dialog.returnValue !== 'confirm') return null;
    const { lat, lng } = map.getCenter();
    return { lat, lng, accuracy: null };
  });
}

function waitForClose(dialog, opener, result) {
  dialog.returnValue = '';
  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      const value = result();
      map?.remove();
      map = null;
      youAreHere = null;
      if (opener?.isConnected) opener.focus();
      resolve(value);
    };
    dialog.addEventListener('close', onClose);
    $('#map-cancel').onclick = () => dialog.close();
    $('#map-close').onclick = () => dialog.close();
  });
}
