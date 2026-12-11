# Rider panel: research and plan

A third staff screen at `/#rider` for the person who takes paid orders from the
shop to the customer's door. It works on the rider's phone browser, with no app
to install.

Status: **phase 1 built** (Dec 2026), with the recommended answers to section 6: one
login per rider, riders pick up orders themselves, the delivery code is required, a failed
delivery goes to the shop as "Send again" or "Cancel and refund" (full refund), and the
exact map pin at checkout is included in phase 1.

---

## 1. What the research says riders need

What big delivery apps (Swiggy, Zomato, Shadowfax) and delivery-software vendors
focus on, and the problems Indian riders report:

| Finding | What it means for Chickit |
|---|---|
| Swiggy redesigned its rider app around a clutter-free screen and built-in navigation, so riders don't switch between apps. | One order on screen at a time, big buttons, and a single "Navigate" button that opens Google Maps. |
| Pickup is triggered by the restaurant's "food ready" signal. | Our butcher already marks orders **Ready**. That should alert the rider. |
| Proof of delivery (a photo, signature or customer OTP) is the feature vendors rate most important. | A 4-digit **delivery code** on the customer's order page, which the rider enters to finish. |
| Riders must record *why* a delivery failed, so the manager can act on it. | A "Couldn't deliver" button with fixed reasons, sent to the shop to decide. |
| Biggest Indian pain points: vague addresses (landmarks, missing house numbers) and customers who don't answer. | Tap-to-call, landmark shown prominently, and (phase 2) an exact map pin captured at checkout. |
| Riders want to see their day: deliveries done, cash in hand. | A simple "Today" summary. Cash only matters if cash on delivery comes back. |

Sources are listed at the end.

---

## 2. How it fits today's order flow

The order statuses don't change; the rider takes over the last two steps.

```
placed → accepted → preparing → ready ──► out_for_delivery ──► delivered
         (butcher)  (butcher)  (butcher)   (rider picks up)    (rider, with code)
                                               │
                                               └─► "couldn't deliver" report
                                                   → shop decides: retry or cancel (refund)
```

- The butcher still marks **Ready**. The rider panel then shows the order in **Ready for pickup**.
- **Pick up** assigns the order to that rider and moves it to *Out for delivery*. If
  two riders tap at once, only one gets it (the same compare-and-set check the
  butcher board already uses).
- **Delivered** needs the customer's code, which stops orders being marked delivered by mistake.
- A rider can't cancel an order. A failed attempt goes to the shop, because cancelling
  a paid order triggers a refund and that's the owner's decision.

---

## 3. Features

### Phase 1: the working rider panel (build first)

**Rider screen (phone-first)**

1. **Log in** with the rider's own phone number and password; stays logged in for the shift (12 h).
2. **On duty / Off duty** switch. Off-duty riders get no new-order alerts.
3. **Ready for pickup** list: order number, area (PIN code and landmark), number of
   items and total weight, and how long it has been ready. A beep and vibration
   when a new order becomes ready, like the butcher board.
   Full phone number and address stay hidden until the rider picks the order up
   (less personal data shown, which helps with India's DPDP Act).
4. **Pick up** button: asks the rider to confirm the items against the bag (each
   cut with its weight), then starts the delivery.
5. **Current delivery** screen:
   - customer name, a big **Call customer** button (`tel:` link), address, landmark, delivery note;
   - **Navigate**: opens Google Maps with the address (with the exact pin in phase 2);
   - payment line in large type: **"Paid online. Collect nothing."** (or the amount
     to collect if cash on delivery is ever switched back on);
   - **Delivered**: enter the customer's 4-digit code;
   - **Couldn't deliver**: pick a reason (*customer not answering*, *wrong or
     incomplete address*, *customer refused*, *customer asked to come later*,
     *other*) plus an optional note.
6. **Today** tab: deliveries completed, failed attempts, and (if cash on delivery
   returns) cash collected to hand over.
7. **Several orders at once**: a rider can pick up more than one ready order and
   switch between them (common at lunch and dinner peaks).

**Customer tracking page**

8. Once out for delivery: rider's first name and a **Call rider** button.
9. The **delivery code** in large digits, with "Share this code with the rider when your order arrives."

**Butcher board**

10. Shows which rider has each order, and highlights *Ready* orders waiting for a
    rider for more than 10 minutes.
11. Failed-attempt alerts with two actions: **Send again** (back to Ready) or
    **Cancel and refund** (uses the existing reason prompt and automatic refund).

**Admin**

12. **Riders** tab: add a rider (name, phone, password), switch off a rider who leaves,
    reset a password.
13. Per-rider numbers for a date range: deliveries, failed attempts, average time from pickup to delivery.
14. Receipts and order history show who delivered and when.

### Phase 2: after it's in use

| Feature | Why | Cost |
|---|---|---|
| **Exact location at checkout** ("Use my current location" button) | Fixes the biggest problem, vague addresses: the rider gets a precise Google Maps pin | Free (browser location + Maps link) |
| **Live rider location on the tracking page** | Fewer "where is my order" calls | Free, but only works while the rider's page is open; needs rider consent |
| **Photo proof** when the customer can't give the code (e.g. left with security) | Fewer disputes | A little disk space per photo |
| **Install to home screen + push alerts** (PWA) | Alerts reach riders even when the browser is in the background | Free; some setup |
| **WhatsApp "on the way" message** | Customer is ready at the door | Per-message fee from WhatsApp Business |

### Not planned (not needed for one shop)

Automatic route optimisation, earnings and incentive engines, heat maps,
dispatching to outside fleets. These solve problems for platforms with
thousands of riders.

---

## 4. Technical design

**Database (migration 4)**

- `riders`: `id`, `name`, `phone` (unique), `password_hash` (scrypt), `is_active`, `on_duty`, `created_at`.
- `orders`: add `rider_id`, `picked_up_at`, `delivery_code` (4 digits, random per order).
- `delivery_attempts`: `order_id`, `rider_id`, `reason`, `note`, `created_at`, `resolved_at`, `resolution` (`retry` / `cancelled`).
- `staff_sessions`: add `rider_id` so each session belongs to one rider.

**Roles and access**

- New role `rider`, checked on the server like `butcher` and `admin`.
- Riders see only the *Ready* queue (area only) and their own orders (full details).
- Riders can only move: `ready → out_for_delivery` (pick up) and
  `out_for_delivery → delivered` (with the right code). Everything else is refused.
- Wrong delivery code: 5 tries, then the order is flagged to the shop. Login is
  rate-limited the same way staff login is.

**API (new)**

| Route | Who | Does |
|---|---|---|
| `POST /api/rider/login` | public, rate-limited | phone + password → session |
| `GET /api/rider/orders` | rider | ready queue + my active orders |
| `POST /api/rider/orders/:id/pickup` | rider | claim and start delivery |
| `POST /api/rider/orders/:id/deliver` | rider | `{code}` → delivered |
| `POST /api/rider/orders/:id/attempt` | rider | `{reason, note}` → report failure |
| `PATCH /api/rider/duty` | rider | on / off duty |
| `GET /api/rider/today` | rider | own summary |
| `GET/POST/PATCH /api/admin/riders` | admin | manage riders |
| `POST /api/staff/orders/:id/attempt-resolution` | butcher, admin | retry or cancel (refund) |

**Frontend:** `public/js/rider.js`, same building blocks as `butcher.js`
(polling every 5 s, sound alerts, connection banner). The design follows the new
storefront look, with larger touch targets for use outdoors and on the move.

**Tests:** claim race (two riders, one wins), wrong and right delivery code,
code lockout, rider can't see other riders' orders or customer details before
pickup, rider can't cancel, failed attempt → retry and → cancel with refund,
admin rider management, disabled rider is logged out.

---

## 5. Effort and cost

- **Phase 1:** about 2–3 working days to build and test, including the butcher, admin and tracking-page changes.
- **Phase 2 exact-location pin:** about half a day. The other phase 2 items take about 1 day each.
- **Running cost:** ₹0 extra. It runs on the same server; Google Maps links and phone calls cost nothing.

---

## 6. Decisions needed before building

1. **Rider logins:** one account per rider (recommended: you know who delivered
   what) or one shared rider password (simpler, but no per-rider records)?
2. **Who assigns orders:** riders pick up from the Ready list themselves
   (recommended for 1–3 riders), or the butcher assigns each order to a rider?
3. **Delivery code:** required for every delivery (recommended), or optional?
4. **Failed delivery:** when a customer can't be reached, is a paid order
   refunded in full, partly, or not at all? This sets what **Cancel and refund** does.
5. **Exact location at checkout:** include it in phase 1? It adds about half a day,
   and it's the biggest help to riders.

---

## Sources

- [Swiggy: A new app to empower our delivery partners](https://blog.swiggy.com/?p=7950)
- [Swiggy revamps its delivery partner app (The News Minute)](https://www.thenewsminute.com/atom/swiggy-revamps-its-delivery-partner-app-drive-more-earnings-98203)
- [Swiggy partner FAQ](https://partner.swiggy.com/PartnerFAQ)
- [LogiNext: digital proof of delivery](https://www.loginextsolutions.com/products/mile/delivery-validation-with-electronic-proof-of-delivery)
- [Locus: driver companion app and first-attempt delivery rate](https://locus.sh/blogs/driver-companion-app-first-attempt-delivery-rate/)
- [DispatchTrack: delivery driver app](https://www.dispatchtrack.com/blog/delivery-driver-app/)
- [Shipsy: driver app execution design](https://www.shipsy.ai/insights/driver-app-execution-design)
- [Shadowfax: delivery partner guide to difficult deliveries](https://shadowfax.in/blogs/delivery-partner-guide-difficult-deliveries)
- [Logistics Insider: India's last-mile address problem](https://www.logisticsinsider.in/india-address-problem-last-mile-delivery-digipin/)
- [Clickpost: address quality statistics, India](https://www.clickpost.ai/blog/address-quality-digipin-statistics-india)
- [Al Jazeera: delivery agents and 10-minute delivery in India](https://www.aljazeera.com/economy/2022/2/23/as-indians-expect-groceries-in-10-mins-delivery-agents-struggle)

Most of these sources are vendor or company blogs, so the feature lists are taken
as examples of common practice, not as measured results.
