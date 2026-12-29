// Admin panel (#admin): sales overview, searchable order history, customers,
// riders, delivery zones and product management.
import { el, $, api, formatINR, formatKg, formatDateTime, createPoller, toast, confirmDialog, withBusy, showFieldErrors, paymentSummary } from './lib.js';
import { loadLeaflet } from './mappin.js';
import { getToken, staffApi, renderLogin, setStaffBar, logoutButton, tabBar, statusBadge, setConnectionBanner, receiptButton, downloadFile, zoneTag, preserveFocus, STATUS_LABEL } from './staff-common.js';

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
const customerQuery = { q: '', consent: '', product: '', minOrders: '', activeDays: '', inactiveDays: '', page: 1 };
const riderQuery = { from: '', to: '' };
const zoneQuery = { from: '', to: '' };
let zoneColors = [];
let productOptions = [];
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

/**
 * The "Taking orders" switch. Orders follow the shop's hours (6 am to 9 pm);
 * flipping the switch overrides them only until the next opening or closing
 * time, so it can never be left on all night by mistake.
 */
function orderingCard(o) {
  const on = o.isOpen;
  const hours = `${o.openLabel} to ${o.closeLabel}`;
  let note;
  if (o.override?.open) note = `Switched on by you. Customers can order now. Normal hours (${hours}) carry on from ${o.override.untilLabel}.`;
  else if (o.override) note = `Switched off by you. Customers cannot order. Normal hours (${hours}) carry on from ${o.override.untilLabel}.`;
  else note = `Following the normal hours, ${hours} India time. ${on ? `Orders close at ${o.closeLabel}.` : `Orders open at ${o.openLabel}.`}`;
  return el(
    'section',
    { class: `ordering-card${on ? ' is-on' : ' is-off'}${o.override ? ' is-override' : ''}`, 'aria-labelledby': 'ordering-title' },
    el(
      'div',
      { class: 'ordering-card__text' },
      el('h2', { class: 'ordering-card__title', id: 'ordering-title' }, on ? 'Taking orders' : 'Not taking orders'),
      el('p', { class: 'ordering-card__note' }, note),
      o.override
        ? el('button', { type: 'button', class: 'link-btn', dataset: { focusKey: 'ordering-normal' }, text: 'Back to normal hours now', onclick: (e) => setOrdering(null, e.currentTarget) })
        : null,
    ),
    el(
      'button',
      {
        type: 'button',
        role: 'switch',
        class: 'switch switch--lg',
        'aria-checked': String(on),
        'aria-label': 'Take orders now',
        dataset: { focusKey: 'ordering-switch' },
        onclick: (e) => setOrdering(!on, e.currentTarget),
      },
      el('span', { class: 'switch__track', 'aria-hidden': 'true' }, el('span', { class: 'switch__thumb' })),
      el('span', { class: 'switch__label' }, on ? 'On' : 'Off'),
    ),
  );
}

async function setOrdering(open, button) {
  button.disabled = true;
  try {
    const s = await call('/api/admin/ordering', { method: 'POST', body: { open } });
    toast(s.isOpen ? 'The shop is taking orders now.' : 'The shop is not taking orders now.', 'success');
    await renderOverview();
    $('[data-focus-key="ordering-switch"]')?.focus();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
    if (button.isConnected) button.disabled = false;
  }
}

async function renderOverview() {
  const data = await call('/api/admin/dashboard');
  if (currentTab !== 'overview') return;
  // Refreshed every 15 seconds: keep keyboard focus on the same control.
  preserveFocus(panel(), () => panel().replaceChildren(
    data.ordering ? orderingCard(data.ordering) : '',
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
  ));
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

/** Payment method, gateway reference and, for a failed refund, a retry button. */
function paymentCell(o) {
  const retry =
    o.paymentStatus === 'refund_failed'
      ? el('button', {
          type: 'button',
          class: 'btn btn--outline btn--sm',
          text: 'Retry refund',
          onclick: (event) =>
            withBusy(event.currentTarget, async () => {
              try {
                const updated = await call(`/api/admin/orders/${o.id}/refund`, { method: 'POST' });
                toast(updated.paymentStatus === 'refund_failed' ? `Refund failed again: ${updated.payment?.refundError || 'see logs'}` : 'Refund started.', updated.paymentStatus === 'refund_failed' ? 'error' : 'success', 6000);
                loadOrders();
              } catch (err) {
                if (err.status !== 401) toast(err.message, 'error', 6000);
              }
            }),
        })
      : null;
  return [
    paymentSummary(o),
    o.payment?.paymentId ? el('p', { class: 'cell-note' }, o.payment.paymentId) : null,
    o.payment?.refundError && o.paymentStatus === 'refund_failed' ? el('p', { class: 'cell-note' }, o.payment.refundError) : null,
    retry,
  ];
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
      el('td', { class: 'cust' }, o.customerName),
      el('td', { class: 'nowrap' }, o.phone ? el('a', { href: `tel:+91${o.phone}` }, o.phone) : el('span', { class: 'cell-note' }, 'Erased')),
      el('td', { class: 'addr' }, o.address, o.landmark ? ` (near ${o.landmark})` : ''),
      el('td', {}, el('ul', { class: 'cell-list' }, o.items.map((i) => el('li', {}, `${i.name}: ${formatKg(i.quantityKg)}`)))),
      el('td', { class: 'num nowrap' }, formatINR(o.total)),
      el('td', {}, paymentCell(o)),
      el(
        'td',
        {},
        statusBadge(o.status),
        o.statusReason ? el('p', { class: 'cell-note' }, o.statusReason) : null,
        o.rider ? el('p', { class: 'cell-note' }, `${o.status === 'delivered' ? 'Delivered by' : 'Rider:'} ${o.rider.name}`) : null,
      ),
      el('td', {}, receiptButton(ROLE, o, { onExpired })),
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
          el('tr', {}, ['Order', 'Date', 'Customer', 'Phone', 'Address', 'Items', 'Total', 'Payment', 'Status', 'Receipt'].map((h) => el('th', { scope: 'col' }, h))),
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

  // Prices are set by hand for each pack up to 1 kg; above 1 kg the 1 kg price is the rate per kg.
  const PRICE_INPUTS = [
    ['price250g', '250 g', 250],
    ['price500g', '500 g', 500],
    ['price750g', '750 g', 750],
    ['pricePerKg', '1 kg', 1000],
  ];
  const priceInput = (name, grams) =>
    el('input', {
      id: `p-${name}`, name, type: 'number', inputmode: 'numeric', min: 1, max: 100000, step: 1, required: true,
      value: product ? String(product.prices?.[grams] ?? (product.pricePerKg * grams) / 1000) : '',
      'aria-describedby': `p-prices-hint p-${name}-error`,
    });
  const fillButton = el('button', {
    type: 'button',
    class: 'link-btn',
    text: 'Fill smaller packs from the 1 kg price',
    onclick: () => {
      const perKg = Number(form.elements.pricePerKg.value);
      if (!Number.isInteger(perKg) || perKg < 1) {
        showFieldErrors(form, { pricePerKg: 'Enter the 1 kg price first.' }, 'p-')?.focus();
        return;
      }
      for (const [name, , grams] of PRICE_INPUTS.slice(0, 3)) form.elements[name].value = String(Math.max(1, Math.round((perKg * grams) / 1000)));
    },
  });
  const priceGrid = el(
    'fieldset',
    { class: 'field price-grid' },
    el('legend', {}, 'Prices (₹)'),
    el(
      'div',
      { class: 'price-grid__row' },
      PRICE_INPUTS.map(([name, label, grams]) =>
        el('div', { class: 'price-grid__cell' }, el('label', { for: `p-${name}` }, label), priceInput(name, grams), el('p', { class: 'field__error', id: `p-${name}-error` })),
      ),
    ),
    el('p', { class: 'field__hint', id: 'p-prices-hint' }, 'Whole rupees. Above 1 kg the price rises at the 1 kg rate (1.5 kg = 1.5 × the 1 kg price). Existing orders keep the price they were placed at.'),
    fillButton,
  );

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
        priceGrid,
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
    const prices = Object.fromEntries(PRICE_INPUTS.map(([field]) => [field, form.elements[field].value.trim()]));
    if (name.length < 2) errors.name = 'Enter a product name.';
    if (category.length < 2) errors.category = 'Enter a category.';
    let previous = 0;
    for (const [field] of PRICE_INPUTS) {
      const price = prices[field];
      if (!/^\d{1,6}$/.test(price) || Number(price) < 1 || Number(price) > 100000) errors[field] = 'Whole rupees, 1 to 100000.';
      else if (Number(price) < previous) errors[field] = 'Cannot be less than the smaller pack.';
      else previous = Number(price);
    }
    const first = showFieldErrors(form, errors, 'p-');
    if (first) {
      first.focus();
      return;
    }
    const fd = new FormData();
    fd.set('name', name);
    fd.set('category', category);
    for (const [field] of PRICE_INPUTS) fd.set(field, prices[field]);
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
                el('p', { class: 'stock-row__meta' }, `${p.category}. 250 g ${formatINR(p.prices?.[250] ?? p.pricePerKg / 4)}, 500 g ${formatINR(p.prices?.[500] ?? p.pricePerKg / 2)}, 1 kg ${formatINR(p.pricePerKg)}`),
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

// ---------------- Customers ----------------
const CUSTOMER_FILTER_KEYS = ['q', 'consent', 'product', 'minOrders', 'activeDays', 'inactiveDays'];

function customerParams(extra = {}) {
  const params = new URLSearchParams(extra);
  for (const k of CUSTOMER_FILTER_KEYS) if (customerQuery[k]) params.set(k, customerQuery[k]);
  return params;
}

function customerFilters() {
  const field = (id, label, control) => el('div', { class: 'field' }, el('label', { for: id }, label), control);
  const search = el('input', { id: 'cf-q', type: 'search', value: customerQuery.q, placeholder: 'Name or phone', maxlength: 80 });
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      customerQuery.q = search.value.trim();
      customerQuery.page = 1;
      loadCustomers();
    }, 300);
  });
  const consent = el(
    'select',
    { id: 'cf-consent' },
    el('option', { value: '' }, 'Everyone'),
    el('option', { value: 'yes' }, 'Opted in to offers'),
    el('option', { value: 'no' }, 'Not opted in'),
  );
  const product = el(
    'select',
    { id: 'cf-product' },
    el('option', { value: '' }, 'Any product'),
    productOptions.map((name) => el('option', { value: name }, name)),
  );
  const minOrders = el(
    'select',
    { id: 'cf-min' },
    [['', 'Any'], ['2', '2 or more'], ['3', '3 or more'], ['5', '5 or more'], ['10', '10 or more']].map(([v, l]) => el('option', { value: v }, l)),
  );
  const recency = el(
    'select',
    { id: 'cf-recency' },
    [
      ['', 'Any time'],
      ['active:7', 'Ordered in last 7 days'],
      ['active:30', 'Ordered in last 30 days'],
      ['inactive:30', 'No order for 30+ days'],
      ['inactive:60', 'No order for 60+ days'],
    ].map(([v, l]) => el('option', { value: v }, l)),
  );
  consent.value = customerQuery.consent;
  product.value = customerQuery.product;
  minOrders.value = customerQuery.minOrders;
  recency.value = customerQuery.activeDays ? `active:${customerQuery.activeDays}` : customerQuery.inactiveDays ? `inactive:${customerQuery.inactiveDays}` : '';
  const onChange = () => {
    const [kind, days] = recency.value.split(':');
    Object.assign(customerQuery, {
      consent: consent.value,
      product: product.value,
      minOrders: minOrders.value,
      activeDays: kind === 'active' ? days : '',
      inactiveDays: kind === 'inactive' ? days : '',
      page: 1,
    });
    loadCustomers();
  };
  [consent, product, minOrders, recency].forEach((n) => n.addEventListener('change', onChange));
  return el(
    'div',
    { class: 'filters' },
    el('div', { class: 'field filters__search' }, el('label', { for: 'cf-q' }, 'Search'), search),
    field('cf-consent', 'Offers', consent),
    field('cf-product', 'Bought', product),
    field('cf-min', 'Orders', minOrders),
    field('cf-recency', 'Last order', recency),
  );
}

function exportButtons() {
  const button = (label, format, hint) =>
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      text: label,
      title: hint,
      onclick: (event) =>
        withBusy(event.currentTarget, () =>
          downloadFile(ROLE, `/api/admin/customers/export?${customerParams({ format })}`, { fallbackName: `customers-${format}.csv`, onExpired }),
        ),
    });
  return el(
    'div',
    { class: 'export-bar' },
    el('p', { class: 'export-bar__note' }, 'Exports use the filters above and include only customers who opted in to offers.'),
    el(
      'div',
      { class: 'export-bar__buttons' },
      button('Export for Meta ads', 'meta', 'Facebook / Instagram Custom Audience file'),
      button('Export for Google Ads', 'google', 'Google Ads Customer Match file'),
      button('Export full list (Excel)', 'full', 'Names, phones, orders, spend and products bought'),
    ),
  );
}

async function withdrawConsent(customer) {
  const ok = await confirmDialog({
    title: `Stop offers for ${customer.name}?`,
    body: 'Use this when the customer asks you to stop sending offers. Only the customer can opt in again, from their order page or at checkout.',
    confirmLabel: 'Stop offers',
    danger: true,
    onConfirm: async () => {
      try {
        await call(`/api/admin/customers/${customer.id}/withdraw-consent`, { method: 'POST' });
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });
  if (ok) {
    toast(`${customer.name} will not get offers.`, 'success');
    loadCustomers();
  }
}

/** Right to erasure (DPDP Act): the customer asked for their details to be deleted. */
async function eraseCustomer(customer) {
  const ok = await confirmDialog({
    title: `Erase ${customer.name}'s details?`,
    body: el(
      'div',
      { class: 'erase-summary' },
      el('p', {}, 'Use this only when the customer asks for their personal data to be deleted. It cannot be undone.'),
      el(
        'ul',
        {},
        el('li', {}, 'Removed: name, phone number, addresses, landmarks, PIN codes, notes and map pins, from the customer record and all their orders. Offers are stopped.'),
        el('li', {}, 'Kept: what each order contained and what was paid or refunded. Tax law requires these sales records.'),
      ),
      el('p', {}, 'Backups still hold the old details until they are replaced, within about 30 days.'),
    ),
    confirmLabel: 'Erase details',
    danger: true,
    onConfirm: async () => {
      try {
        await call(`/api/admin/customers/${customer.id}/erase`, { method: 'POST' });
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });
  if (ok) {
    toast('Customer details erased.', 'success');
    loadCustomers();
  }
}

function renderCustomerTable(host, data) {
  const summary = el(
    'p',
    { class: 'panel-lede' },
    `${data.total} customer${data.total === 1 ? '' : 's'} match. ${data.consentingCustomers} customer${data.consentingCustomers === 1 ? ' has' : 's have'} opted in to offers in total.`,
  );
  if (!data.customers.length) {
    host.replaceChildren(summary, el('p', { class: 'empty-state' }, 'No customers match these filters.'));
    return;
  }
  const rows = data.customers.map((c) =>
    el(
      'tr',
      {},
      el('th', { scope: 'row' }, c.name, c.phoneVerified ? el('span', { class: 'cell-note' }, ' (verified)') : null),
      el('td', { class: 'nowrap' }, el('a', { href: `tel:+91${c.phone}` }, c.phone)),
      el('td', { class: 'num' }, String(c.orders)),
      el('td', { class: 'num nowrap' }, formatINR(c.spent)),
      el('td', { class: 'nowrap' }, formatDateTime(c.lastOrderAt)),
      el(
        'td',
        {},
        c.products.length
          ? el('ul', { class: 'cell-list' }, c.products.map((p) => el('li', {}, `${p.name}: ${formatKg(p.quantityKg)}`)))
          : el('span', { class: 'cell-note' }, 'None delivered or open'),
      ),
      el(
        'td',
        {},
        c.marketingConsent
          ? [
              el('span', { class: 'badge badge--delivered' }, 'Opted in'),
              el('button', { type: 'button', class: 'link-btn', text: 'Stop offers', onclick: () => withdrawConsent(c) }),
            ]
          : el('span', { class: 'badge' }, 'No'),
      ),
      el('td', {}, el('button', { type: 'button', class: 'link-btn', text: 'Erase details', 'aria-label': `Erase ${c.name}'s details`, onclick: () => eraseCustomer(c) })),
    ),
  );
  const pager = el(
    'nav',
    { class: 'pager', 'aria-label': 'Customer pages' },
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      disabled: data.page <= 1,
      text: 'Previous',
      onclick: () => {
        customerQuery.page -= 1;
        loadCustomers();
      },
    }),
    el('p', {}, `Page ${data.page} of ${data.pages}`),
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      disabled: data.page >= data.pages,
      text: 'Next',
      onclick: () => {
        customerQuery.page += 1;
        loadCustomers();
      },
    }),
  );
  host.replaceChildren(
    summary,
    el(
      'div',
      { class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': 'Customers table, scrolls sideways' },
      el(
        'table',
        { class: 'data-table' },
        el('thead', {}, el('tr', {}, ['Customer', 'Phone', 'Orders', 'Spent', 'Last order', 'Bought', 'Offers', 'Data'].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, rows),
      ),
    ),
    pager,
  );
}

async function loadCustomers() {
  const results = $('#customer-results');
  if (!results) return;
  results.setAttribute('aria-busy', 'true');
  try {
    const data = await call(`/api/admin/customers?${customerParams({ page: String(customerQuery.page), pageSize: '25' })}`);
    if (currentTab !== 'customers') return;
    const firstLoad = !productOptions.length && data.productOptions.length;
    productOptions = data.productOptions;
    if (firstLoad) $('#customer-filters')?.replaceChildren(customerFilters());
    renderCustomerTable(results, data);
  } catch (err) {
    if (err.status !== 401) results.replaceChildren(el('p', { class: 'notice notice--error' }, err.message));
  } finally {
    results.removeAttribute('aria-busy');
  }
}

function renderCustomersTab() {
  panel().replaceChildren(
    el('h2', { class: 'panel-title' }, 'Customers'),
    el(
      'p',
      { class: 'panel-lede' },
      'Everyone who has ordered, with what they bought. Spend counts delivered orders; rejected and cancelled orders are left out.',
    ),
    el('div', { id: 'customer-filters' }, customerFilters()),
    exportButtons(),
    el('div', { id: 'customer-results', 'aria-live': 'polite' }),
  );
  loadCustomers();
}

// ---------------- Riders ----------------
function textField(id, name, label, attrs = {}, hint = '') {
  return el(
    'div',
    { class: 'field' },
    el('label', { for: id }, label),
    el('input', { id, name, 'aria-describedby': `${id}-error${hint ? ` ${id}-hint` : ''}`, ...attrs }),
    hint ? el('p', { class: 'field__hint', id: `${id}-hint` }, hint) : null,
    el('p', { class: 'field__error', id: `${id}-error` }),
  );
}

function riderForm() {
  const alertBox = el('p', { class: 'form-alert', role: 'alert', hidden: true });
  const submit = el('button', { type: 'submit', class: 'btn btn--primary' }, 'Add rider');
  const form = el(
    'form',
    { class: 'rider-form', novalidate: true, 'aria-labelledby': 'rider-form-title' },
    el('h3', { class: 'panel-subtitle', id: 'rider-form-title' }, 'Add a rider'),
    alertBox,
    el(
      'div',
      { class: 'rider-form__grid' },
      textField('r-name', 'name', 'Name', { maxlength: 60, autocomplete: 'off', required: true }),
      textField('r-phone', 'phone', 'Phone number', { type: 'tel', inputmode: 'numeric', maxlength: 17, autocomplete: 'off', required: true }),
      textField('r-password', 'password', 'Password', { maxlength: 200, autocomplete: 'off', spellcheck: 'false', required: true }, 'At least 8 characters. Give it to the rider.'),
      submit,
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    alertBox.hidden = true;
    const body = Object.fromEntries(new FormData(form));
    await withBusy(submit, async () => {
      try {
        const rider = await call('/api/admin/riders', { method: 'POST', body });
        toast(`${rider.name} can now log in at /#rider with their phone number.`, 'success', 6000);
        form.reset();
        showFieldErrors(form, {}, 'r-');
        loadRiders();
      } catch (err) {
        if (err.status === 401) return;
        const first = showFieldErrors(form, err.details || {}, 'r-');
        alertBox.textContent = err.message;
        alertBox.hidden = false;
        first?.focus();
      }
    });
  });
  return form;
}

function riderRangeFilters() {
  const today = istToday();
  if (!riderQuery.from) riderQuery.from = today;
  if (!riderQuery.to) riderQuery.to = today;
  const from = el('input', { id: 'rf-from', type: 'date', value: riderQuery.from, max: today });
  const to = el('input', { id: 'rf-to', type: 'date', value: riderQuery.to, max: today });
  const apply = () => {
    riderQuery.from = from.value || today;
    riderQuery.to = to.value || today;
    loadRiders();
  };
  from.addEventListener('change', apply);
  to.addEventListener('change', apply);
  const quick = (label, days) =>
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      text: label,
      onclick: () => {
        from.value = istToday(-days);
        to.value = today;
        apply();
      },
    });
  return el(
    'div',
    { class: 'filters' },
    el('div', { class: 'field' }, el('label', { for: 'rf-from' }, 'From'), from),
    el('div', { class: 'field' }, el('label', { for: 'rf-to' }, 'To'), to),
    el('div', { class: 'filters__quick' }, quick('Today', 0), quick('Last 7 days', 6), quick('Last 30 days', 29)),
  );
}

async function updateRider(rider, body, done) {
  try {
    await call(`/api/admin/riders/${rider.id}`, { method: 'PATCH', body });
    toast(done, 'success', 5000);
    loadRiders();
    return null;
  } catch (err) {
    return err.status === 401 ? null : err.message;
  }
}

function switchRider(rider) {
  if (!rider.isActive) {
    updateRider(rider, { isActive: true }, `${rider.name} can log in again.`).then((problem) => problem && toast(problem, 'error', 5000));
    return;
  }
  const carrying = rider.carrying ? ` ${rider.name} still has ${rider.carrying} order${rider.carrying === 1 ? '' : 's'} out for delivery; finish or cancel ${rider.carrying === 1 ? 'it' : 'them'} from the butcher board.` : '';
  confirmDialog({
    title: `Switch off ${rider.name}?`,
    body: `They are logged out straight away and cannot log in until you switch them back on.${carrying}`,
    confirmLabel: 'Switch off',
    danger: true,
    onConfirm: () => updateRider(rider, { isActive: false }, `${rider.name} is switched off.`),
  });
}

function resetPassword(rider) {
  const input = el('input', { id: 'reset-password', maxlength: 200, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'reset-help' });
  confirmDialog({
    title: `New password for ${rider.name}`,
    body: el(
      'div',
      { class: 'field' },
      el('label', { for: 'reset-password' }, 'New password'),
      input,
      el('p', { class: 'field__hint', id: 'reset-help' }, 'At least 8 characters. They are logged out and must use the new password.'),
    ),
    confirmLabel: 'Save password',
    onConfirm: () => {
      if (input.value.length < 8) return 'The password must be at least 8 characters.';
      return updateRider(rider, { password: input.value }, `${rider.name}'s password has been changed.`);
    },
  });
}

/** Ticks the zones a rider covers. None ticked: the rider takes orders from every zone. */
async function chooseRiderZones(rider) {
  let all;
  try {
    all = (await call('/api/admin/zones')).zones;
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error', 5000);
    return;
  }
  const mine = new Set(rider.zones.map((z) => z.id));
  const shown = all.filter((z) => z.isActive || mine.has(z.id));
  if (!shown.length) {
    toast('Draw your delivery zones in the Zones tab first.', 'info', 5000);
    return;
  }
  const boxes = shown.map((z) =>
    el(
      'label',
      { class: 'zone-pick__option' },
      el('input', { type: 'checkbox', value: String(z.id), checked: mine.has(z.id) }),
      zoneTag(z),
      z.isActive ? null : el('span', { class: 'cell-note' }, 'switched off'),
    ),
  );
  confirmDialog({
    title: `Zones for ${rider.name}`,
    body: el(
      'fieldset',
      { class: 'zone-pick', 'aria-describedby': 'zone-pick-help' },
      el('legend', { class: 'visually-hidden' }, `Zones ${rider.name} covers`),
      el('div', { class: 'zone-pick__list' }, boxes),
      el(
        'p',
        { class: 'field__hint', id: 'zone-pick-help' },
        'They get orders from these zones only. When a zone has no rider on duty, its orders go to riders of the zones next to it. Tick none to let them take orders from every zone.',
      ),
    ),
    confirmLabel: 'Save zones',
    onConfirm: () => {
      const zoneIds = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.value));
      const names = shown.filter((z) => zoneIds.includes(z.id)).map((z) => z.name);
      return updateRider(rider, { zoneIds }, names.length ? `${rider.name} now covers ${names.join(', ')}.` : `${rider.name} now takes orders from every zone.`);
    },
  });
}

function riderZonesCell(r) {
  return el(
    'td',
    {},
    el(
      'div',
      { class: 'rider-zones' },
      r.zones.length ? r.zones.map((z) => zoneTag(z)) : el('span', { class: 'cell-note' }, 'All zones'),
      el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Change', 'aria-label': `Change zones for ${r.name}`, onclick: () => chooseRiderZones(r) }),
    ),
  );
}

function renderRiderTable(host, list) {
  if (!list.length) {
    host.replaceChildren(el('p', { class: 'empty-state' }, 'No riders yet. Add one above; they log in at /#rider with their phone number.'));
    return;
  }
  const rows = list.map((r) =>
    el(
      'tr',
      {},
      el('th', { scope: 'row' }, r.name, el('p', { class: 'cell-note' }, el('a', { href: `tel:+91${r.phone}` }, r.phone))),
      el('td', {}, r.isActive ? (r.onDuty ? 'On duty' : 'Off duty') : 'Switched off'),
      riderZonesCell(r),
      el('td', { class: 'num' }, String(r.delivered)),
      el('td', { class: 'num' }, String(r.failedAttempts)),
      el('td', { class: 'num nowrap' }, r.avgDeliveryMinutes === null ? 'None' : `${r.avgDeliveryMinutes} min`),
      el('td', { class: 'num' }, String(r.trips)),
      el('td', { class: 'num' }, r.ordersPerTrip === null ? 'None' : String(r.ordersPerTrip)),
      el('td', { class: 'num' }, String(r.carrying)),
      el(
        'td',
        {},
        el(
          'div',
          { class: 'cell-actions' },
          el('button', { type: 'button', class: r.isActive ? 'btn btn--ghost btn--sm' : 'btn btn--outline btn--sm', text: r.isActive ? 'Switch off' : 'Switch on', onclick: () => switchRider(r) }),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'New password', onclick: () => resetPassword(r) }),
        ),
      ),
    ),
  );
  host.replaceChildren(
    el(
      'div',
      { class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': 'Riders table, scrolls sideways' },
      el(
        'table',
        { class: 'data-table data-table--riders' },
        el('thead', {}, el('tr', {}, ['Rider', 'Now', 'Zones', 'Delivered', 'Couldn\'t deliver', 'Avg. time', 'Trips', 'Orders per trip', 'Out now', ''].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, rows),
      ),
    ),
  );
}

async function loadRiders() {
  const host = $('#rider-results');
  if (!host) return;
  try {
    const params = new URLSearchParams({ from: riderQuery.from, to: riderQuery.to });
    const list = await call(`/api/admin/riders?${params}`);
    if (currentTab !== 'riders') return;
    renderRiderTable(host, list);
  } catch (err) {
    if (err.status !== 401) host.replaceChildren(el('p', { class: 'notice notice--error' }, err.message));
  }
}

function renderRidersTab() {
  panel().replaceChildren(
    el('h2', { class: 'panel-title' }, 'Riders'),
    el('p', { class: 'panel-lede' }, 'Each rider has their own login at /#rider. Give a rider zones to send them only those orders; a zone with nobody on duty is covered by the riders next to it. Numbers below count deliveries finished, failed attempts reported, the average time from pickup to the door and the trips taken, for the dates you choose.'),
    riderForm(),
    riderRangeFilters(),
    el('div', { id: 'rider-results', 'aria-live': 'polite' }),
  );
  loadRiders();
}

// ---------------- Zones ----------------
// Zones are drawn on the map: tap the corners in order around the area. The
// customer's door pin decides the zone at checkout, so customers never choose.
let lastZones = [];
let shopCenter = null;
let editor = null; // { map, L, layers, points, editing } while the Zones tab is open
let zoneRender = 0; // each opening of the Zones tab; a slower, older one must not build the map

/** Colour picker: one radio per palette colour, shown as a swatch. */
function colorField(prefix, selected, onPick) {
  return el(
    'fieldset',
    { class: 'swatches', 'aria-describedby': `${prefix}color-error` },
    el('legend', {}, 'Colour'),
    zoneColors.map((color, i) => {
      const input = el('input', { type: 'radio', name: 'color', value: color, id: `${prefix}color-${i}`, checked: color === selected, onchange: () => onPick?.(color) });
      const swatch = el('label', { class: 'swatch', for: `${prefix}color-${i}` }, input, el('span', { class: 'visually-hidden' }, `Colour ${i + 1}`));
      swatch.style.setProperty('--zone', color);
      return swatch;
    }),
    el('p', { class: 'field__error', id: `${prefix}color-error` }),
  );
}

/** Other zones, faded, so a new zone can be drawn right up to its neighbours. */
function drawOtherZones() {
  const { L, map, layers } = editor;
  layers.others.clearLayers();
  for (const z of lastZones) {
    if (z.id === editor.editing?.id || z.boundary.length < 3) continue;
    L.polygon(z.boundary, { color: z.color, weight: 2, fillOpacity: z.isActive ? 0.18 : 0.05, dashArray: z.isActive ? null : '6 6', interactive: false })
      .bindTooltip(z.isActive ? z.name : `${z.name} (off)`, { permanent: true, direction: 'center', className: 'zone-label' })
      .addTo(layers.others);
  }
  map.invalidateSize();
}

/** The zone being drawn: its outline and a draggable handle on every corner. */
function drawShape() {
  const { L, layers, points } = editor;
  const color = $('#zone-editor input[name="color"]:checked')?.value || zoneColors[0];
  layers.shape.clearLayers();
  if (points.length >= 3) L.polygon(points, { color, weight: 3, fillOpacity: 0.25 }).addTo(layers.shape);
  else if (points.length === 2) L.polyline(points, { color, weight: 3 }).addTo(layers.shape);
  points.forEach((p, i) => {
    const handle = L.marker(p, {
      draggable: true,
      keyboard: false,
      icon: L.divIcon({ className: `zone-corner${i === 0 ? ' zone-corner--first' : ''}`, iconSize: [20, 20] }),
    });
    handle.on('drag', (e) => {
      const { lat, lng } = e.target.getLatLng();
      points[i] = [lat, lng];
      layers.shape.eachLayer((layer) => layer.setLatLngs && !(layer instanceof L.Marker) && layer.setLatLngs(points));
    });
    handle.on('dragend', drawShape);
    handle.addTo(layers.shape);
  });
  const count = $('#zone-corner-count');
  if (count) {
    count.textContent = points.length
      ? `${points.length} ${points.length === 1 ? 'corner' : 'corners'}${points.length < 3 ? `: tap ${3 - points.length} more to make an area` : ''}`
      : 'Tap the map to place the first corner.';
  }
  $('#zone-undo').disabled = !points.length;
  $('#zone-clear').disabled = !points.length;
}

function fitZones() {
  const { L, map } = editor;
  const all = lastZones.filter((z) => z.boundary.length >= 3).flatMap((z) => z.boundary);
  if (all.length) map.fitBounds(L.latLngBounds(all), { padding: [30, 30] });
  else if (shopCenter) map.setView([shopCenter.lat, shopCenter.lng], 13);
  else map.setView([22.5, 79], 5);
}

/** Loads a zone into the editor (or a blank one to add). */
function startEditing(zone = null) {
  editor.editing = zone;
  editor.points = zone ? zone.boundary.map((p) => [...p]) : [];
  const form = $('#zone-editor');
  form.reset();
  showFieldErrors(form, {}, 'z-');
  $('#zone-editor .form-alert').hidden = true;
  $('#zone-editor-title').textContent = zone ? `Edit ${zone.name}` : 'Add a zone';
  $('#z-name').value = zone ? zone.name : '';
  const used = new Set(lastZones.map((z) => z.color));
  const color = zone ? zone.color : zoneColors.find((c) => !used.has(c)) || zoneColors[0];
  for (const input of form.querySelectorAll('input[name="color"]')) input.checked = input.value === color;
  $('#zone-save').textContent = zone ? 'Save zone' : 'Add zone';
  $('#zone-cancel').hidden = !zone;
  drawOtherZones();
  drawShape();
  if (zone) editor.map.fitBounds(editor.L.latLngBounds(zone.boundary), { padding: [40, 40] });
}

function zoneEditor() {
  const alertBox = el('p', { class: 'form-alert', role: 'alert', hidden: true });
  const save = el('button', { type: 'submit', class: 'btn btn--primary', id: 'zone-save' }, 'Add zone');
  const form = el(
    'form',
    { class: 'zone-editor', id: 'zone-editor', novalidate: true, 'aria-labelledby': 'zone-editor-title' },
    el('div', { class: 'zone-editor__map-wrap' }, el('div', { class: 'zone-editor__map', id: 'zone-map', role: 'application', 'aria-label': 'Zone map. Tap to place corners; drag a corner to move it.' })),
    el(
      'div',
      { class: 'zone-editor__side' },
      el('h3', { class: 'panel-subtitle', id: 'zone-editor-title' }, 'Add a zone'),
      el('p', { class: 'field__hint' }, 'Tap the map at each corner of the area, going round it in order. Drag a corner to move it. Zones may share an edge; where two overlap, the smaller zone gets the order.'),
      alertBox,
      textField('z-name', 'name', 'Zone name', { maxlength: 40, autocomplete: 'off', required: true, placeholder: 'e.g. Civil Lines' }),
      colorField('z-', zoneColors[0], () => drawShape()),
      el(
        'div',
        { class: 'zone-editor__drawing' },
        el('p', { id: 'zone-corner-count', class: 'zone-editor__count', 'aria-live': 'polite' }),
        el('div', { class: 'cell-actions' },
          el('button', { type: 'button', class: 'btn btn--outline btn--sm', id: 'zone-undo', text: 'Undo last corner', onclick: () => { editor.points.pop(); drawShape(); } }),
          el('button', { type: 'button', class: 'btn btn--ghost btn--sm', id: 'zone-clear', text: 'Start again', onclick: () => { editor.points = []; drawShape(); } }),
        ),
        el('p', { class: 'field__error', id: 'z-boundary-error' }),
      ),
      el('div', { class: 'cell-actions' }, save, el('button', { type: 'button', class: 'btn btn--ghost', id: 'zone-cancel', hidden: true, text: 'Cancel', onclick: () => { startEditing(null); fitZones(); } })),
    ),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    alertBox.hidden = true;
    const body = {
      name: $('#z-name').value,
      color: form.querySelector('input[name="color"]:checked')?.value,
      boundary: editor.points,
    };
    const editing = editor.editing;
    await withBusy(save, async () => {
      try {
        const zone = editing
          ? await call(`/api/admin/zones/${editing.id}`, { method: 'PATCH', body })
          : await call('/api/admin/zones', { method: 'POST', body });
        toast(editing ? `${zone.name} saved.` : `${zone.name} added. Orders pinned inside it now go to this zone.`, 'success', 6000);
        await loadZones();
        startEditing(null);
        fitZones();
      } catch (err) {
        if (err.status === 401) return;
        const first = showFieldErrors(form, err.details || {}, 'z-');
        const problems = Object.values(err.details || {});
        alertBox.textContent = problems.length === 1 ? problems[0] : err.message;
        alertBox.hidden = false;
        (first || $('#z-name')).focus();
      }
    });
  });
  return form;
}

async function mountZoneMap(run) {
  const L = await loadLeaflet();
  if (run !== zoneRender || currentTab !== 'zones' || !$('#zone-map')) return;
  const map = L.map('zone-map', { maxZoom: 19, minZoom: 4 });
  map.attributionControl.setPrefix(false);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
  }).addTo(map);
  editor = { L, map, layers: { others: L.layerGroup().addTo(map), shape: L.layerGroup().addTo(map) }, points: [], editing: null };
  map.on('click', (e) => {
    editor.points.push([e.latlng.lat, e.latlng.lng]);
    $('#z-boundary-error').textContent = '';
    drawShape();
  });
  if (shopCenter) L.circleMarker([shopCenter.lat, shopCenter.lng], { radius: 6, className: 'zone-shop', interactive: false }).bindTooltip('Shop', { direction: 'top' }).addTo(map);
  fitZones(); // the map needs a view before any zone outline is drawn on it
  startEditing(null);
}

/** Orders a rider may carry at once. */
function tripSetting(current) {
  const buttons = [1, 2, 3, 4, 5].map((n) =>
    el('button', {
      type: 'button',
      class: 'segmented__btn',
      'aria-pressed': String(n === current),
      text: String(n),
      'aria-label': `${n} ${n === 1 ? 'order' : 'orders'} per trip`,
      onclick: async (event) => {
        if (n === current) return;
        await withBusy(event.currentTarget, async () => {
          try {
            const saved = await call('/api/admin/settings', { method: 'PATCH', body: { tripMaxOrders: n } });
            toast(saved.tripMaxOrders === 1 ? 'Riders now take one order at a time.' : `Riders can now take up to ${saved.tripMaxOrders} orders in one trip.`, 'success', 5000);
            $('#zone-settings').replaceChildren(tripSetting(saved.tripMaxOrders));
          } catch (err) {
            if (err.status !== 401) toast(err.message, 'error', 5000);
          }
        });
      },
    }),
  );
  return el(
    'div',
    { class: 'trip-setting' },
    el('div', {}, el('h3', { class: 'panel-subtitle', id: 'trip-setting-title' }, 'Orders per trip'), el('p', { class: 'field__hint' }, 'The most orders one rider carries at a time. Fresh meat: 2 or 3 keeps every stop quick.')),
    el('div', { class: 'segmented', role: 'group', 'aria-labelledby': 'trip-setting-title' }, buttons),
  );
}

function switchZone(zone) {
  const update = async (isActive) => {
    try {
      await call(`/api/admin/zones/${zone.id}`, { method: 'PATCH', body: { isActive } });
      toast(isActive ? `${zone.name} is back on: orders pinned there are accepted again.` : `${zone.name} is off: orders pinned there are no longer accepted.`, 'success', 6000);
      await loadZones();
      if (editor) drawOtherZones();
      return null;
    } catch (err) {
      return err.status === 401 ? null : err.message;
    }
  };
  if (!zone.isActive) {
    update(true).then((problem) => problem && toast(problem, 'error', 5000));
    return;
  }
  confirmDialog({
    title: `Stop delivering to ${zone.name}?`,
    body: `Customers whose door is inside ${zone.name} can no longer order (unless another zone covers it). Orders already placed are not affected, and you can switch the zone back on at any time.`,
    confirmLabel: 'Switch off',
    danger: true,
    onConfirm: () => update(false),
  });
}

function renderZoneTable(host, zones) {
  if (!zones.length) {
    host.replaceChildren(
      el('p', { class: 'empty-state' }, 'No zones yet, so customers can order from anywhere and riders see one list. Once you add a zone, customers must pin their door inside a zone to order.'),
    );
    return;
  }
  const rows = zones.map((z) =>
    el(
      'tr',
      { class: z.isActive ? '' : 'is-off' },
      el('th', { scope: 'row' }, zoneTag(z), z.isActive ? null : el('p', { class: 'cell-note' }, 'Switched off')),
      el('td', { class: 'num' }, String(z.orders)),
      el('td', { class: 'num' }, String(z.delivered)),
      el('td', { class: 'num nowrap' }, formatINR(z.revenue)),
      el('td', { class: 'num nowrap' }, z.avgDeliveryMinutes === null ? 'None' : `${z.avgDeliveryMinutes} min`),
      el(
        'td',
        {},
        el(
          'div',
          { class: 'cell-actions' },
          el('button', {
            type: 'button',
            class: 'btn btn--ghost btn--sm',
            text: 'Edit',
            'aria-label': `Edit ${z.name} on the map`,
            onclick: () => {
              if (!editor) return;
              startEditing(z);
              $('#zone-editor').scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
              $('#z-name').focus({ preventScroll: true });
            },
          }),
          el('button', { type: 'button', class: z.isActive ? 'btn btn--ghost btn--sm' : 'btn btn--outline btn--sm', text: z.isActive ? 'Switch off' : 'Switch on', 'aria-label': `${z.isActive ? 'Switch off' : 'Switch on'} ${z.name}`, onclick: () => switchZone(z) }),
        ),
      ),
    ),
  );
  host.replaceChildren(
    el(
      'div',
      { class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': 'Zones table, scrolls sideways' },
      el(
        'table',
        { class: 'data-table data-table--zones' },
        el('thead', {}, el('tr', {}, ['Zone', 'Orders', 'Delivered', 'Sales', 'Avg. time', ''].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, rows),
      ),
    ),
  );
}

async function loadZones() {
  const host = $('#zone-results');
  if (!host) return null;
  try {
    const params = new URLSearchParams({ from: zoneQuery.from, to: zoneQuery.to });
    const data = await call(`/api/admin/zones?${params}`);
    if (currentTab !== 'zones') return null;
    zoneColors = data.colors;
    lastZones = data.zones;
    renderZoneTable(host, data.zones);
    return data;
  } catch (err) {
    if (err.status !== 401) host.replaceChildren(el('p', { class: 'notice notice--error' }, err.message));
    return null;
  }
}

function zoneRangeFilters() {
  const today = istToday();
  if (!zoneQuery.from) zoneQuery.from = today;
  if (!zoneQuery.to) zoneQuery.to = today;
  const from = el('input', { id: 'zf-from', type: 'date', value: zoneQuery.from, max: today });
  const to = el('input', { id: 'zf-to', type: 'date', value: zoneQuery.to, max: today });
  const apply = () => {
    zoneQuery.from = from.value || today;
    zoneQuery.to = to.value || today;
    loadZones();
  };
  from.addEventListener('change', apply);
  to.addEventListener('change', apply);
  const quick = (label, days) =>
    el('button', {
      type: 'button',
      class: 'btn btn--outline btn--sm',
      text: label,
      onclick: () => {
        from.value = istToday(-days);
        to.value = today;
        apply();
      },
    });
  return el(
    'div',
    { class: 'filters' },
    el('div', { class: 'field' }, el('label', { for: 'zf-from' }, 'From'), from),
    el('div', { class: 'field' }, el('label', { for: 'zf-to' }, 'To'), to),
    el('div', { class: 'filters__quick' }, quick('Today', 0), quick('Last 7 days', 6), quick('Last 30 days', 29)),
  );
}

function closeZoneMap() {
  editor?.map.remove();
  editor = null;
}

async function renderZonesTab() {
  const run = ++zoneRender;
  closeZoneMap();
  panel().replaceChildren(
    el('h2', { class: 'panel-title' }, 'Zones'),
    el('p', { class: 'panel-lede' }, 'Draw each area one rider can cover in a single trip. A customer\'s door pin decides their zone, and riders take a zone\'s ready orders together.'),
    el('div', { id: 'zone-settings' }),
    el('div', { id: 'zone-form-host' }),
    el('h3', { class: 'panel-subtitle zone-numbers-title' }, 'Orders by zone'),
    zoneRangeFilters(),
    el('div', { id: 'zone-results', 'aria-live': 'polite' }, el('p', { class: 'empty-state' }, 'Loading…')),
  );
  const [data, config] = await Promise.all([loadZones(), api('/api/config').catch(() => null)]);
  if (!data || run !== zoneRender || currentTab !== 'zones') return;
  shopCenter = config?.mapCenter || null;
  $('#zone-settings').replaceChildren(tripSetting(data.tripMaxOrders));
  $('#zone-form-host').replaceChildren(zoneEditor());
  try {
    await mountZoneMap(run);
  } catch (err) {
    console.error('zone map', err);
    $('#zone-map').replaceChildren(el('p', { class: 'notice notice--error' }, 'The map could not load. Check the connection and open this tab again.'));
  }
}

// ---------------- Lifecycle ----------------
function onExpired() {
  if (!active || awaitingLogin) return; // a second 401 while the login screen is already up
  stopAdmin();
  startAdmin('Your session has ended. Please log in again.');
}

function selectTab(id) {
  currentTab = id;
  closeZoneMap(); // the zone map is rebuilt when the Zones tab opens again
  dashPoller?.stop();
  dashPoller = null;
  if (id === 'overview') {
    panel().replaceChildren(el('p', { class: 'empty-state' }, 'Loading…'));
    dashPoller = createPoller(renderOverview, { interval: 15000, onStatus: (s) => s !== 'unauthorized' && setConnectionBanner(s) });
    dashPoller.start();
  } else if (id === 'orders') renderOrdersTab();
  else if (id === 'customers') renderCustomersTab();
  else if (id === 'riders') renderRidersTab();
  else if (id === 'zones') renderZonesTab();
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
  tabs = tabBar([{ id: 'overview', label: 'Overview' }, { id: 'orders', label: 'Orders' }, { id: 'customers', label: 'Customers' }, { id: 'riders', label: 'Riders' }, { id: 'zones', label: 'Zones' }, { id: 'products', label: 'Products' }], selectTab);
  $('#staff-root').replaceChildren(tabs.node, el('section', { id: 'staff-panel', class: 'staff-panel', role: 'tabpanel', tabindex: '-1' }));
  tabs.select(currentTab);
}

export function stopAdmin() {
  active = false;
  dashPoller?.stop();
  dashPoller = null;
  clearTimeout(searchTimer);
  closeZoneMap();
  setConnectionBanner('online');
}
