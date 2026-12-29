// Checkout map pin: the customer drags the map until the fixed pin in the
// middle sits on their door, then confirms. "Find my location" gets them
// close first (phones are often 20-150 m off, more on Wi-Fi), so the last
// few metres are theirs to set.
//
// Two maps, same flow:
//  - Google (when the shop sets GOOGLE_MAPS_KEY): satellite view, so the
//    customer can pick out their own roof. It runs in its own page, /map-pick,
//    inside an iframe (see src/mapframe.js for why), driven by postMessage.
//  - OpenStreetMap through Leaflet (free, no key), loaded on first use. Also
//    the fallback if the Google map cannot load.
import { $, el } from './lib.js';

const INDIA = { lat: 22.5, lng: 79, zoom: 5 };
const AREA_ZOOM = 14; // the shop's area, before the customer is found
const ROUGH_M = 150;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const canLocate = () => 'geolocation' in navigator && window.isSecureContext;

// ---------------------------------------------------------------- OpenStreetMap
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';

let leafletPromise = null;
/** Leaflet, loaded on first use (also used by the admin's zone editor). */
export function loadLeaflet() {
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

async function osmMap(canvas, start, { serviceArea = [] } = {}) {
  const L = await loadLeaflet();
  const motion = !reducedMotion();
  const map = L.map(canvas, {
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
  // Where the shop delivers, lightly shaded: one outline per zone, no names.
  for (const outline of serviceArea) L.polygon(outline, { className: 'map-service', interactive: false }).addTo(map);
  map.setView([start.lat, start.lng], Math.min(start.zoom, 18));
  // The dialog was laid out before the map existed; measure again.
  requestAnimationFrame(() => map.invalidateSize());
  let you = null;
  return {
    doorZoom: 18, // close enough to see individual buildings
    minConfirmZoom: 16, // further out, one pixel of drag is tens of metres
    setView: async (lat, lng, zoom) => {
      map.setView([lat, lng], zoom, { animate: motion });
    },
    getCenter: async () => {
      const { lat, lng } = map.getCenter();
      return { lat, lng };
    },
    getZoom: async () => map.getZoom(),
    size: async () => ({ width: canvas.clientWidth, height: canvas.clientHeight }),
    showYou: async (lat, lng, accuracy) => {
      you?.remove();
      you = L.layerGroup([
        L.circle([lat, lng], { radius: accuracy, className: 'map-accuracy', interactive: false }),
        L.circleMarker([lat, lng], { radius: 7, className: 'map-you', interactive: false }),
      ]).addTo(map);
    },
    remove: () => map.remove(),
  };
}

// ---------------------------------------------------------------- Google Maps
const FRAME_TIMEOUT_MS = 20000;

function googleMap(canvas, start) {
  return new Promise((resolve, reject) => {
    const frame = el('iframe', { src: '/map-pick', title: 'Map', class: 'map-dialog__frame' });
    const pending = new Map();
    let nextId = 1;
    let api = null;

    const call = (cmd, args) =>
      new Promise((ok, bad) => {
        const id = nextId++;
        pending.set(id, { ok, bad });
        frame.contentWindow.postMessage({ id, cmd, args }, window.location.origin);
      });

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('map timed out'));
    }, FRAME_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      for (const { bad } of pending.values()) bad(new Error('map closed'));
      pending.clear();
      frame.remove();
    }

    async function onMessage(event) {
      if (event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
      const data = event.data || {};
      if (typeof data.id === 'number') {
        const waiter = pending.get(data.id);
        if (!waiter) return;
        pending.delete(data.id);
        if (data.error) waiter.bad(new Error(data.error));
        else waiter.ok(data.result);
        return;
      }
      if (data.event === 'error') {
        // Google can refuse the key after the map has appeared (wrong site,
        // billing off): the dialog then swaps in the OpenStreetMap map.
        if (api) api.onFail?.();
        else {
          cleanup();
          reject(new Error(`google map ${data.reason}`));
        }
        return;
      }
      if (data.event === 'ready' && !api) {
        clearTimeout(timer);
        try {
          await call('init', start);
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }
        api = {
          doorZoom: 19, // satellite photos are sharp enough to pick out a roof
          minConfirmZoom: 17,
          setView: (lat, lng, zoom) => call('setView', { lat, lng, zoom }),
          getCenter: () => call('getCenter'),
          getZoom: () => call('getZoom'),
          size: () => call('getSize'),
          showYou: (lat, lng, accuracy) => call('showYou', { lat, lng, accuracy }),
          remove: cleanup,
          onFail: null,
        };
        resolve(api);
      }
    }

    window.addEventListener('message', onMessage);
    canvas.append(frame);
  });
}

// ---------------------------------------------------------------- The dialog
let map = null; // whichever of the two maps is open
let picked = null; // the spot read when the customer confirms

function setStatus(text) {
  $('#map-status').textContent = text;
}

/** Zoom at which the whole "somewhere in here" circle fits, within street-to-door range. */
async function zoomToFit(lat, accuracy) {
  const { width, height } = await map.size();
  const metresPerPixelAtZoom0 = 156543.03 * Math.cos((lat * Math.PI) / 180);
  const fit = Math.log2((metresPerPixelAtZoom0 * Math.max(160, Math.min(width, height))) / (Math.max(accuracy, 5) * 2.4));
  return Math.max(map.minConfirmZoom, Math.min(map.doorZoom, Math.floor(fit)));
}

async function showFound({ latitude, longitude, accuracy }) {
  await map.showYou(latitude, longitude, accuracy);
  await map.setView(latitude, longitude, await zoomToFit(latitude, accuracy));
  const metres = Math.round(accuracy);
  setStatus(
    metres > ROUGH_M
      ? `Your phone found you only roughly (within about ${metres} m). Move the map so the pin sits on your door.`
      : `Found you, within about ${metres} m (the blue dot). Move the map so the pin sits exactly on your door.`,
  );
}

function findMe() {
  const button = $('#map-findme');
  button.disabled = true;
  button.classList.add('is-busy');
  setStatus('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      button.disabled = false;
      button.classList.remove('is-busy');
      if (map) showFound(pos.coords).catch(() => {});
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
 *   provider:   'google' or 'osm' (from /api/config)
 *   serviceArea: zone outlines ([[lat, lng], ...] each) to shade on the map
 */
export async function pickLocation({ current = null, areaCenter = null, provider = 'osm', serviceArea = [] } = {}) {
  const dialog = $('#map-dialog');
  const opener = document.activeElement;
  dialog.showModal();
  setStatus('Loading the map…');
  const done = waitForClose(dialog, opener);

  const canvas = $('#map-canvas');
  // The Google map takes keyboard focus inside its own frame.
  canvas.tabIndex = provider === 'google' ? -1 : 0;
  const start = current
    ? { lat: current.lat, lng: current.lng, zoom: 19 }
    : areaCenter
      ? { lat: areaCenter.lat, lng: areaCenter.lng, zoom: AREA_ZOOM }
      : INDIA;

  let opened = null;
  try {
    opened = provider === 'google' ? await googleMap(canvas, start).catch(() => osmMap(canvas, start, { serviceArea })) : await osmMap(canvas, start, { serviceArea });
  } catch {
    opened = null;
  }
  if (!dialog.open) {
    // Closed while the map was loading.
    opened?.remove();
    return done;
  }
  if (!opened) {
    setStatus('The map could not load. Check your internet connection, or order with your address only.');
    return done;
  }
  map = opened;
  if (provider === 'google') {
    opened.onFail = async () => {
      if (map !== opened || !dialog.open) return;
      const view = await Promise.all([opened.getCenter(), opened.getZoom()]).catch(() => null);
      opened.remove();
      map = null;
      try {
        map = await osmMap(canvas, view ? { ...view[0], zoom: view[1] } : start, { serviceArea });
        setStatus('Showing the basic map. Move it until the pin sits on your door.');
      } catch {
        setStatus('The map could not load. Check your internet connection, or order with your address only.');
      }
    };
  }

  const findButton = $('#map-findme');
  findButton.hidden = !canLocate();
  findButton.onclick = findMe;
  if (current) setStatus('This is your pin. Move the map to change it.');
  else if (canLocate()) findMe();
  else setStatus('Move and zoom the map until the pin sits on your door.');

  const confirm = $('#map-confirm');
  confirm.onclick = async () => {
    if (!map) return;
    const zoom = await map.getZoom();
    if (zoom < map.minConfirmZoom) {
      const { lat, lng } = await map.getCenter();
      await map.setView(lat, lng, Math.min(map.doorZoom, zoom + 3));
      setStatus('Zoomed in so you can place the pin on your house. Check it, then confirm.');
      return;
    }
    // Read the spot before closing: closing removes the map.
    picked = await map.getCenter();
    dialog.returnValue = 'confirm';
    dialog.close();
  };
  return done;
}

function waitForClose(dialog, opener) {
  dialog.returnValue = '';
  picked = null;
  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      const value = dialog.returnValue === 'confirm' && picked ? { lat: picked.lat, lng: picked.lng, accuracy: null } : null;
      map?.remove();
      map = null;
      picked = null;
      if (opener?.isConnected) opener.focus();
      resolve(value);
    };
    dialog.addEventListener('close', onClose);
    $('#map-cancel').onclick = () => dialog.close();
    $('#map-close').onclick = () => dialog.close();
  });
}
