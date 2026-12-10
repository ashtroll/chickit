// Hash router: "/" storefront, "#track/<token>" order tracking,
// "#butcher" butcher panel, "#admin" admin panel.
// Hiding views is only a UI concern: every staff API call is authorised on the server.
import { startStore, stopStore, getShopPhone } from './store.js';
import { startTrack, stopTrack } from './track.js';
import { startButcher, stopButcher } from './butcher.js';
import { startAdmin, stopAdmin } from './admin.js';

const TITLES = {
  store: 'FreshCut | Fresh chicken, cut to order',
  track: 'Track your order | FreshCut',
  butcher: 'Butcher panel | FreshCut',
  admin: 'Admin panel | FreshCut',
};
let current = null;

function parseRoute() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash === 'butcher') return { name: 'butcher' };
  if (hash === 'admin') return { name: 'admin' };
  if (hash.startsWith('track/')) return { name: 'track', token: hash.slice(6) };
  return { name: 'store' };
}

function stopCurrent() {
  if (current === 'store') stopStore();
  if (current === 'track') stopTrack();
  if (current === 'butcher') stopButcher();
  if (current === 'admin') stopAdmin();
}

function route() {
  const next = parseRoute();
  stopCurrent();
  current = next.name;
  const viewId = { store: 'view-store', track: 'view-track', butcher: 'view-staff', admin: 'view-staff' }[next.name];
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== viewId;
  document.title = TITLES[next.name];
  document.body.dataset.route = next.name;
  window.scrollTo(0, 0);

  if (next.name === 'store') startStore();
  else if (next.name === 'track') startTrack(next.token, getShopPhone());
  else if (next.name === 'butcher') startButcher();
  else startAdmin();

  // Keep staff panels out of search engines.
  let robots = document.querySelector('meta[name="robots"]');
  if (next.name !== 'store') {
    if (!robots) document.head.append(Object.assign(document.createElement('meta'), { name: 'robots', content: 'noindex' }));
  } else if (robots) robots.remove();
}

window.addEventListener('hashchange', route);
route();
