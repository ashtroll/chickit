// Hash router: "/" storefront, "#track/<token>" order tracking,
// "#butcher" butcher panel, "#admin" admin panel, "#rider" rider panel.
// Hiding views is only a UI concern: every staff API call is authorised on the server.
import { startStore, stopStore, getShopPhone } from './store.js';
import { startTrack, stopTrack } from './track.js';
import { startButcher, stopButcher } from './butcher.js';
import { startAdmin, stopAdmin } from './admin.js';
import { startRider, stopRider } from './rider.js';

const ROUTES = {
  store: { viewId: 'view-store', title: 'Fresh Chicken, Mutton & Fish Delivery in Bareilly | Chickit', start: () => startStore(), stop: stopStore },
  track: { viewId: 'view-track', title: 'Track your order | Chickit', start: (r) => startTrack(r.token, getShopPhone()), stop: stopTrack },
  butcher: { viewId: 'view-staff', title: 'Butcher panel | Chickit', start: () => startButcher(), stop: stopButcher },
  admin: { viewId: 'view-staff', title: 'Admin panel | Chickit', start: () => startAdmin(), stop: stopAdmin },
  rider: { viewId: 'view-staff', title: 'Rider | Chickit', start: () => startRider(), stop: stopRider },
};
let current = null;

function parseRoute() {
  let hash = '';
  try {
    hash = decodeURIComponent(location.hash.slice(1));
  } catch {
    return { name: 'store' }; // malformed link: fall back to the shop
  }
  if (hash === 'butcher') return { name: 'butcher' };
  if (hash === 'admin') return { name: 'admin' };
  if (hash === 'rider') return { name: 'rider' };
  if (hash.startsWith('track/')) return { name: 'track', token: hash.slice(6) };
  return { name: 'store' };
}

function route() {
  const next = parseRoute();
  const config = ROUTES[next.name];
  if (current) ROUTES[current].stop();
  current = next.name;
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== config.viewId;
  document.title = config.title;
  document.body.dataset.route = next.name;
  window.scrollTo(0, 0);

  config.start(next);

  // Keep staff panels out of search engines.
  const robots = document.querySelector('meta[name="robots"]');
  if (next.name !== 'store') {
    if (!robots) document.head.append(Object.assign(document.createElement('meta'), { name: 'robots', content: 'noindex' }));
  } else if (robots) robots.remove();
}

window.addEventListener('hashchange', route);
route();
