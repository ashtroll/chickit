// Online payment: opens Razorpay Checkout (or, in development, a simulator
// dialog) for an order and reports the result to the server.
import { el, api, confirmDialog } from './lib.js';

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let scriptPromise = null;

function loadCheckoutScript() {
  if (window.Razorpay) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = el('script', { src: CHECKOUT_SRC, async: true });
      script.onload = () => resolve();
      script.onerror = () => {
        scriptPromise = null;
        script.remove();
        reject(new Error('Could not load the payment page. Check your internet connection and try again.'));
      };
      document.head.append(script);
    });
  }
  return scriptPromise;
}

const confirmUrl = (token) => `/api/orders/${encodeURIComponent(token)}/payment/confirm`;

/** Development stand-in for Razorpay: no money moves. */
async function simulate(token, checkout) {
  const amount = (checkout.amount / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
  let paid = false;
  await confirmDialog({
    title: 'Test payment',
    body: el(
      'div',
      {},
      el('p', {}, `Pay ${amount} for ${checkout.description}.`),
      el('p', { class: 'field__hint' }, 'Payment simulator: no money is taken. Razorpay opens here once the shop adds its Razorpay keys.'),
    ),
    confirmLabel: `Pay ${amount}`,
    async onConfirm() {
      try {
        await api(confirmUrl(token), { method: 'POST', body: { simulated: true } });
        paid = true;
        return null;
      } catch (err) {
        return err.message;
      }
    },
  });
  return paid ? 'paid' : 'dismissed';
}

/**
 * Takes the payment for an order. `checkout` is what the server returned
 * (POST /api/orders or /api/orders/:token/pay). Resolves to 'paid',
 * 'dismissed' (customer closed the window) or throws on a hard error.
 */
export async function takePayment(token, checkout) {
  if (checkout.gateway === 'simulator') return simulate(token, checkout);
  await loadCheckoutScript();
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (!settled) {
        settled = true;
        fn(value);
      }
    };
    const rzp = new window.Razorpay({
      key: checkout.keyId,
      order_id: checkout.gatewayOrderId,
      amount: checkout.amount,
      currency: checkout.currency,
      name: checkout.name,
      description: checkout.description,
      prefill: checkout.prefill,
      theme: { color: '#c8102e' },
      retry: { enabled: true },
      handler: async (response) => {
        try {
          await api(confirmUrl(token), { method: 'POST', body: response, retries: 2 });
          done(resolve, 'paid');
        } catch (err) {
          // The webhook still confirms a real payment, so the order page will catch up.
          err.afterPayment = true; // money may have been taken: never cancel this order
          done(reject, err);
        }
      },
      modal: { ondismiss: () => done(resolve, 'dismissed'), confirm_close: true },
    });
    rzp.open();
  });
}

/** Starts (or resumes) payment for an existing order from its tracking page. */
export async function payForOrder(token) {
  const checkout = await api(`/api/orders/${encodeURIComponent(token)}/pay`, { method: 'POST' });
  return takePayment(token, checkout);
}
