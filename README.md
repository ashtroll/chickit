# Chickit

Fresh chicken ordering for a local butcher in India. Customers order from their phone
without an account and pay online (UPI, card or netbanking through Razorpay). Paid orders
reach the butcher, who sees them arrive live (with a beep), works through cutting and delivery, and switches
products on or off for the day. The owner manages the catalogue and sees sales.

| Interface | URL | Who |
|---|---|---|
| Storefront | `/` | Customers |
| Order tracking | `/#track/<token>` (private link shown after checkout) | Customers |
| Butcher panel | `/#butcher` | Shop staff (butcher password) |
| Admin panel | `/#admin` | Owner (admin password) |
| Rider panel | `/#rider` | Delivery riders (own phone number and password, added by the admin) |

Contents

1. [Architecture and technical decisions](#1-architecture-and-technical-decisions)
2. [Folder structure](#2-folder-structure)
3. [Database schema and data model](#3-database-schema-and-data-model)
4. [Source code and API reference](#4-source-code-and-api-reference)
5. [Run it locally](#5-run-it-locally)
6. [Deploy on Render (with a persistent disk)](#6-deploy-on-render-with-a-persistent-disk)
7. [Deploy on an Ubuntu VPS](#7-deploy-on-an-ubuntu-vps)
8. [Testing and verification status](#8-testing-and-verification-status)
9. [Security and production-readiness checklist](#9-security-and-production-readiness-checklist)
10. [Recommended future improvements](#10-recommended-future-improvements)

Also: [Backup and restore](#backup-and-restore) and [Operating the shop day to day](#operating-the-shop-day-to-day).

---

## 1. Architecture and technical decisions

```
 Customer phone ──┐
 Butcher phone ───┼──HTTPS──► Nginx / Render proxy ──► Node.js (Express) ──► SQLite (WAL)  DATA_DIR/chickit.db
 Owner laptop ────┘                                       │                   Photos        DATA_DIR/uploads/*.webp
                                                          └─ serves /public (HTML, CSS, ES modules, fonts)
```

One Node.js process serves the static frontend and a JSON API under `/api`. Data lives in
one SQLite file plus an uploads folder, both inside `DATA_DIR`, so a single persistent
disk holds all state and backups are a single folder.

**Stack:** Node.js 22 LTS, Express 4, better-sqlite3, Multer 2, Helmet, express-rate-limit, sharp.
The frontend is HTML, CSS and vanilla JavaScript ES modules: no framework and no build step.

### Decisions and why

| Decision | Reason |
|---|---|
| **SQLite via better-sqlite3** (WAL, foreign keys, `busy_timeout`) | One shop's volume (hundreds of orders a day) is tiny for SQLite. Transactions are real ACID; WAL survives crashes; no separate DB server to run or pay for. Synchronous API means a transaction can never interleave with another request in the same process. |
| **Money in integer paise, quantity in integer half-kilograms** | No floating-point rounding anywhere in totals. Prices are whole rupees per kg, so `price × half-kg ÷ 2` is always an exact integer. |
| **Bearer tokens, not cookies**, for staff | Browsers never attach them automatically, which removes CSRF for staff actions by construction. Tokens are 256-bit random; only their SHA-256 hash is stored. |
| **Signed tracking links** `FC-XXXXXX.<HMAC>` | Customers have no accounts, so the link is the credential. The HMAC (server secret plus a per-order random salt) makes it unguessable even if order numbers are known, and lets the server re-issue the same link when a checkout is retried. |
| **Idempotency-Key per checkout attempt** | A dropped mobile connection followed by "Place order" again returns the *same* order instead of a duplicate. Verified in tests and in a real browser (section 8). |
| **Compare-and-set status updates** | Two staff phones pressing "Accept" at once: exactly one wins, the other is told the list changed. |
| **sharp re-encodes every upload to WebP (max 1200 px)** | This is the one dependency beyond the requested stack. It proves the file is a real image (a renamed script fails to decode), strips EXIF data such as phone GPS location, and turns 4 MB phone photos into roughly 60 KB, which matters on mobile data. |
| **Short polling (5 s)**, not WebSockets | Works through every proxy and on flaky mobile networks, needs no extra infrastructure, and pauses automatically when the tab is hidden. |
| **Hash routes** (`#butcher`, `#admin`) | Required by the brief. Hiding views is cosmetic only: every staff endpoint checks the role on the server. |
| **Node's `--env-file`** instead of dotenv | One fewer dependency (built into Node 22). |

### Requirements analysis: contradictions, gaps and the assumptions made

| Topic | Gap or conflict in the brief | Decision |
|---|---|---|
| Customer statuses | Five customer stages vs eight internal statuses | accepted / preparing / ready map to "Being cut fresh"; rejected and cancelled both show "Cancelled" with the shop's reason. |
| Cancellation policy | Not defined | Staff only. `placed` can be rejected (or cancelled if the customer calls); any accepted order up to "out for delivery" can be cancelled with a reason; delivered, rejected and cancelled are final and can never be overwritten. Customers call the shop (`SHOP_PHONE` is shown on tracking pages). |
| Admin vs butcher powers | Not defined | Admin can also use butcher endpoints (supervision). Butcher can never use admin endpoints. |
| Revenue | "Today's revenue" ambiguous | Realised revenue = delivered orders only, counted on the day of delivery (IST). In-progress orders appear separately as "pending value". Rejected and cancelled orders never count. |
| Delivery fee | Brief mentions subtotal and grand total but no fee | Optional flat `DELIVERY_FEE` (default ₹0), snapshotted per order. |
| Prices | Not specified | Whole rupees per kg (₹1 to ₹1,00,000). Seed prices are starting points for the owner to change. |
| Quantity limits | Minimum and step given, no maximum | 0.5 kg to 20 kg per product, at most 20 products per order. |
| Category | "Set category" | Free text with suggestions from existing categories; storefront chips are built from it. |
| Time zone | Not stated | Asia/Kolkata for "today" and date filters; timestamps stored in UTC. |
| Product photos | "High-quality photography" | The seven seed photos are AI-generated placeholders (made with the Magnific image tool). **Replace them with real photos of your own counter** in Admin, Products, Edit: customers should see what they will actually receive. |
| Deleted products | Must not corrupt history | `order_items` snapshot name, category and price; `product_id` becomes NULL on delete. |

### Main risks identified, and their mitigations

| Risk | Mitigation |
|---|---|
| Price tampering from the browser | Server ignores every client price; recomputes from the DB inside the order transaction (test 5). |
| Duplicate orders from retries or double taps | Idempotency-Key with a request fingerprint, unique index, IMMEDIATE transaction (test 16 plus the browser check). |
| Order placed for an item that just sold out | Availability re-checked inside the transaction (test 4 plus the browser race check). |
| Guessing someone's order | HMAC tracking tokens, uniform 404s, no full phone number in the tracking response (test 15). |
| Malicious upload | Extension, MIME and magic-byte checks, decode and re-encode, random names, path-confined serving (test 11). |
| Lost data on redeploy | `DATA_DIR` on a persistent disk; documented backups. |
| Weak or default secrets in production | Server refuses to start (`src/config.js`). |
| Silent failure of new-order alerts | Visual toast, pulsing card, tab title count, vibration and a beep; a visible "Turn sound on" button when the browser blocks audio. |

---

## 2. Folder structure

```
Chickit/
├── package.json / package-lock.json   dependencies and npm scripts
├── .env.example                        every setting, documented
├── .gitignore                          keeps .env, data/, backups out of git
├── .node-version                       22 (used by Render and nvm-style tools)
├── .npmrc                              ignore-scripts (no C++ build tools needed anywhere)
├── Dockerfile / .dockerignore          production container image
├── docker-compose.yml                  app + optional Litestream off-site replication
├── render.yaml                         Render Blueprint (web service + disk)
├── ecosystem.config.js                 PM2 config for a VPS
├── deploy/
│   ├── nginx-chickit.conf             Nginx site (Certbot adds HTTPS)
│   ├── chickit-proxy.conf             shared proxy headers snippet
│   └── litestream.yml                 continuous backup to S3-compatible storage
├── scripts/
│   ├── init-db.js                      create DATA_DIR, migrate, seed, integrity check
│   └── backup.js                       consistent online backup of DB and photos
├── seed/images/*.jpg                   starting product photos (placeholders)
├── src/
│   ├── server.js                       entry point, graceful shutdown
│   ├── app.js                          Express app assembly (used by tests too)
│   ├── config.js                       env parsing and validation
│   ├── db/
│   │   ├── index.js                    open DB, pragmas, run migrations
│   │   ├── migrations.js               versioned schema
│   │   └── seed.js                     first-run catalogue
│   ├── lib/
│   │   ├── errors.js                   AppError and HTTP helpers
│   │   ├── logger.js                   JSON-lines logger (no PII)
│   │   ├── orderStatus.js              order state machine
│   │   ├── time.js                     IST day boundaries
│   │   └── validation.js               all request validation
│   ├── middleware/
│   │   ├── auth.js                     bearer token and role checks
│   │   ├── errors.js                   request log, 404, error handler
│   │   ├── security.js                 Helmet/CSP, CORS, Origin guard
│   │   └── upload.js                   Multer limits and filters
│   ├── routes/index.js                 every /api route, with authorisation
│   └── services/
│       ├── images.js                   signature check, re-encode, safe delete
│       ├── orders.js                   ordering, tracking, workflow, reports
│       ├── products.js                 catalogue CRUD and availability
│       └── sessions.js                 staff login and sessions
├── public/
│   ├── index.html                      single page with all views
│   ├── css/app.css                     storefront and design tokens
│   ├── css/staff.css                   butcher and admin panels
│   ├── fonts/                          Archivo variable font (OFL licence)
│   ├── img/                            favicon, hero photo
│   └── js/
│       ├── main.js                     hash router
│       ├── lib.js                      safe DOM builder, API client, toasts, dialogs, poller
│       ├── store.js                    catalogue, cart, checkout
│       ├── track.js                    order confirmation and live tracking
│       ├── staff-common.js             login, tokens, tabs
│       ├── butcher.js                  orders board, alerts, stock
│       └── admin.js                    dashboard, orders table, product manager
└── test/                               node:test suites (see section 8)
```

---

## 3. Database schema and data model

Defined in `src/db/migrations.js` (versioned; applied automatically at startup and by
`npm run init-db`). Pragmas: `journal_mode=WAL`, `foreign_keys=ON`, `synchronous=NORMAL`,
`busy_timeout=5000`.

```
products 1 ─────────── * order_items * ─────────── 1 orders 1 ──── * order_status_history
 (product_id SET NULL on delete; name, category and price are snapshotted in order_items)

staff_sessions   (token hashes, role, expiry)       app_meta (key/value)   schema_migrations
```

| Table | Key columns | Notes |
|---|---|---|
| `products` | `name` (unique, case-insensitive), `category`, `description`, `price_per_kg_paise`, `image_filename`, `is_available`, `sort_order`, `availability_updated_at/_by`, timestamps | Availability is the daily on/off flag. |
| `orders` | `order_number` (unique, `FC-` + 6 chars), `tracking_salt`, `idempotency_key` (unique), `request_fingerprint`, customer name/phone (10 digits)/address/landmark/pincode/notes, `payment_method` (`online`, `cod` or `upi_on_delivery`), `payment_status` (`not_required`, `pending`, `paid`, `expired`, `refund_pending`, `refunded`, `refund_failed`), `board_seq` (order in which orders reached the shop), `status` (CHECK whitelist), `status_reason`, `subtotal_paise`, `delivery_fee_paise`, `total_paise`, `created_at`, `updated_at`, `delivered_at`, `closed_at` | Indexed on `(status, created_at)`, `created_at`, `delivered_at`, `phone`. |
| `order_items` | `order_id` (cascade), `product_id` (SET NULL), `product_name`, `category`, `price_per_kg_paise`, `quantity_half_kg` (1 to 40), `line_total_paise` | Purchase-time snapshot. |
| `order_status_history` | `from_status`, `to_status`, `reason`, `actor_role` (customer, butcher or admin), `session_id`, `created_at` | Full audit trail; drives the customer timeline. |
| `staff_sessions` | `token_hash` (SHA-256, unique), `role`, `created_at`, `expires_at`, `last_seen_at` | Expired rows are purged on login. |
| `app_meta` | `key`, `value` | Records that the starter catalogue was seeded, so deleted products never come back. |

**Order lifecycle** (`src/lib/orderStatus.js`):

```
placed ──► accepted ──► preparing ──► ready ──► out_for_delivery ──► delivered
  │            │            │          │              │
  ├► rejected  └────────────┴──────────┴──────────────┴──► cancelled
  └► cancelled
```

| Internal status | Customer sees | Butcher button |
|---|---|---|
| placed | Order placed | Accept order, or Reject (reason) |
| accepted | Being cut fresh | Start preparing |
| preparing | Being cut fresh | Mark ready |
| ready | Being cut fresh | Hand to rider |
| out_for_delivery | Out for delivery | Mark delivered |
| delivered | Delivered | (final) |
| rejected / cancelled | Cancelled, with the shop's reason | (final) |

---

## 4. Source code and API reference

All source files are in this repository (structure above); nothing is generated at build
time. Responses are JSON: success is `{ "data": ... }` and failure is
`{ "error": { "code", "message", "details"? } }`.

| Method and path | Access | Purpose |
|---|---|---|
| `GET /health` | public | `{"status":"ok"}` once the DB answers |
| `GET /api/config` | public | business name, delivery fee, shop phone |
| `GET /api/products` | public | catalogue including sold-out items |
| `POST /api/otp/send` | public, rate-limited per IP and per phone | `{phone}` sends a 6-digit code by SMS; returns `{challengeId, expiresAt, resendAfter}` |
| `POST /api/otp/verify` | public, rate-limited | `{phone, challengeId, code}` returns `{verificationToken, expiresAt}` (valid 30 min) |
| `POST /api/orders` | public, rate-limited, needs `Idempotency-Key` header | place an order; body may include `marketingConsent` (true = opt in) and must include `phoneVerificationToken` when `OTP_REQUIRED`; returns the order and `trackingToken` (201 new, 200 replay) |
| `GET /api/orders/:trackingToken` | holder of the token | customer view of the order |
| `GET /api/orders/:trackingToken/receipt` | holder of the token | customer copy of the receipt (PDF download, phone masked) |
| `POST /api/orders/:trackingToken/marketing` | holder of the token | `{marketingConsent}`: the customer turns offers on or off |
| `POST /api/login` | public, rate-limited | `{role:"butcher"|"admin", password}` returns `{token, role, expiresAt}` |
| `POST /api/logout` | staff | revoke the current token |
| `GET /api/session` | staff | current role and expiry |
| `POST /api/orders/:trackingToken/pay` | public (token is the credential), rate-limited | Razorpay Checkout options for an unpaid online order (creates the Razorpay order once) |
| `POST /api/orders/:trackingToken/payment/confirm` | public, rate-limited | `{razorpay_order_id, razorpay_payment_id, razorpay_signature}` from Checkout; signature checked with the key secret |
| `POST /api/payments/razorpay/webhook` | Razorpay only (`X-Razorpay-Signature`) | payment.captured, order.paid, payment.failed, refund.processed, refund.failed |
| `GET /api/staff/orders` | butcher, admin | board: paid (or pay-on-delivery) open orders plus orders closed in the last 18 h, and `latestSeq` |
| `POST /api/admin/orders/:id/refund` | admin | retry a refund that failed |
| `GET /api/staff/orders/:id` | butcher, admin | one order with history |
| `GET /api/staff/orders/:id/receipt` | butcher, admin | shop copy of the receipt (PDF: full phone, note, status history) |
| `PATCH /api/staff/orders/:id/status` | butcher, admin | `{status, reason?, expectedStatus?}` |
| `PATCH /api/staff/products/:id/availability` | butcher, admin | `{isAvailable}` |
| `POST /api/products` | admin | multipart: name, category, pricePerKg, description, isAvailable, image |
| `PUT /api/products/:id` | admin | multipart, partial update; `removeImage=true` to clear the photo |
| `DELETE /api/products/:id` | admin | delete; photo removed only if no other product uses it |
| `GET /api/admin/dashboard` | admin | metrics (section 1 explains the revenue rules) |
| `GET /api/admin/customers` | admin | customers with orders, spend and products bought; filters `q`, `consent` (yes/no), `product`, `minOrders`, `activeDays`, `inactiveDays`, `page`, `pageSize` |
| `GET /api/admin/customers/export` | admin | CSV, `format` = `meta`, `google` or `full`; same filters; **only customers who opted in** |
| `POST /api/admin/customers/:id/withdraw-consent` | admin | record that a customer asked to stop offers |
| `GET /api/admin/orders` | admin | `q`, `status` (a status, `active` or `closed`), `from`/`to` (YYYY-MM-DD, IST), `page`, `pageSize` (≤100) |

Common error codes: `VALIDATION_ERROR` (400, `details` maps field to message),
`UNAUTHORIZED` (401), `INVALID_CREDENTIALS` (401), `FORBIDDEN` (403), `NOT_FOUND` (404),
`PRODUCT_UNAVAILABLE`, `INVALID_TRANSITION`, `STATUS_CHANGED`, `IDEMPOTENCY_KEY_REUSED`,
`DUPLICATE_NAME` (409), `PHONE_NOT_VERIFIED` (403), `OTP_INVALID`, `OTP_EXPIRED`, `OTP_LOCKED` (400), `OTP_COOLDOWN`, `OTP_LIMIT` (429), `SMS_FAILED` (502), `OTP_UNAVAILABLE` (503), `PAYLOAD_TOO_LARGE` (413), `RATE_LIMITED` (429), `INTERNAL_ERROR` (500, no details).

---

## 5. Run it locally

**Requirements:** Node.js **22 LTS** (22.12 or newer) and npm. On macOS or Linux, the
simplest route is [nvm](https://github.com/nvm-sh/nvm):

```bash
nvm install 22
```

```bash
nvm use 22
```

On Windows, install the 22.x LTS installer from https://nodejs.org. Check with `node -v`.
The image library (sharp) and SQLite driver ship prebuilt binaries for Windows, macOS and
Linux, so no compiler is needed.

1. Install dependencies:

   ```bash
   cd Chickit
   ```

   ```bash
   npm ci
   ```

2. Configure:

   ```bash
   cp .env.example .env
   ```

   Edit `.env`: set `BUTCHER_PASSWORD`, `ADMIN_PASSWORD` (different from each other) and
   `SESSION_SECRET`. Generate a secret with:

   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

3. Initialise the database (creates `./data`, applies migrations, seeds 7 products, checks integrity):

   ```bash
   npm run init-db
   ```

4. Start:

   ```bash
   npm start
   ```

   Use `npm run dev` to restart automatically on code changes.

5. Open:
   - Storefront: http://localhost:3000/
   - Butcher panel: http://localhost:3000/#butcher
   - Admin panel: http://localhost:3000/#admin
   - Rider panel: http://localhost:3000/#rider (add a rider first in Admin > Riders)

6. Run the tests:

   ```bash
   npm test
   ```

To try it on a phone on the same Wi-Fi, open `http://<your-computer-ip>:3000`. Audio and
clipboard need HTTPS on non-localhost addresses in some browsers; everything else works.

---

## 6. Deploy on Render (with a persistent disk)

Render's normal filesystem is wiped on every deploy. Chickit must run with a
**persistent disk** mounted at `/var/data` and `DATA_DIR=/var/data`, or orders and photos
will be lost. Disks are only available on paid instance types (Starter or above).

1. **Create a GitHub repository** (private is fine) and push the project:

   ```bash
   git remote add origin git@github.com:<you>/Chickit.git
   ```

   ```bash
   git push -u origin main
   ```

   `.env`, `data/` and backups are git-ignored; check `git status` shows none of them.

2. **Create the service.** Either:
   - **Blueprint (recommended):** Render Dashboard, then New, then Blueprint, then pick the
     repo. `render.yaml` creates the web service and a 1 GB disk at `/var/data`, sets
     `NODE_ENV=production`, `DATA_DIR=/var/data`, `TRUST_PROXY=1`, and generates
     `SESSION_SECRET`. It prompts you for `BUTCHER_PASSWORD`, `ADMIN_PASSWORD` and
     `SHOP_PHONE`.
   - **Manual:** New, then Web Service, then connect the repo. Runtime **Node**;
     Build command `npm ci --omit=dev`; Start command `npm start`; Instance type
     **Starter** or above; Health check path `/health`. Then open **Disks**, add a disk
     with mount path `/var/data` and size 1 GB.

3. **Environment variables** (service, then Environment):

   | Key | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `NODE_VERSION` | `22` |
   | `DATA_DIR` | `/var/data` |
   | `TRUST_PROXY` | `1` |
   | `BUTCHER_PASSWORD` | 12+ characters, unique |
   | `ADMIN_PASSWORD` | 12+ characters, different from the butcher's |
   | `SESSION_SECRET` | 32+ random characters (do not change later: it invalidates tracking links) |
   | `SHOP_PHONE` | e.g. `+91 98765 43210` (optional) |
   | `DELIVERY_FEE` | e.g. `0` (optional) |

   Leave `PORT` unset; Render provides it.

4. **Deploy and verify.**
   - The deploy log should end with `Chickit listening` and `catalogue seeded` (first deploy only).
   - Open `https://<your-service>.onrender.com/health`: it should show `{"status":"ok"}`.
   - Place a test order, accept it in `/#butcher`, check the tracking page updates.
   - Trigger **Manual Deploy**, then confirm the test order and any uploaded photo are still there. This proves the disk is mounted.
   - In `/#admin`, replace the placeholder photos with real ones and set your prices.

5. **Custom domain:** service, then Settings, then Custom Domains. Render issues the HTTPS certificate.

**Limitations to understand:**

- **Single instance only.** A disk attaches to one instance, and SQLite plus the
  new-order detection assume one process. Running several instances (horizontal
  scaling) would need a network database (e.g. PostgreSQL), shared object storage for
  photos (e.g. S3-compatible), and a shared rate-limit store such as Redis. One instance
  handles far more traffic than a single shop will see.
- **Deploys have a short downtime** (seconds): Render disables zero-downtime deploys for
  services with disks. Deploy outside rush hours.
- **Render disk snapshots** are taken daily and kept for a limited time; treat them as a
  safety net, not your only backup. Keep your own off-site copies (below).
- **Backups from Render:** open the service **Shell** and run `npm run backup`; this
  writes to `/var/data/backups/` on the same disk. Then download a copy off-site, for
  example with `scp` over Render SSH.

---

## 7. Deploy on an Ubuntu VPS

Tested commands for Ubuntu 22.04 or 24.04 LTS. Replace `shop.example.in` with your
domain, and point its DNS A record at the server's IP first.

**1. Prepare the server (as root or with sudo)**

```bash
sudo apt update && sudo apt -y upgrade
```

```bash
sudo apt -y install nginx git curl ufw
```

```bash
sudo adduser --disabled-password --gecos "" chickit
```

**2. Install Node.js 22 LTS** (NodeSource repository):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
```

```bash
sudo apt -y install nodejs && node -v
```

```bash
sudo npm install -g pm2
```

**3. Data directory with tight permissions** (only the `chickit` user can read the
database and photos):

```bash
sudo mkdir -p /var/lib/chickit && sudo chown chickit:chickit /var/lib/chickit && sudo chmod 750 /var/lib/chickit
```

**4. Deploy the application** as the `chickit` user:

```bash
sudo -iu chickit
```

```bash
git clone https://github.com/<you>/Chickit.git ~/app && cd ~/app && npm ci --omit=dev
```

```bash
cp .env.example .env && chmod 600 .env && nano .env
```

In `.env` set: `NODE_ENV=production`, `DATA_DIR=/var/lib/chickit`, `TRUST_PROXY=1`,
`PORT=3000`, both passwords, `SESSION_SECRET` and `SHOP_PHONE`. Then:

```bash
npm run init-db
```

**5. PM2 process manager and start on boot**

```bash
pm2 start ecosystem.config.js && pm2 save
```

Exit back to your sudo user (`exit`), then register PM2 with systemd for the `chickit` user:

```bash
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u chickit --hp /home/chickit
```

Check with `sudo -iu chickit pm2 status` and `sudo -iu chickit pm2 logs chickit`.

**6. Nginx reverse proxy**

```bash
sudo cp /home/chickit/app/deploy/chickit-proxy.conf /etc/nginx/snippets/chickit-proxy.conf
```

```bash
sudo cp /home/chickit/app/deploy/nginx-chickit.conf /etc/nginx/sites-available/chickit
```

```bash
sudo sed -i 's/shop.example.in/YOUR-DOMAIN/' /etc/nginx/sites-available/chickit
```

```bash
sudo ln -s /etc/nginx/sites-available/chickit /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

**7. Firewall**: allow SSH and web only. The app's port 3000 stays private.

```bash
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

**8. Free HTTPS with Let's Encrypt**

```bash
sudo apt -y install certbot python3-certbot-nginx
```

```bash
sudo certbot --nginx -d YOUR-DOMAIN --redirect -m you@example.com --agree-tos
```

Certbot installs a timer that renews automatically; test it with
`sudo certbot renew --dry-run`.

**9. Updating to a new version**

From your own computer, on the branch you want live, with everything committed:

```bash
npm run deploy
```

It runs the tests, pushes the branch to GitHub, backs up the database on the server,
installs packages only if they changed, restarts the app and checks `/health`. If the
new version does not start, it switches back to the previous one. It connects as
`ubuntu@chickit.app` with `~/.ssh/chickit-key.pem`; change these with `DEPLOY_HOST`,
`DEPLOY_USER` and `DEPLOY_KEY`. On Windows run it from Git Bash or any terminal where
`bash` works. Browsers re-check pages, scripts and styles on every visit, so customers
see the new version on their next page load.

To update by hand on the server instead:

```bash
sudo -iu chickit bash -c 'cd ~/app && npm run backup && git pull && npm ci --omit=dev && pm2 reload chickit'
```

**10. Off-server backups to Amazon S3**

A backup on the same disk is lost with the server. This step sends every database change
to a private S3 bucket within about 10 seconds (Litestream), and copies product photos
there every night. Cost: well under ₹50 a month for a shop this size.

*a. Create the bucket* (AWS console > S3 > Create bucket): region **Asia Pacific
(Mumbai) ap-south-1**, a unique name such as `chickit-backups-<something>`, leave
**Block all public access** on and default encryption on.

*b. Let the server use it, without sharing your account password:*

- **EC2:** create an IAM role for EC2 with the policy in `deploy/s3-backup-policy.json`
  (replace `YOUR-BUCKET` with your bucket name) and attach it to the instance (EC2 >
  Instance > Actions > Security > Modify IAM role). Leave the access keys in `.env` empty.
  In the AWS Academy Learner Lab, attach the ready-made **LabInstanceProfile** instead:
  the lab does not let you create roles.
- **Lightsail:** create an IAM user with only that policy, create an access key for it,
  and put the key in `.env`.

*c. Fill in `.env`* (`nano /home/chickit/app/.env`):

```
LITESTREAM_BUCKET=chickit-backups-<something>
LITESTREAM_REGION=ap-south-1
LITESTREAM_ENDPOINT=
LITESTREAM_ACCESS_KEY_ID=          # Lightsail only
LITESTREAM_SECRET_ACCESS_KEY=      # Lightsail only
```

*d. Install Litestream and start it* (use `arm64` instead of `amd64` on Graviton `t4g`
instances; `uname -m` prints `aarch64` there):

```bash
curl -fsSLO https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-amd64.deb && sudo dpkg -i litestream-v0.3.13-linux-amd64.deb
```

```bash
sudo cp /home/chickit/app/deploy/chickit-litestream.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now chickit-litestream
```

Check it with `sudo systemctl status chickit-litestream` and
`sudo journalctl -u chickit-litestream -n 30` (you should see "initialized db" and no
"access denied").

*e. Nightly photo copy and on-server backup* (02:30 IST if the server clock is IST;
`timedatectl` shows it). Install the AWS command line tool and create the local backup
folder:

```bash
sudo snap install aws-cli --classic
```

```bash
sudo mkdir -p /var/lib/chickit-backups && sudo chown chickit:chickit /var/lib/chickit-backups && sudo chmod 750 /var/lib/chickit-backups
```

Then `sudo -iu chickit crontab -e` and add:

```
30 2 * * * /home/chickit/app/deploy/backup-offsite.sh >> /home/chickit/backup.log 2>&1
```

Run it once by hand to check: `sudo -iu chickit /home/chickit/app/deploy/backup-offsite.sh`.

*f. Prove a restore works* (do this before launch, then monthly):

```bash
sudo -iu chickit bash -c 'cd ~/app && npm run verify-offsite'
```

It restores the latest copy from S3 into a temporary file, checks it, and compares it
with the live database. Your live data is not touched.

**Rebuilding on a new server from S3:** follow steps 1 to 4 and 10 a-d, but before
`npm run init-db` and before starting the app, restore the database and the photos:

```bash
sudo -u chickit litestream restore -config /home/chickit/app/deploy/litestream-vps.yml -if-replica-exists /var/lib/chickit/chickit.db
```

```bash
sudo -iu chickit bash -c 'aws s3 sync s3://YOUR-BUCKET/chickit-uploads /var/lib/chickit/uploads'
```

Then continue with `npm run init-db` (it should print `"integrity":"ok"`) and step 5.
Keep the same `SESSION_SECRET`, or customers' old tracking links stop working.

---

## Backup and restore

`npm run backup [target-folder]` uses SQLite's online backup API, so it is safe while
the shop is taking orders. It writes `chickit-<timestamp>/chickit.db` plus
`uploads/`, verifies the copy with `PRAGMA integrity_check`, and keeps the newest 14
(`BACKUP_KEEP` changes this). Do **not** copy `chickit.db` with `cp` while the server is
running: recent writes may still be in the `-wal` file.

**Restore**

1. Stop the app: `pm2 stop chickit`, or on Render suspend the service and use the Shell.
2. Move the current data aside rather than deleting it:
   `mv $DATA_DIR/chickit.db $DATA_DIR/chickit.db.broken`, and do the same for
   `chickit.db-wal` and `chickit.db-shm` if present.
3. Copy the backup in: `cp <backup>/chickit.db $DATA_DIR/` and
   `cp -r <backup>/uploads/. $DATA_DIR/uploads/`.
4. Fix ownership on a VPS: `sudo chown -R chickit:chickit /var/lib/chickit`.
5. Check it: `npm run init-db` should print `"integrity":"ok"` with the expected counts.
6. Start the app (`pm2 start chickit`) and open `/#admin` to confirm recent orders.

Keep the same `SESSION_SECRET` when restoring, or customers' old tracking links stop working.

---

## Operating the shop day to day

- **Morning:** open `/#butcher` on the shop phone, log in, tap **Turn sound on**, then in
  **Today's stock** switch off anything you don't have.
- **Keep the panel open and the screen awake.** Browsers pause pages in the background;
  the panel catches up within seconds of being visible again, and will not re-alert for
  orders it has already announced.
- **Each order:** Accept, Start preparing, Mark ready. A rider on duty then gets a beep in
  `/#rider`, picks the order up and finishes it with the 4-digit code from the customer's
  order page. (No rider? "Send out without a rider" and "Mark delivered" still work.)
  Orders are already paid online. Reject (before accepting) or Cancel (after) always asks
  for a reason, which the customer sees, and refunds the customer in full automatically.
- **Couldn't deliver:** the butcher board shows the rider's reason with **Send again**
  (back to Ready for any rider) or **Cancel and refund**. After 5 wrong codes the order is
  flagged too: call the customer, then mark it delivered or cancel it.
- **Riders:** add, switch off or reset riders in `/#admin` > Riders, which also shows each
  rider's deliveries, failed attempts and average delivery time for any dates.
- **Owner:** `/#admin` shows today's orders and revenue, the full searchable order
  history, and product and price management. Changing a price never changes past orders.

---

## 8. Testing and verification status

Everything below was actually run in the development environment (Node 22.23, Linux,
Chromium via Playwright) unless it says otherwise.

### Automated tests: executed, all passing

`npm test` runs Node's built-in test runner over `test/*.test.js`. Each file starts its
own server on a random port with a throw-away `DATA_DIR`.

Result of the final run: **45 tests, 45 passed, 0 failed** (about 4 seconds).

| # | Required scenario | Where |
|---|---|---|
| 1 | Successful order creation | `orders.test.js` |
| 2 | Invalid mobile rejection, plus normalisation of valid formats | `orders.test.js`, `unit.test.js` |
| 3 | Invalid quantity rejection (0, negative, 0.25, 0.75, >20, text) | `orders.test.js`, `unit.test.js` |
| 4 | Unavailable product rejected; nothing written | `orders.test.js` |
| 5 | Server-side pricing; client prices ignored | `orders.test.js` |
| 6 | Multiple products in one order | `orders.test.js` |
| 7 | Unauthorised staff and admin access (no token, bogus token) | `auth.test.js` |
| 8 | Butcher/admin role separation | `auth.test.js` |
| 9 | Invalid status transitions, plus the full transition table | `status.test.js` |
| 10 | Product create and edit | `products.test.js` |
| 11 | Image validation: fake content, wrong extension/MIME, mismatch, corrupt, >5 MB, traversal name | `products.test.js` |
| 12 | Product deletion and image cleanup (shared image kept) | `products.test.js` |
| 13 | Order history preserved after edit and delete | `products.test.js` |
| 14 | Dashboard revenue (delivered only, IST today, pending separate) | `dashboard.test.js` |
| 15 | Tracking authorisation (forged, cross-order and bare order numbers fail) | `orders.test.js` |
| 16 | Duplicate submission, including simultaneous double tap | `orders.test.js` |

Also covered: login rate limiting, logout revocation, session expiry, cross-site Origin
blocking, security headers, malformed JSON and oversize bodies, required reasons,
terminal states, concurrent staff updates (exactly one wins), 25 simultaneous orders,
LIKE-wildcard escaping, pagination, IST date parsing, and config rejecting weak secrets.

**Mutation check:** to confirm the tests can fail, I deliberately broke the line-total
formula and let butchers use admin routes. 8 tests failed as expected; after restoring
the code all passed again.

### Manual browser checks (Playwright + Chromium): executed

Phone (390×844) and desktop (1024–1280 px):

- Storefront renders with no console errors and no horizontal overflow (phone).
- Add 0.5 kg turns into a stepper; totals correct; cart survives a reload.
- Keyboard: focus stays on "+" after adding (a bug found and fixed here); drawer traps
  focus, Escape closes it.
- Checkout: field errors shown and focused; valid order goes to the tracking page; cart cleared.
- **Lost response:** the server created the order, the browser connection was reset,
  and the client retried with the same key. The server answered 200 (replay), the
  customer landed on the same order, and the database held exactly one row.
- **Sold-out race:** the butcher switched an item off while it was in a customer's cart.
  The order was refused with a clear message, the cart line was flagged and checkout disabled.
- Butcher: wrong password refused; new order produced exactly one beep, a toast and a
  tab-title count; reloading the page did not re-announce it. Full workflow through to
  Delivered, with the customer tab updating by itself at each stage. Reject requires a reason.
- Stock toggles show on the storefront immediately ("Sold out today", button disabled).
- Admin: wrong (butcher) password refused; metrics correct (rejected order excluded from
  revenue); search and status filter; product create with photo preview, edit, delete with
  confirmation; deleted photo returns 404 from the server.

The whole journey was run again after the code-simplification pass, across all three
panels, with **zero page errors and zero console errors** (other than the intentional
401 and 409 responses).

Bugs found and fixed during these checks: "null" text on the tracking page; focus
landing on the remove button after Add; the reject dialog blocked by native validation;
**the name field's error message never showing** (an id mismatch); phone numbers typed
as `+91 98765 43210` being cut off by the input length limit; stale field errors; focus
lost after a stock toggle; request paths logged without `/api`; and default-blue links.

**Independent code review:** a separate review agent audited the code for
security and logic bugs. It found no critical, high or medium issues and confirmed the
guarantees in section 9. Its five low-severity findings were all fixed: tracking tokens
could reach the log through odd URL casing; the Origin check failed if `TRUST_PROXY` was
missing behind HTTPS (it now compares hosts, and the server warns at startup); a
malformed link hash could blank the page; a stale tracking poll could act after you
navigated away; and two simultaneous 401s could show two login screens. Regression tests
were added for the server-side fixes.

**Operational checks (executed):** SIGTERM shuts down gracefully; orders and photos
survive a restart; `npm run backup` produces one integrity-checked file plus photos; the
documented restore procedure was run into a fresh `DATA_DIR`, giving integrity ok,
the same counts and photos served; production mode refuses to start with example
secrets; the request log contained no tracking tokens, names or phone numbers.

### Not performed

- **No real deployment** to Render or a VPS was done from this environment. The guides
  above are complete but have not been executed end to end; follow the "Deploy and verify"
  steps on first deploy.
- Not tested on physical phones or on Safari/Firefox (Chromium only). iOS Safari
  autoplay rules for the beep are handled by the "Turn sound on" button but were not
  verified on a device.
- No load test beyond 25 concurrent orders. No external penetration test.
- Screen-reader testing was limited to checking roles, labels and focus programmatically.

---

## Production: hosting, storage, backups and receipts

### Do you need Docker or Kubernetes?

**Kubernetes: no.** It is built for fleets of services that need many copies running across
many machines. One shop's ordering site handles a few hundred orders a day on a single
small server with a lot of room to spare. Kubernetes would add cost (a managed cluster
starts at roughly $70 a month before any servers) and a lot of operational work. It would
also force the database onto networked storage, which is the one thing SQLite must not
use.

**Docker: optional, and useful on a VPS.** It packs the app and its exact Node version into
one image, so the server only needs Docker installed, and upgrades are just
`docker compose up -d --build`. On Render you don't need it: Render builds the Node app
directly.

### Where the data lives in production

Everything the shop owns is in one folder, `DATA_DIR`:

| What | File | Notes |
|---|---|---|
| Orders, items, status history, products, staff sessions | `DATA_DIR/chickit.db` (+ `-wal`, `-shm`) | SQLite in WAL mode |
| Product photos | `DATA_DIR/uploads/` | re-encoded WebP, random names |
| Receipts | none | generated from the database on each download |

That folder must be on a **persistent disk**: storage that survives restarts and
redeploys. Where that disk is depends on how you host:

| Hosting option | DATA_DIR | Persistent storage | Rough cost | Pick it when |
|---|---|---|---|---|
| **Render** web service + disk (section 6) | `/var/data` | Render persistent disk (daily snapshots by Render) | about $7 instance + $0.25/GB disk per month | you want no server to look after |
| **VPS + Docker Compose** (this section) | `/data` in the container | Docker named volume `chickit-data` on the VPS disk | $5-6 per month (Hetzner, DigitalOcean, Lightsail) | you want the lowest cost and full control |
| **VPS + PM2** (section 7) | `/var/lib/chickit` | the VPS disk | $5-6 per month | same as above, without Docker |

Do not use serverless or "ephemeral filesystem" hosts (Vercel, Netlify, the Render free
tier, Heroku dynos) for this app: their disks are wiped and every order would be lost.

**SQLite is the right database for this shop.** It handles thousands of writes a second
when there is a single app instance. It needs no separate database server and is backed
up by copying a file. Move to PostgreSQL only if you ever need **more than one app
instance**, for example several shops at high volume. Everything is stored as integers
(paise, half-kilograms, epoch ms), which makes that move a mechanical one.

### Backups: the part that actually protects the business

A persistent disk protects you against restarts, not against a dead server, a deleted
volume or a bad mistake. Keep a copy **off the server**:

1. **Continuous (recommended): Litestream to an S3 bucket.** On an AWS server without
   Docker, follow section 7, step 10. With Docker, fill in the `LITESTREAM_*` values in
   `.env` (AWS S3, or any S3-compatible storage) and run
   `docker compose --profile backup up -d`. Every change is streamed to the bucket within
   seconds, and you can restore to any point in the last 30 days (see
   `deploy/litestream.yml`).
2. **Nightly (any host): `npm run backup`.** This writes an integrity-checked copy of the
   database plus photos. With Docker:
   `docker compose exec app node scripts/backup.js /data/backups`. Copy the result off the
   server (for example with `rclone`).

Product photos are not streamed by Litestream; on a VPS `deploy/backup-offsite.sh`
copies them to the same bucket nightly, and the admin can re-upload them anyway.
`npm run verify-offsite` restores the latest copy into a temporary file and checks it. **Do a test restore once before launch.**

### Deploy with Docker Compose on a VPS

```bash
# Ubuntu 24.04 VPS, as a sudo user, after pointing your domain's A record at it
curl -fsSL https://get.docker.com | sudo sh
git clone <your repo> ~/chickit && cd ~/chickit
cp .env.example .env && nano .env      # NODE_ENV=production, passwords, secret, SHOP_*, LITESTREAM_*
docker compose --profile backup up -d --build
curl -s localhost:3000/health          # {"status":"ok"}
```

Then put HTTPS in front with Nginx, the firewall and Certbot exactly as in section 7, steps 6-8 (the
container listens on `127.0.0.1:3000`, the same as PM2). Upgrade with
`git pull && docker compose --profile backup up -d --build`; the volume keeps all data.

### Order receipts

Every order has a downloadable A4 PDF receipt:

| Who | Where | Copy |
|---|---|---|
| Customer | **Download receipt (PDF)** on the tracking page | customer copy: phone masked, no internal notes |
| Butcher | **Receipt** button on every order card (New, In progress, Done) | shop copy: full phone, delivery note, status history |
| Admin | **Receipt** column in the Orders table | shop copy |

The receipt shows the shop's name, address, phone, FSSAI number (and GSTIN if set),
the order number and date (IST), the delivery details, the items with rate and amount,
the delivery fee, the total, and the amount in words. Online orders show the payment status
(paid, refund in progress, refunded) with the Razorpay payment and refund IDs. A rejected or
cancelled order gets a banner with the reason: "full refund" if it was paid, otherwise
"nothing to pay". Receipts are generated on each download, so
they are always current and nothing is stored.

It is labelled an **order receipt**, not a tax invoice. If the shop is GST-registered and
needs tax invoices, ask your accountant which rates and fields apply before changing the
wording.

Known limitation: receipts use the built-in PDF font, which covers Latin text only. A name
or address typed in another script (for example Devanagari) prints as `?` on the PDF, but
shows correctly on every screen. Fix: embed a Noto font with the scripts your customers
use.

### Online payments (Razorpay)

Customers pay when they place the order. Cash and UPI on delivery are switched off
(`PAYMENT_METHODS=online`); add `cod` or `upi_on_delivery` back to that list any time.

How an order flows:

1. **Place order and pay** saves the order as *awaiting payment* and opens Razorpay
   Checkout for the total the server calculated (the browser never sets the amount).
2. The payment is confirmed by Razorpay's signed response in the browser **or** by the
   webhook, whichever comes first. The webhook covers customers who close the tab right
   after paying.
3. Only then does the order appear on the butcher's board, with the usual beep.
4. Closed Checkout without paying? The order page shows **Pay now**. Orders not paid within
   `PAYMENT_TIMEOUT_MINUTES` (default 30) are cancelled; a payment that arrives after that is
   refunded automatically.
5. **Reject** or **Cancel** on a paid order refunds it in full through Razorpay. If the refund
   fails (for example a low Razorpay balance) the admin Orders table shows **Retry refund**.

Unpaid orders never count in the dashboard or the customer stats.

**Setting up Razorpay**

1. Sign up at razorpay.com and finish KYC (PAN, bank account, business details). Until it
   is approved you can use **Test mode**.
2. Dashboard > Account & Settings > **API Keys**: generate keys. Put them in
   `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
3. Dashboard > **Webhooks** > Add: URL `https://<your-domain>/api/payments/razorpay/webhook`,
   a secret of your choice (put it in `RAZORPAY_WEBHOOK_SECRET`), events `payment.captured`,
   `order.paid`, `payment.failed`, `refund.processed`, `refund.failed`.
4. Dashboard > Account & Settings > **Payment capture**: automatic capture on (the default).
5. Test with a test-mode UPI ID or card from Razorpay's docs, including a reject to see the
   refund. Then switch to live keys (`rzp_live_...`) and add a live-mode webhook too.

Without keys in development the app uses a **payment simulator** (a "Test payment" dialog,
no money moves). Production refuses to start with the simulator.

Fees: 2% + 18% GST per payment (about 2.36%) after Razorpay's new-merchant offer. See
`PRICING.md`.

### Phone verification (OTP)

Verification is **off** by default (`OTP_REQUIRED=false`); everything below applies once
you switch it on. `OTP_REQUIRED=true` asks for a code on every order; `OTP_REQUIRED=cod`
only on orders paid on delivery (cash or UPI), which are the ones a fake number can
waste a delivery on, and keeps the messaging bill down.

At checkout the first tap on **Place order** sends a 6-digit code (on WhatsApp or by SMS)
to the number entered. The customer types it in (Android phones can fill it from the SMS), and the
order goes through. A verified number stays verified for 30 minutes in that browser tab,
so a second order soon after needs no new code. Orders and customer records note whether
the number was verified.

| Protection | Limit |
|---|---|
| Code lifetime | 5 minutes, works once |
| Wrong guesses | 5, then the code is locked |
| New code | at most every 30 s, 5 per number per hour |
| Per network | `OTP_RATE_LIMIT` codes per IP per 15 min (default 10) |
| Daily budget | `OTP_DAILY_LIMIT` codes per day in total (default 300); after that checkout asks people to call the shop |
| Storage | only an HMAC of each code and a SHA-256 of each verification token |

**Setting up WhatsApp codes** (`SMS_PROVIDER=whatsapp`, Meta's WhatsApp Cloud API). Meta
bills each authentication message (in India roughly 12-15 paise); `OTP_DAILY_LIMIT` caps
the daily spend.

1. At developers.facebook.com create an app (type Business) and add **WhatsApp**. Meta
   gives you a free **test number** that can message up to 5 phone numbers you add: enough
   to try the whole flow before paying anything.
2. In WhatsApp Manager > Message templates, create a template named `chickit_otp`, category
   **Authentication**, language English, with a **Copy code** button. Wait for approval.
3. Create a **System User** in Meta Business Settings, give it the app and the WhatsApp
   account, and generate a permanent token with `whatsapp_business_messaging`.
4. Set `SMS_PROVIDER=whatsapp`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` (from API
   Setup: the ID, not the number) and, if you named the template differently,
   `WHATSAPP_TEMPLATE`. Place a test order with your own phone.
5. To message real customers: add your own business number, finish Meta business
   verification and add a payment method in Meta Business Settings.

A number that is not on WhatsApp gets a clear message asking the customer to check it or
call the shop.

**Setting up SMS in India.** TRAI rules require every business SMS to come from a
registered sender ID with an approved template (DLT registration). MSG91 guides you
through this, and it is the default in `render.yaml`:

1. Create an MSG91 account and complete DLT registration with your business details
   (takes a few days; you need the shop's PAN/GST or trade licence).
2. Register a sender ID and an OTP template, for example
   `##OTP## is your Chickit verification code. It expires in 5 minutes. Do not share it.`
3. Create the OTP template in MSG91 with that DLT template. Copy the **template ID** and
   your **auth key** into `MSG91_TEMPLATE_ID` and `MSG91_AUTH_KEY`, and set
   `SMS_PROVIDER=msg91`.
4. Place a test order with your own phone.

Twilio works too (`SMS_PROVIDER=twilio`), but Indian numbers still need the same DLT
registration on Twilio's side. SMS costs roughly Rs 0.15-0.25 each in India.

In development, `SMS_PROVIDER=console` sends nothing: the code is shown on the checkout
screen and in the server log. The server refuses to start in production with that
setting while `OTP_REQUIRED=true`.

### Cash on delivery and its limit

`PAYMENT_METHODS=online,cod` offers cash on delivery next to online payment
(`upi_on_delivery` adds paying the rider by UPI). Orders above `COD_MAX_ORDER` rupees
(default 1000, `0` for no limit) must be paid online: checkout greys out the
pay-on-delivery options with the reason, and the server refuses such orders as well
(`PAY_ONLINE_REQUIRED`). The limit is ignored if online payment is not offered.

### Map pin at checkout

Customers can tap **Pin your door on the map**. A map opens, **Find my location** brings it close to them, and they move the map until the
fixed pin sits on their door, then confirm. The rider's **Directions** button opens Google
Maps to that exact spot. The pin is optional, is deleted when the order closes, and a
pin set while zoomed far out is refused (the map zooms in first).

- **Google Maps** (when `GOOGLE_MAPS_KEY` is set): satellite view with road names, so
  customers can pick out their own roof. It runs in its own page, `/map-pick`, inside an
  iframe, because Google's script needs a looser Content-Security-Policy than the shop
  (`'unsafe-eval'`, inline styles, many Google hosts). The storefront, staff panels and
  payment step keep the strict policy. If Google refuses the key or does not load, the
  map falls back to OpenStreetMap on its own.
- **OpenStreetMap** (no key, free): Leaflet with OpenStreetMap tiles.
- `SHOP_LAT` / `SHOP_LNG` set where the map opens when the phone can't find the customer.
- Leaflet is served from `public/vendor/leaflet/` (no third-party script). Map pictures
  come from `tile.openstreetmap.org`, which is allowed in the Content-Security-Policy.
- **Setting up the Google key without surprise bills.** Google Cloud needs a billing
  account, but the Maps JavaScript API includes 10,000 free map loads a month, and a
  map load happens only when a customer opens the pin map. In Google Cloud: enable
  **Maps JavaScript API**; create an API key restricted to **Websites** (your domain
  with `/*`, plus `http://localhost:3000/*` for testing) and to that one API; then in
  APIs & Services > Maps JavaScript API > Quotas set **Map loads per day** to 300. That
  stays under the free 10,000 a month, so the bill stays at zero.
- OpenStreetMap's free tiles are fine for a small shop. Their tile policy asks heavy users
  to move to a paid tile provider; swapping is one URL in `public/js/mappin.js` (plus
  the CSP entry in `src/middleware/security.js`).

### Delivery zones and rider trips

A zone is an area one rider can cover in a single trip. Draw zones on the map in
**Admin > Zones**: tap each corner of the area in order, drag a corner to move it,
then give the zone a name and a colour. Existing zones show on the same map, so a
new one can be drawn right up to its neighbours.

- **Checkout:** customers never choose a zone. Once any zone is switched on, pinning
  the door on the map is required, and the pin decides the zone. The checkout map
  shades the delivery area, and a pin outside every zone is refused with "Sorry, we
  don't deliver to this spot yet" and the shop phone. The server checks this again
  when the order is placed. Where zones overlap, the smaller zone gets the order.
  With no zones, checkout works as before and the pin stays optional.
- **Butcher board:** each order shows its zone tag, so bags for one zone go together.
- **Rider panel:** ready orders are grouped by zone, busiest first. One tap takes the
  zone's longest-waiting orders, up to **Orders per trip** (Admin > Zones, 1 to 5,
  default 3). A rider can never carry more than that. Stops are listed nearest first
  from the shop (`SHOP_LAT`/`SHOP_LNG`) using the door pins. "Route for all stops in
  Google Maps" opens one route through every stop. It is a plain link, so it needs no
  Google key. Each stop still needs the customer's 4-digit code.
- **Riders by zone:** in Admin > Riders, **Change** under Zones picks the zones a rider
  covers. They then see, get alerts for and can take only those zones' orders (the
  server refuses any other). A rider with no zones ticked covers every zone. When
  nobody covering a zone is on duty, its orders go to on-duty riders of the zones that
  touch it on the map (within 150 m counts as touching), marked "Next to your zone". If
  those riders are off duty too, every on-duty rider sees the orders, so none wait.
- **Numbers:** Admin > Zones shows orders, deliveries, sales and average delivery time
  per zone; Admin > Riders shows trips and orders per trip.


### Thank-you page (`/order-confirmed`)

Opens once per order, when it is placed: at once for pay on delivery, after the payment arrives for online orders.
It is the page to give Google Ads as the "purchase" page. It shows the order and never changes it. The address turns
into the order's tracking link straight away, so a refresh does not count a second sale; anyone who opens it without
a new order gets the shop. The code is in `public/js/lib.js` (`openThankYou`, `takeThankYou`).

### Pages for search engines

`/chicken`, `/mutton`, `/fish`, `/rate-today` and one page per cut (`/cuts/<id>-<name>`) are built from the live
products and prices, so they never need updating by hand. A meat with no products has no page. The local names,
uses and cooking tips are in `src/cuts/guide.js`; `src/seo.js` makes `robots.txt`, `sitemap.xml` and the shop's
structured data. Keep `/api/products`, `/api/config` and `/uploads/` open in `robots.txt`: Google needs them to
see the counter.

### Policy pages

Five pages are served by the server itself, so they work without JavaScript and
Razorpay's website review can read them: `/refunds`, `/delivery`, `/privacy`, `/terms`
and `/contact`. They are linked from the storefront footer, the checkout ("By placing an
order you agree...") and the tracking page.

The shop's details come from `.env` (`SHOP_LEGAL_NAME`, `SHOP_ADDRESS`, `SHOP_PHONE`,
`SHOP_EMAIL`, `SHOP_FSSAI`, `GRIEVANCE_OFFICER`, `DELIVERY_AREA`, `SHOP_HOURS`,
`POLICIES_UPDATED`); a row is left out while its value is empty. The wording lives in
`src/policies/pages.js` and describes how the app actually behaves (automatic full
refunds, the delivery code, opt-in offers, the map pin being deleted when an order
closes), so change it there if you change those rules. Restart the server after editing
`.env` or the wording. The text is a careful starting point, not legal advice.

### Customer records and targeted ads

Every order is linked to a **customer** (one per phone number). The admin panel's
**Customers** tab shows each customer's order count, spend (delivered orders), first and
last order, whether the phone was verified, and **what they bought** (each product with
total kilograms). You can filter by product bought, number of orders, recency (for
example "no order for 30+ days" for win-back ads) and opt-in status.

**Consent comes first.** Using personal data for advertising needs the person's consent
under India's Digital Personal Data Protection Act, 2023. Ad platforms also require it
for customer-list audiences, and the DPDP Rules set out how consent must be recorded
and withdrawn. The app is built for this:

- Checkout has an **opt-in box, unticked by default**: "Send me offers and new arrivals
  by SMS or WhatsApp".
- Customers can **stop offers** at any time on their order page. The admin can record a
  withdrawal made by phone. The admin can never opt someone in.
- Every grant and withdrawal is kept in `consent_events` (when, and from where) as proof.
- **Every export includes only customers who opted in**, whatever filters are chosen.
  This is enforced on the server.

**Erasing a customer's details.** If a customer asks for their personal data to be
deleted (their right under the DPDP Act, promised in the privacy notice), use **Erase
details** on their row in the Customers tab. It removes their name, phone number,
addresses, landmarks, PIN codes, notes and map pins from the customer record and every
one of their orders, deletes their SMS-code records and stops offers. What each order
contained and what was paid or refunded stays, because tax law requires sales records;
receipts then show "Erased customer". It is refused while they have an open order, and
cannot be undone. Backups keep the old details until they rotate out (about 30 days).
Razorpay keeps its own copy of payment details under its own policy.

Exports (Customers tab, using the current filters):

| Button | Use it for | Columns |
|---|---|---|
| Export for Meta ads | Facebook/Instagram Custom Audience (Ads Manager > Audiences > Custom Audience > Customer list) | `phone, fn, ln, zip, country` |
| Export for Google Ads | Customer Match (Tools > Audience manager > Customer list) | `Phone` |
| Export full list (Excel) | your own SMS/WhatsApp campaigns and analysis | name, phone, verified, orders, spend, dates, products bought |

Meta and Google hash the phone numbers in your browser before uploading. Their
customer-list audiences only run above a minimum matched size (check each platform's help
for the current numbers), so a new shop needs to build its list for a while first. Treat exported files as
confidential: delete them after uploading.

Typical segments: "Bought boneless" for a new boneless cut, "No order for 30+ days" for a
come-back offer, "3 or more orders" for a loyalty offer, or all opted-in customers as a
seed for a Meta lookalike audience.

---

## 9. Security and production-readiness checklist

- [x] Passwords only from environment variables; separate butcher and admin passwords; must differ
- [x] Server refuses to start with short or example secrets in production
- [x] Constant-time password comparison (HMAC then `timingSafeEqual`)
- [x] 256-bit random session tokens; only SHA-256 hashes stored; expiry (default 12 h); server-side logout
- [x] Role check on every staff and admin route; butcher cannot reach admin APIs (tested)
- [x] Login rate limit (10 failures per 15 min per IP); order rate limit; tracking rate limit
- [x] `TRUST_PROXY` so rate limits see real client IPs behind Render or Nginx
- [x] Every field validated server-side with length limits; Indian mobile; 0.5 kg steps; whitelisted payment methods and statuses
- [x] Parameterised SQL everywhere; LIKE wildcards escaped
- [x] Prices, names and availability always from the DB; totals recomputed; snapshots in `order_items`
- [x] Order and items in one IMMEDIATE transaction; idempotency keys; compare-and-set status changes
- [x] Unguessable HMAC tracking links; tracking responses mask the phone number and use `no-store`
- [x] Uploads: 5 MB limit, extension, MIME and signature checks, decode and re-encode (EXIF/GPS stripped), random names, path-confined serving with `nosniff`
- [x] Helmet with strict CSP (`script-src 'self'` plus Razorpay Checkout only, no inline script), `frame-ancestors 'none'`, HSTS in production, `strict-origin-when-cross-origin` referrer
- [x] Online payments: server-set amounts, Checkout and webhook signatures verified (HMAC-SHA256, constant time), idempotent confirmation, amount check, automatic refunds on reject/cancel and late payments
- [x] No CORS by default; Origin check on unsafe methods; bearer tokens (not cookies) prevent CSRF
- [x] DOM built with `textContent` only; no `innerHTML` with data
- [x] 20 KB JSON body limit; generic 500 messages; structured JSON logs without customer data or tracking tokens
- [x] `/health` endpoint; graceful shutdown on SIGTERM/SIGINT; WAL mode; integrity-checked backups
- [x] `.env`, data and backups git-ignored
- [x] Downloadable PDF receipts: customer copy behind the signed tracking link, shop copy behind staff login, rendered on demand (nothing stored)
- [x] Container image (non-root, health check, data in a volume) and optional continuous off-site replication (Litestream)
- [x] Optional phone verification by SMS code (off by default; hashed codes, attempt/resend/hourly/daily limits)
- [x] Customer records with opt-in marketing consent, withdrawal on the order page, consent audit log, consent-only exports
- [x] Right to erasure: admin erases a customer's personal data on request, keeping sales records; refused while an order is open
- [ ] **Before launch:** finish Razorpay KYC, set live keys and the webhook, and place and refund one real ₹1 order
- [ ] **If you switch on SMS verification:** complete DLT registration, set `SMS_PROVIDER=msg91` with your auth key and template, and test with your own phone
- [x] Policy pages (`/refunds`, `/delivery`, `/privacy`, `/terms`, `/contact`), server-rendered, linked from the footer, checkout and tracking page; map pin deleted when an order closes
- [ ] **Before launch:** fill in `SHOP_LEGAL_NAME`, `SHOP_EMAIL` and `GRIEVANCE_OFFICER` (the server warns in production while policy details are missing) and read every policy page once
- [ ] **Before launch:** set strong unique passwords and secret, set `SHOP_PHONE`, `SHOP_ADDRESS` and `SHOP_FSSAI`, replace placeholder photos, set real prices
- [x] Off-server backups for the VPS: Litestream streams the database to S3, nightly photo copy, `npm run verify-offsite` restore check
- [ ] **Before launch:** create the S3 bucket, finish section 7 step 10, and run `npm run verify-offsite` once
- [ ] **Before launch:** buy a domain, serve only over HTTPS, add an uptime monitor on `/health`

---

## 10. Recommended future improvements

The code is organised so these can be added without rewrites:

- **Customer OTP login and order history:** add a `customers` table keyed by phone and link
  `orders.customer_id`; checkout validation and tracking stay as they are.
- **Partial refunds:** for a missing item, refund part of the payment from the admin panel
  (Razorpay's refund API takes an `amount`).
- **Multiple butchers and area routing:** add `shops` and `shop_id` on products, orders and
  sessions; scope every staff query by the session's shop.
- **Rider app and live delivery tracking:** add a `rider` role in `sessions.js` and
  `requireRole`, with a rider view of `ready` and `out_for_delivery` orders.
- **Coupons and offers:** apply discounts inside the order transaction and snapshot them on the order.
- **Daily sales analytics and CSV export:** extend `dashboard()` with per-day and per-product aggregates.
- **Inventory by weight** (instead of the daily on/off flag): add `stock_half_kg` and decrement it inside the order transaction.
- **Operations:** push notifications (Web Push) for the butcher, uptime monitoring on
  `/health`, automatic off-site backups to object storage, and PostgreSQL if you ever need
  more than one app instance.

---

Font: Archivo by Omnibus-Type, SIL Open Font License (`public/fonts/OFL-LICENSE.txt`).
