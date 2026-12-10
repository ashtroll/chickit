// Admin panel (#admin): sales overview, searchable order history and product management.
import { el, $, formatINR, formatKg, formatDateTime, createPoller, toast, confirmDialog, withBusy, showFieldErrors, PAYMENT_LABELS } from './lib.js';
import { getToken, staffApi, renderLogin, setStaffBar, logoutButton, tabBar, statusBadge, setConnectionBanner, STATUS_LABEL } from './staff-common.js';

const ROLE = 'admin';
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

let active = false;
let awaitingLogin = false;
let call = null;
let tabs = null;
let dashPoller = null;
let currentTab = 'overview';
const orderQuery = { q: '', status: '', from: '', to: '', page: 1 };
let searchTimer = null;
let products = [];

const panel = () => $('#staff-panel');

function istToday(offsetDays = 0) {
  const d = new Date(Date.now() + 330 * 60000 + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

// ---------------- Overview ----------------
function metric(label, value, note) {
  return el('div', { class: 'metric' }, el('dt', {}, label), el('dd', {}, value), note ? el('p', { class: 'metric__note' }, note) : null);
}

async function renderOverview() {
  const data = await call('/api/admin/dashboard');
  if (currentTab !== 'overview') return;
  panel().replaceChildren(
    el('h2', { class: 'panel-title' }, 'Today'),
    el(
      'dl',
      { class: 'metrics metrics--lead' },
      metric('Orders today', String(data.todayOrders)),
      metric('Revenue today', formatINR(data.todayRevenue), `${data.todayDelivered} delivered order${data.todayDelivered === 1 ? '' : 's'}`),
      metric('In progress', String(data.inProgressOrders), `${formatINR(data.inProgressValue)} not yet delivered`),
    ),
    el('h2', { class: 'panel-title' }, 'All time'),
    el(
      'dl',
      { class: 'metrics' },
      metric('Total orders', String(data.totalOrders)),
      metric('Revenue', formatINR(data.allTimeRevenue)),
      metric('Delivered', String(data.deliveredOrders)),
      metric('Rejected or cancelled', String(data.rejectedOrCancelledOrders)),
    ),
    el(
      'p',
      { class: 'panel-lede' },
      'Revenue counts delivered orders only, on the day they were delivered (India time). Orders still in progress are shown separately as pending value. Rejected and cancelled orders never count.',
    ),
  );
}

// ---------------- Orders ----------------
function orderFilters() {
  const search = el('input', { id: 'f-q', type: 'search', value: orderQuery.q, placeholder: 'Order no., name, phone or address', maxlength: 80 });
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      orderQuery.q = search.value.trim();
      orderQuery.page = 1;
      loadOrders();
    }, 300);
  });
  const status = el(
    'select',
    { id: 'f-status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'active' }, 'Open (not finished)'),
    el('option', { value: 'closed' }, 'Finished'),
    Object.entries(STATUS_LABEL).map(([v, label]) => el('option', { value: v }, label)),
  );
  status.value = orderQuery.status;
  const from = el('input', { id: 'f-from', type: 'date', value: orderQuery.from, max: istToday() });
  const to = el('input', { id: 'f-to', type: 'date', value: orderQuery.to, max: istToday() });
  const onChange = () => {
    orderQuery.status = status.value;
    orderQuery.from = from.value;
    orderQuery.to = to.value;
    orderQuery.page = 1;
    loadOrders();
  };
  [status, from, to].forEach((n) => n.addEventListener('change', onChange));
  const quick = (label, f, t) =>
    el('button', {
      type: 'button',
      class: 'chip',
      text: label,
      onclick: () => {
        from.value = f;
        to.value = t;
        onChange();
      },
    });
  return el(
    'div',
    { class: 'filters' },
    el('div', { class: 'field filters__search' }, el('label', { for: 'f-q' }, 'Search'), search),
    el('div', { class: 'field' }, el('label', { for: 'f-status' }, 'Status'), status),
    el('div', { class: 'field' }, el('label', { for: 'f-from' }, 'From'), from),
    el('div', { class: 'field' }, el('label', { for: 'f-to' }, 'To'), to),
    el('div', { class: 'filters__quick' }, quick('Today', istToday(), istToday()), quick('Last 7 days', istToday(-6), istToday()), quick('All dates', '', '')),
  );
}

async function loadOrders() {
  const results = $('#order-results');
  if (!results) return;
  results.setAttribute('aria-busy', 'true');
  const params = new URLSearchParams({ page: String(orderQuery.page), pageSize: '25' });
  for (const k of ['q', 'status', 'from', 'to']) if (orderQuery[k]) params.set(k, orderQuery[k]);
  try {
    const data = await call(`/api/admin/orders?${params}`);
    if (currentTab !== 'orders') return;
    renderOrderTable(results, data);
  } catch (err) {
    if (err.status !== 401) results.replaceChildren(el('p', { class: 'notice notice--error' }, err.message));
  } finally {
    results.removeAttribute('aria-busy');
  }
}

function renderOrderTable(host, data) {
  if (!data.orders.length) {
    host.replaceChildren(el('p', { class: 'empty-state' }, 'No orders match these filters.'));
    return;
  }
  const rows = data.orders.map((o) =>
    el(
      'tr',
      {},
      el('th', { scope: 'row' }, o.orderNumber),
      el('td', { class: 'nowrap' }, formatDateTime(o.createdAt)),
      el('td', {}, o.customerName),
      el('td', { class: 'nowrap' }, el('a', { href: `tel:+91${o.phone}` }, o.phone)),
      el('td', { class: 'addr' }, o.address, o.landmark ? ` (near ${o.landmark})` : ''),
      el('td', {}, el('ul', { class: 'cell-list' }, o.items.map((i) => el('li', {}, `${i.name}: ${formatKg(i.quantityKg)}`)))),
      el('td', { class: 'num nowrap' }, formatINR(o.total)),
      el('td', {}, PAYMENT_LABELS[o.paymentMethod]),
      el('td', {}, statusBadge(o.status), o.statusReason ? el('p', { class: 'cell-note' }, o.statusReason) : null),
    ),
  );
  const pager = el(
    'nav',
    { class: 'pager', 'aria-label': 'Order pages' },
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      disabled: data.page <= 1,
      text: 'Previous',
      onclick: () => {
        orderQuery.page -= 1;
        loadOrders();
      },
    }),
    el('p', {}, `Page ${data.page} of ${data.pages} (${data.total} order${data.total === 1 ? '' : 's'})`),
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      disabled: data.page >= data.pages,
      text: 'Next',
      onclick: () => {
        orderQuery.page += 1;
        loadOrders();
      },
    }),
  );
  host.replaceChildren(
    el(
      'div',
      { class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': 'Orders table, scrolls sideways' },
      el(
        'table',
        { class: 'data-table' },
        el(
          'thead',
          {},
          el('tr', {}, ['Order', 'Date', 'Customer', 'Phone', 'Address', 'Items', 'Total', 'Payment', 'Status'].map((h) => el('th', { scope: 'col' }, h))),
        ),
        el('tbody', {}, rows),
      ),
    ),
    pager,
  );
}

function renderOrdersTab() {
  panel().replaceChildren(el('h2', { class: 'panel-title' }, 'Orders'), orderFilters(), el('div', { id: 'order-results', 'aria-live': 'polite' }));
  loadOrders();
}

// ---------------- Products ----------------
function productForm(product = null) {
  const isEdit = Boolean(product);
  const categories = [...new Set(products.map((p) => p.category))];
  const preview = el('img', { class: 'img-preview', alt: '', hidden: !product?.imageUrl, src: product?.imageUrl || null });
  const fileInput = el('input', { id: 'p-image', name: 'image', type: 'file', accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp', 'aria-describedby': 'p-image-hint p-image-error' });
  const removeImage = isEdit && product.imageUrl ? el('input', { id: 'p-removeImage', type: 'checkbox', name: 'removeImage' }) : null;
  let previewUrl = null;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    const error = $('#p-image-error');
    error.textContent = '';
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (!file) return;
    if (!IMAGE_TYPES.includes(file.type) || !/\.(jpe?g|png|webp)$/i.test(file.name)) {
      error.textContent = 'Choose a JPG, PNG or WebP image.';
      fileInput.value = '';
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      error.textContent = 'This image is larger than 5 MB.';
      fileInput.value = '';
      return;
    }
    previewUrl = URL.createObjectURL(file);
    preview.src = previewUrl;
    preview.hidden = false;
    if (removeImage) removeImage.checked = false;
  });

  const field = (id, label, input, hint) =>
    el('div', { class: 'field' }, el('label', { for: `p-${id}` }, label), input, hint ? el('p', { class: 'field__hint', id: `p-${id}-hint` }, hint) : null, el('p', { class: 'field__error', id: `p-${id}-error` }));

  const submit = el('button', { type: 'submit', class: 'btn btn--primary' }, isEdit ? 'Save changes' : 'Add product');
  const alertBox = el('p', { class: 'form-alert', role: 'alert', hidden: true });
  const form = el(
    'form',
    { class: 'product-form', novalidate: true, 'aria-labelledby': 'pf-title' },
    el('h3', { id: 'pf-title', class: 'panel-subtitle' }, isEdit ? `Edit ${product.name}` : 'New product'),
    alertBox,
    el(
      'div',
      { class: 'product-form__grid' },
      el(
        'div',
        {},
        field('name', 'Product name', el('input', { id: 'p-name', name: 'name', required: true, maxlength: 60, value: product?.name || '' })),
        field('category', 'Category', el('input', { id: 'p-category', name: 'category', required: true, maxlength: 30, list: 'p-category-list', value: product?.category || '' }), 'Customers filter by category on the shop.'),
        el('datalist', { id: 'p-category-list' }, categories.map((c) => el('option', { value: c }))),
        field('pricePerKg', 'Price per kg (₹)', el('input', { id: 'p-pricePerKg', name: 'pricePerKg', type: 'number', inputmode: 'numeric', min: 1, max: 100000, step: 1, required: true, value: product ? String(product.pricePerKg) : '' }), 'Whole rupees. Existing orders keep the price they were placed at.'),
        field('description', 'Short description', el('textarea', { id: 'p-description', name: 'description', maxlength: 240, rows: 3 }, product?.description || '')),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'isAvailable', checked: product ? product.isAvailable : true }), 'Available today'),
      ),
      el(
        'div',
        {},
        field('image', 'Photo', fileInput, 'JPG, PNG or WebP, up to 5 MB. Square or landscape photos look best.'),
        preview,
        removeImage ? el('label', { class: 'check' }, removeImage, 'Remove current photo') : null,
      ),
    ),
    el('div', { class: 'product-form__actions' }, submit, el('button', { type: 'button', class: 'btn btn--outline', text: 'Cancel', onclick: () => renderProductsTab() })),
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    alertBox.hidden = true;
    const errors = {};
    const name = form.elements.name.value.trim();
    const category = form.elements.category.value.trim();
    const price = form.elements.pricePerKg.value.trim();
    if (name.length < 2) errors.name = 'Enter a product name.';
    if (category.length < 2) errors.category = 'Enter a category.';
    if (!/^\d{1,6}$/.test(price) || Number(price) < 1 || Number(price) > 100000) errors.pricePerKg = 'Enter a whole number of rupees between 1 and 100000.';
    const first = showFieldErrors(form, errors, 'p-');
    if (first) {
      first.focus();
      return;
    }
    const fd = new FormData();
    fd.set('name', name);
    fd.set('category', category);
    fd.set('pricePerKg', price);
    fd.set('description', form.elements.description.value.trim());
    fd.set('isAvailable', String(form.elements.isAvailable.checked));
    if (removeImage?.checked) fd.set('removeImage', 'true');
    if (fileInput.files[0]) fd.set('image', fileInput.files[0]);

    await withBusy(submit, async () => {
      try {
        const saved = await call(isEdit ? `/api/products/${product.id}` : '/api/products', { method: isEdit ? 'PUT' : 'POST', body: fd });
        toast(isEdit ? `${saved.name} saved.` : `${saved.name} added.`, 'success');
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        await renderProductsTab();
      } catch (err) {
        if (err.status === 401) return;
        alertBox.textContent = err.message;
        alertBox.hidden = false;
        if (err.details) showFieldErrors(form, err.details, 'p-')?.focus();
        else alertBox.scrollIntoView({ block: 'nearest' });
      }
    });
  });
  return form;
}

function openForm(product) {
  const host = $('#product-form-host');
  host.replaceChildren(productForm(product));
  host.scrollIntoView({ block: 'start' });
  $('#p-name').focus();
}

async function deleteProduct(product) {
  const ok = await confirmDialog({
    title: `Delete ${product.name}?`,
    body: el(
      'div',
      {},
      el('p', {}, 'It will disappear from the shop straight away. Past orders keep their name, quantity and price.'),
      el('p', {}, 'If you only want to stop selling it today, mark it sold out instead.'),
    ),
    confirmLabel: 'Delete product',
    danger: true,
    onConfirm: async () => {
      try {
        await call(`/api/products/${product.id}`, { method: 'DELETE' });
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });
  if (ok) {
    toast(`${product.name} deleted.`, 'success');
    renderProductsTab();
  }
}

async function renderProductsTab() {
  const host = panel();
  host.replaceChildren(el('p', { class: 'empty-state' }, 'Loading products…'));
  try {
    products = await call('/api/products');
  } catch (err) {
    if (err.status !== 401) host.replaceChildren(el('p', { class: 'notice notice--error' }, err.message), el('button', { type: 'button', class: 'btn btn--dark', text: 'Try again', onclick: renderProductsTab }));
    return;
  }
  if (currentTab !== 'products') return;
  host.replaceChildren(
    el(
      'div',
      { class: 'panel-head' },
      el('h2', { class: 'panel-title' }, 'Products'),
      el('button', { type: 'button', class: 'btn btn--primary', text: 'Add product', onclick: () => openForm(null) }),
    ),
    el('div', { id: 'product-form-host' }),
    products.length
      ? el(
          'ul',
          { class: 'admin-products' },
          products.map((p) =>
            el(
              'li',
              { class: 'admin-product' },
              p.imageUrl ? el('img', { src: p.imageUrl, alt: '', width: 96, height: 72, loading: 'lazy' }) : el('div', { class: 'stock-row__noimg', 'aria-hidden': 'true' }),
              el(
                'div',
                { class: 'admin-product__info' },
                el('p', { class: 'stock-row__name' }, p.name),
                el('p', { class: 'stock-row__meta' }, `${p.category}, ${formatINR(p.pricePerKg)}/kg`),
                el('span', { class: `badge ${p.isAvailable ? 'badge--delivered' : 'badge--cancelled'}` }, p.isAvailable ? 'Available' : 'Sold out'),
              ),
              el(
                'div',
                { class: 'admin-product__actions' },
                el('button', { type: 'button', class: 'btn btn--outline btn--sm', text: 'Edit', 'aria-label': `Edit ${p.name}`, onclick: () => openForm(p) }),
                el('button', { type: 'button', class: 'btn btn--danger-outline btn--sm', text: 'Delete', 'aria-label': `Delete ${p.name}`, onclick: () => deleteProduct(p) }),
              ),
            ),
          ),
        )
      : el('p', { class: 'empty-state' }, 'No products yet. Add your first product to open the shop.'),
  );
}

// ---------------- Lifecycle ----------------
function onExpired() {
  if (!active || awaitingLogin) return; // a second 401 while the login screen is already up
  stopAdmin();
  startAdmin('Your session has ended. Please log in again.');
}

function selectTab(id) {
  currentTab = id;
  dashPoller?.stop();
  dashPoller = null;
  if (id === 'overview') {
    panel().replaceChildren(el('p', { class: 'empty-state' }, 'Loading…'));
    dashPoller = createPoller(renderOverview, { interval: 15000, onStatus: (s) => s !== 'unauthorized' && setConnectionBanner(s) });
    dashPoller.start();
  } else if (id === 'orders') renderOrdersTab();
  else renderProductsTab();
}

export async function startAdmin(message = '') {
  active = true;
  call = staffApi(ROLE, onExpired);
  if (!getToken(ROLE)) {
    awaitingLogin = true;
    await renderLogin(ROLE, { message });
    awaitingLogin = false;
    if (!active) return;
  }
  setStaffBar(ROLE, [logoutButton(ROLE, () => { stopAdmin(); startAdmin(); })]);
  tabs = tabBar([{ id: 'overview', label: 'Overview' }, { id: 'orders', label: 'Orders' }, { id: 'products', label: 'Products' }], selectTab);
  $('#staff-root').replaceChildren(tabs.node, el('section', { id: 'staff-panel', class: 'staff-panel', role: 'tabpanel', tabindex: '-1' }));
  tabs.select(currentTab);
}

export function stopAdmin() {
  active = false;
  dashPoller?.stop();
  dashPoller = null;
  clearTimeout(searchTimer);
  setConnectionBanner('online');
}
