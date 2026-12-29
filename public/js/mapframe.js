// Runs inside /map-pick (the Google map in the checkout map dialog). The
// checkout page (public/js/mappin.js) drives it with postMessage commands;
// only messages from our own page in the parent window are accepted.
(function () {
  'use strict';
  const ORIGIN = window.location.origin;
  const parentWin = window.parent;
  const send = (message) => parentWin.postMessage(message, ORIGIN);

  let map = null;
  let youDot = null;
  let youCircle = null;
  let failed = false;

  function fail(reason) {
    if (failed) return;
    failed = true;
    send({ event: 'error', reason });
  }

  // Google calls this when the key is refused (wrong site, API not enabled, billing off).
  window.gm_authFailure = () => fail('auth');
  window.chickitMapReady = () => send({ event: 'ready' });

  const commands = {
    init({ lat, lng, zoom }) {
      const g = window.google.maps;
      map = new g.Map(document.getElementById('map'), {
        center: { lat, lng },
        zoom,
        // Satellite photo with road names: customers recognise their own roof.
        mapTypeId: 'hybrid',
        tilt: 0,
        minZoom: 4,
        maxZoom: 21,
        // One finger moves the map on phones (the dialog fills the screen).
        gestureHandling: 'greedy',
        clickableIcons: false,
        disableDefaultUI: true,
        zoomControl: true,
        // Bottom right is taken by the shop's "Find my location" button.
        zoomControlOptions: { position: g.ControlPosition.RIGHT_CENTER },
        mapTypeControl: true,
        mapTypeControlOptions: { mapTypeIds: ['hybrid', 'roadmap'], position: g.ControlPosition.TOP_LEFT },
      });
      return true;
    },
    setView({ lat, lng, zoom }) {
      map.setZoom(zoom);
      map.setCenter({ lat, lng });
      return true;
    },
    getCenter() {
      const c = map.getCenter();
      return { lat: c.lat(), lng: c.lng() };
    },
    getZoom() {
      return map.getZoom();
    },
    getSize() {
      const box = document.getElementById('map');
      return { width: box.clientWidth, height: box.clientHeight };
    },
    showYou({ lat, lng, accuracy }) {
      const g = window.google.maps;
      youCircle?.setMap(null);
      youDot?.setMap(null);
      youCircle = new g.Circle({
        map, center: { lat, lng }, radius: accuracy, clickable: false,
        strokeColor: '#1A73E8', strokeOpacity: 0.6, strokeWeight: 1.5, fillColor: '#1A73E8', fillOpacity: 0.12,
      });
      youDot = new g.Marker({
        map, position: { lat, lng }, clickable: false, title: 'You are about here',
        icon: { path: g.SymbolPath.CIRCLE, scale: 7, fillColor: '#1A73E8', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 3 },
      });
      return true;
    },
  };

  window.addEventListener('message', (event) => {
    if (event.origin !== ORIGIN || event.source !== parentWin) return;
    const { id, cmd, args } = event.data || {};
    if (typeof id !== 'number' || !Object.prototype.hasOwnProperty.call(commands, cmd)) return;
    try {
      if (!map && cmd !== 'init' && cmd !== 'getSize') throw new Error('map not ready');
      send({ id, result: commands[cmd](args || {}) });
    } catch (err) {
      send({ id, error: String(err && err.message) });
    }
  });

  const key = document.body.dataset.key;
  const script = document.createElement('script');
  script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&region=IN&language=en&callback=chickitMapReady`;
  script.async = true;
  script.onerror = () => fail('load');
  document.head.append(script);
})();
