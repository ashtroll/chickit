// Shared staff helpers (butcher, admin, rider): token storage, login screen, top bar and tabs.
//
// Token storage: the bearer token is kept in localStorage so the shop phone
// stays logged in for the shift (12 h server-side expiry by default). The
// strict Content-Security-Policy (no inline or third-party scripts) and
// textContent-only rendering protect it against XSS; logout deletes it on
// both the device and the server.
import { el, $, api, ApiError, withBusy, toast } from './lib.js';

const ROLE_LABEL = { butcher: 'Butcher panel', admin: 'Admin panel', rider: 'Rider' };
const storageKey = (role) => `chickit.staff.${role}`;

export function getToken(role) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(role)) || 'null');
    if (saved && typeof saved.token === 'string' && saved.expiresAt > Date.now()) return saved.token;
  } catch {
    /* fall through */
  }
  clearToken(role);
  return null;
}

export function clearToken(role) {
  localStorage.removeItem(storageKey(role));
}

export function saveToken(role, session) {
  localStorage.setItem(storageKey(role), JSON.stringify({ token: session.token, expiresAt: session.expiresAt }));
}

/** Calls the API with this role's token; on 401 the token is dropped and `onExpired` runs. */
export function staffApi(role, onExpired) {
  return async (path, options = {}) => {
    try {
      return await api(path, { ...options, token: getToken(role) });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken(role);
        onExpired?.();
      }
      throw err;
    }
  };
}

export function setConnectionBanner(state) {
  const banner = $('#conn-banner');
  if (state === 'offline') {
    banner.textContent = 'Connection lost. Retrying automatically…';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

/** Sets the top bar for a staff role. `actions` are extra nodes (e.g. sound toggle). */
export function setStaffBar(role, actions = []) {
  $('#staff-role').textContent = ROLE_LABEL[role] || '';
  $('#staff-actions').replaceChildren(...actions);
}

export function logoutButton(role, onDone) {
  return el('button', {
    type: 'button',
    class: 'btn btn--outline btn--sm',
    text: 'Log out',
    onclick: async (event) => {
      await withBusy(event.currentTarget, async () => {
        try {
          await api('/api/logout', { method: 'POST', token: getToken(role) });
        } catch {
          /* token may already be expired; still log out locally */
        }
      });
      clearToken(role);
      toast('Logged out.');
      onDone();
    },
  });
}

/** Renders the login screen. Resolves when the user has logged in. */
export function renderLogin(role, { message = '' } = {}) {
  setStaffBar(role, [el('a', { class: 'btn btn--ghost btn--sm', href: '/' }, 'Back to shop')]);
  setConnectionBanner('online');
  return new Promise((resolve) => {
    const error = el('p', { class: 'form-alert', role: 'alert', hidden: !message }, message);
    const password = el('input', {
      id: 'staff-password',
      name: 'password',
      type: 'password',
      autocomplete: 'current-password',
      required: true,
      maxlength: 200,
    });
    const submit = el('button', { type: 'submit', class: 'btn btn--primary btn--block btn--lg' }, 'Log in');
    const form = el(
      'form',
      { class: 'login-card', novalidate: true },
      el('h1', { class: 'login-card__title' }, ROLE_LABEL[role]),
      el('p', { class: 'login-card__lede' }, role === 'butcher' ? 'Log in to see incoming orders and update today\'s stock.' : 'Log in to manage products and see sales.'),
      error,
      el('div', { class: 'field' }, el('label', { for: 'staff-password' }, 'Password'), password),
      submit,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!password.value) {
        error.textContent = 'Enter the password.';
        error.hidden = false;
        password.focus();
        return;
      }
      await withBusy(submit, async () => {
        try {
          const session = await api('/api/login', { method: 'POST', body: { role, password: password.value } });
          saveToken(role, session);
          resolve(session);
        } catch (err) {
          error.textContent = err.status === 401 ? 'Incorrect password. Try again.' : err.message;
          error.hidden = false;
          password.select();
        }
      });
    });
    $('#staff-root').replaceChildren(el('div', { class: 'login-wrap' }, form));
    password.focus();
  });
}

/** Accessible tab bar. `tabs` = [{ id, label }]. Returns { node, select(id) }. */
export function tabBar(tabs, onSelect) {
  const buttons = tabs.map((t) =>
    el('button', {
      type: 'button',
      role: 'tab',
      id: `tab-${t.id}`,
      class: 'tab',
      'aria-controls': 'staff-panel',
      'aria-selected': 'false',
      tabindex: '-1',
      onclick: () => select(t.id, true),
    }, t.label, el('span', { class: 'tab__badge', hidden: true, dataset: { badge: t.id } })),
  );
  const node = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Sections' }, buttons);
  node.addEventListener('keydown', (event) => {
    const index = buttons.indexOf(document.activeElement);
    if (index < 0 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const next = buttons[(index + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
    next.focus();
    next.click();
  });
  function select(id, focus = false) {
    buttons.forEach((b, i) => {
      const on = tabs[i].id === id;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    onSelect(id);
  }
  function badge(id, count) {
    const b = node.querySelector(`[data-badge="${id}"]`);
    if (!b) return;
    b.textContent = String(count);
    b.hidden = !count;
  }
  return { node, select, badge };
}

/**
 * Downloads a file from a staff endpoint. These need the bearer token, which a
 * plain link cannot send, so the file is fetched and handed to the browser as
 * a blob download. The file name comes from the server's Content-Disposition.
 */
export async function downloadFile(role, url, { fallbackName = 'download', onExpired } = {}) {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${getToken(role)}` }, credentials: 'same-origin' });
    if (res.status === 401) {
      clearToken(role);
      onExpired?.();
      return;
    }
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      throw new Error(payload?.error?.message || `Download failed (${res.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || fallbackName;
    const href = URL.createObjectURL(await res.blob());
    const link = el('a', { href, download: name, hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  } catch (err) {
    toast(err instanceof TypeError ? 'No connection. Check your internet and try again.' : err.message, 'error', 5000);
  }
}

/** "Receipt" button for staff screens (shop copy of the order receipt). */
export function receiptButton(role, order, { onExpired, className = 'btn btn--outline btn--sm' } = {}) {
  return el('button', {
    type: 'button',
    class: className,
    text: 'Receipt',
    'aria-label': `Download receipt for order ${order.orderNumber}`,
    onclick: (event) =>
      withBusy(event.currentTarget, () =>
        downloadFile(role, `/api/staff/orders/${order.id}/receipt`, { fallbackName: `shop-copy-receipt-${order.orderNumber}.pdf`, onExpired }),
      ),
  });
}
export const STATUS_LABEL = {
  placed: 'New',
  accepted: 'Accepted',
  preparing: 'Preparing',
  ready: 'Ready for pickup',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export const statusBadge = (status) => el('span', { class: `badge badge--${status}` }, STATUS_LABEL[status] || status);

/** Keeps keyboard focus on an equivalent control after a panel re-render. */
export function preserveFocus(root, render) {
  const key = document.activeElement?.closest?.('[data-focus-key]')?.dataset.focusKey;
  render();
  if (key) root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
}

/** Coloured zone label for staff screens ("Civil Lines"). Colour comes from the shop's fixed palette. */
export function zoneTag(zone, { large = false } = {}) {
  if (!zone) return null;
  const tag = el('span', { class: `zone-tag${large ? ' zone-tag--lg' : ''}` }, zone.name);
  tag.style.setProperty('--zone', zone.color);
  return tag;
}
