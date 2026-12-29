// New-order alerts on this phone even when Chickit is closed (Web Push).
// The butcher turns them on once per phone; public/sw.js shows the alerts.
const SW_URL = '/sw.js';

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

/**
 * 'unsupported' (no push in this browser), 'needs-install' (iPhone: add to Home
 * Screen first), 'denied' (blocked in the browser settings), or 'ok'.
 */
export function pushAvailability() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return isIos() && !isStandalone() ? 'needs-install' : 'unsupported';
  }
  if (Notification.permission === 'denied') return 'denied';
  return 'ok';
}

function keyBytes(base64url) {
  const padded = `${base64url}${'='.repeat((4 - (base64url.length % 4)) % 4)}`.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

const toBase64url = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function registration() {
  return (await navigator.serviceWorker.getRegistration('/')) || navigator.serviceWorker.register(SW_URL, { scope: '/' });
}

/** The phone's current subscription, or null. Never asks for permission. */
export async function currentSubscription() {
  if (pushAvailability() !== 'ok' || Notification.permission !== 'granted') return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

/**
 * Turns alerts on: asks permission (must run from a tap), subscribes and tells
 * the server. `call` is the butcher panel's API function.
 */
export async function enablePush(call) {
  const availability = pushAvailability();
  if (availability !== 'ok') throw Object.assign(new Error(availability), { code: availability });
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw Object.assign(new Error('denied'), { code: 'denied' });
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const { publicKey } = await call('/api/staff/push/key');
  let sub = await reg.pushManager.getSubscription();
  // A subscription made with another server key cannot receive our pushes: replace it.
  const current = sub?.options?.applicationServerKey;
  if (sub && current && toBase64url(current) !== publicKey.replace(/=+$/, '')) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await call('/api/staff/push/subscribe', { method: 'POST', body: sub.toJSON() });
  return sub;
}

/** Re-sends an existing subscription to the server (quietly), e.g. after a login. */
export async function resyncPush(call) {
  try {
    const sub = await currentSubscription();
    if (sub) await call('/api/staff/push/subscribe', { method: 'POST', body: sub.toJSON() });
    return Boolean(sub);
  } catch {
    return false;
  }
}

/** Turns alerts off on this phone. Works without a login: the push service forgets the address. */
export async function disablePush(call) {
  const sub = await currentSubscription();
  if (!sub) return;
  if (call) await call('/api/staff/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}
