# Chickit: running costs and hosting options

What it costs to run Chickit as a live shop: taking orders, verifying phone numbers by
SMS, preparing and delivering orders, and producing receipts. It compares the current
setup, Supabase, and student offers.

> Prices were researched in December 2026. Several come from third-party guides rather
> than the providers' own pages, and they change. Check each provider's pricing page
> before paying. Dollar amounts are converted at ₹88 per US$, so expect small
> differences, plus a foreign-exchange fee on cards charged in dollars.

---

## 1. Summary

| Option | One-time | Every month (20 to 100 orders a day) | Use it for |
|---|---|---|---|
| **Paid VPS (current app)** | ₹6,700 | **₹870 to ₹1,730** | the live shop: cheapest |
| **Render (current app)** | ₹6,700 | **₹980 to ₹1,840** | the live shop: no server to look after |
| **Supabase Pro + Render** | ₹6,700 | **₹3,150 to ₹4,010** | a mobile app, several shops, or a team that wants a data dashboard |
| **Azure for Students** | ₹0 | ₹0 | **development and testing only, not the live shop** (section 4) |

The one-time cost is DLT registration for SMS (₹5,900) plus a year of a `.in` domain
(about ₹800). SMS is the cost that grows with orders.

**Recommendation:** run the live shop on a paid VPS or Render, billed to the shop, from
the first real order. Use Azure for Students for a free test copy of the site. Consider
Supabase only if you need what it adds (section 5).

---

## 2. Monthly breakdown

### Assumptions

| Item | Assumption |
|---|---|
| Month | 30 days |
| SMS per order | 1.2 (some customers ask for a second code; a verified number needs no new code for 30 minutes) |
| SMS price | ₹0.30 including GST (MSG91 lists about ₹0.18-0.25 + 18% GST) |
| Domain | `.in` at about ₹800 a year, shown as ₹67 a month |
| DLT sender ID | about ₹590 a year (some operators charge it, some don't), shown as ₹50 a month |
| Exchange rate | ₹88 per US$ |

### Recurring costs per month, by plan

**Paid VPS** (e.g. a $6/month server with 1 GB RAM, running Docker or PM2):

| Item | 20 orders/day | 50 orders/day | 100 orders/day |
|---|---|---|---|
| Orders per month | 600 | 1,500 | 3,000 |
| Server ($6) | ₹530 | ₹530 | ₹530 |
| SMS (720 / 1,800 / 3,600) | ₹220 | ₹540 | ₹1,080 |
| Domain | ₹67 | ₹67 | ₹67 |
| DLT sender ID | ₹50 | ₹50 | ₹50 |
| HTTPS, backups (R2 free tier), uptime alerts | ₹0 | ₹0 | ₹0 |
| **Total per month** | **₹867** | **₹1,187** | **₹1,727** |
| **Software cost per order** | **₹1.45** | **₹0.79** | **₹0.58** |

**Render** (Starter instance $7 + 1 GB disk $0.25; no server to maintain):

| Item | 20 orders/day | 50 orders/day | 100 orders/day |
|---|---|---|---|
| Hosting ($7.25) | ₹640 | ₹640 | ₹640 |
| SMS | ₹220 | ₹540 | ₹1,080 |
| Domain | ₹67 | ₹67 | ₹67 |
| DLT sender ID | ₹50 | ₹50 | ₹50 |
| **Total per month** | **₹977** | **₹1,297** | **₹1,837** |
| **Software cost per order** | **₹1.63** | **₹0.86** | **₹0.61** |

**Supabase Pro + Render** (Supabase holds the data, Render runs the app without a disk):

| Item | 20 orders/day | 50 orders/day | 100 orders/day |
|---|---|---|---|
| Supabase Pro ($25) | ₹2,200 | ₹2,200 | ₹2,200 |
| Render Starter ($7) | ₹616 | ₹616 | ₹616 |
| SMS | ₹220 | ₹540 | ₹1,080 |
| Domain | ₹67 | ₹67 | ₹67 |
| DLT sender ID | ₹50 | ₹50 | ₹50 |
| **Total per month** | **₹3,153** | **₹3,473** | **₹4,013** |
| **Software cost per order** | **₹5.26** | **₹2.32** | **₹1.34** |

### Launch month

Add these one-time costs to the first month:

| Item | Cost |
|---|---|
| DLT registration (₹5,000 + 18% GST) | ₹5,900 |
| `.in` domain, first year paid upfront (replaces the ₹67/month line for that year) | ₹800 |
| **Launch extras** | **₹6,700** |

So the first month on Render at 50 orders a day is about ₹1,297 - ₹67 + ₹6,700 =
**₹7,930**, and each month after that about ₹1,300.

### First-year and later totals (50 orders a day)

| Plan | Year 1 (12 months + launch extras) | Each later year |
|---|---|---|
| Paid VPS | about **₹20,100** | about **₹14,200** |
| Render | about **₹21,500** | about **₹15,600** |
| Supabase Pro + Render | about **₹47,600** | about **₹41,700** |

Year 1 = 12 × the monthly total, plus ₹5,900 DLT. The domain is already counted in the
monthly figures.

---

## 3. What every option needs

| Item | Cost | Notes |
|---|---|---|
| **DLT registration** (TRAI) | **about ₹5,900 once**; possibly about ₹590 a year per sender ID | Registered by the shop as a business (PAN, GST or trade licence). One registration covers Jio, Airtel, Vi and BSNL. Takes a few days. |
| **OTP SMS** (MSG91) | **about ₹0.18-0.25 per SMS + 18% GST** | Cheaper at higher volume. Twilio is about ₹0.45 per SMS in India. |
| HTTPS certificate | ₹0 | Let's Encrypt |
| Off-site backups | ₹0 | Cloudflare R2 free tier (10 GB) with Litestream |
| Uptime alerts | ₹0 | e.g. UptimeRobot free plan on `/health` |
| Payments | ₹0 | Cash or UPI on delivery; UPI payments to merchants have no fee |
| Receipts, tracking, butcher and admin panels | ₹0 | Built into the app |
| Domain | `.in` about ₹600-900 a year | `.me` is free for a year with the GitHub Student Pack |

The app caps codes at `OTP_DAILY_LIMIT` (default 300 a day), so abuse cannot run up the
SMS bill.

---

## 4. Student offers

### Can Azure for Students host the live shop? No.

Microsoft limits Azure for Students to learning and non-commercial work:

- Microsoft's Azure for Students FAQ describes the offer as covering **education,
  non-commercial research, and designing, developing, testing and demonstrating
  software**.
- Answers on Microsoft Q&A say the $100 credit **should not be used for commercial
  production**, and recommend moving to a Pay-As-You-Go subscription, under personal or
  business control, before a commercial release.
- The older Azure for Students Starter offer states production workloads must run on a
  different Azure subscription.

A shop taking paid orders and storing customers' phone numbers and addresses is
commercial production. Running it on Azure for Students would break the offer terms. The
subscription could be disabled, taking the site and customer data with it. The credit
also stops when it runs out, after 12 months, or when you are no longer a full-time
student.

The FAQ is the most authoritative source here; some of the Q&A answers are community
posts. Read the current offer terms on Microsoft's site before relying on any
interpretation.

### What students can use

| Offer | Allowed use for Chickit | Notes |
|---|---|---|
| **Azure for Students**: $100 credit for 12 months, no card, plus a free small Linux VM (B1s, 750 hours a month) | A **test copy** of the site: try changes, demo to the shop owner, train the butcher | Not for real customers or real orders |
| **Heroku** (GitHub Student Pack): $13/month credit; card required | Not suitable | Heroku wipes local files on restart, so the SQLite database would be lost; using it means a rewrite to Heroku Postgres |
| **DigitalOcean** (GitHub Student Pack) | Unclear | One source says the student credit has ended; not confirmed |
| **Namecheap** (GitHub Student Pack): free `.me` domain for 1 year | Check its terms before using it for the shop | A `.in` domain bought by the shop is simpler and looks more local |

### Monthly cost of the free test copy

| Item | Cost per month |
|---|---|
| Azure B1s VM | ₹0 (free allowance; the $100 credit covers small extras such as a public IP) |
| SMS | ₹0 (keep `SMS_PROVIDER=console`, so codes show on screen) |
| Domain | ₹0 (use the VM's address, or a free subdomain) |
| **Total** | **₹0** |

---

## 5. Supabase

### Can Supabase do the job?

| Need | Supabase fit | Notes |
|---|---|---|
| OTP by SMS | Yes, with one workaround | Built-in SMS providers are Twilio, MessageBird, Textlocal and Vonage, not MSG91. For India, Supabase's **Send SMS hook** passes each code to MSG91; Supabase's docs give MSG91 as the example. |
| Customer and order data | Yes | Hosted Postgres |
| Products and photos | Yes | Database rows plus Supabase Storage |
| Data in India | Yes | Choose the Mumbai region |

Supabase does **not** remove DLT registration or SMS charges: you still register with
TRAI and pay MSG91 for every SMS.

### Plans

| Plan | Price | Limits | For a live shop? |
|---|---|---|---|
| Free | $0 | 500 MB database, 1 GB file storage, 5 GB egress (data downloaded), 50,000 monthly active users | **No.** Projects pause after a week of low activity, and there are no automatic backups. Fine for experiments. |
| **Pro** | **$25/month** (about ₹2,200) | 8 GB database, 100 GB file storage, 250 GB egress, 100,000 monthly active users, daily backups kept 7 days, small server included | **Yes** |

**Expected usage on Pro.** At 100 orders a day, a year of orders, customers and history
is roughly 100-150 MB, against 8 GB allowed. Product photos take a few MB. Every customer
who signs in by OTP counts as a monthly active user; even 5,000 a month is far below
100,000. The bill stays at $25 unless volumes grow many times larger. The monthly
breakdown is in section 2.

### What moving to Supabase involves

- **Database code:** every query, transaction and migration rewritten from SQLite to
  Postgres, plus the 69 automated tests.
- **OTP:** the built-in OTP flow replaced by Supabase phone sign-in; the server checks
  the Supabase session at checkout.
- **Security:** if the website ever reads Supabase directly, Row Level Security rules are
  essential or the customer list is exposed. The safer design keeps all access through
  the server, using a secret key held only on the server.

**What you gain:** managed backups, a web dashboard for the data, an easy path to a
mobile app or several shops, and sign-in sessions handled for you.

**When it is worth it:** a customer mobile app, more than one shop, or a team that wants
a data dashboard. For one shop with a website, the current app already does OTP,
customer records and products for about a third of the monthly cost.

---

## 6. Costs outside the software

- **Delivery:** a rider's pay or petrol. The app tracks deliveries but does not
  replace the rider.
- **Butcher panel:** a phone or tablet at the counter, kept online.
- **Online payment fees (Razorpay):** the shop now takes online payment only. Razorpay's
  standard rate is 2% per payment plus 18% GST on that fee, so about **2.36% of sales**.
  Razorpay runs offers for new merchants (zero fee for the first months or first lakhs of
  sales). Check razorpay.com/pricing for the current terms before you budget. Refunds on
  rejected orders cost nothing extra, but the original fee is not returned. No setup or
  monthly fee.

  | Orders a month | Average order | Sales | Fee at 2.36% |
  |---|---|---|---|
  | 300 (10 a day) | ₹500 | ₹1,50,000 | ₹3,540 |
  | 600 (20 a day) | ₹500 | ₹3,00,000 | ₹7,080 |
  | 1,500 (50 a day) | ₹500 | ₹7,50,000 | ₹17,700 |

  The fee comes out of each payment, so it is not a bill you pay in advance. Price it into
  your per-kg rates or the delivery fee.
- **SMS verification:** switched off, so ₹0. Switching it back on costs DLT registration
  (about ₹5,900 once) plus about ₹0.20–0.25 + GST per SMS.
- **Advertising:** budget for Meta or Google ads is separate. Their customer-list
  audiences only run above a minimum matched size, so the opted-in list has to grow first.

---

## Sources

**Azure for Students: commercial use**
- [Azure for Students FAQ (Microsoft)](https://azure.microsoft.com/en-in/free/free-account-students-faq/)
- [Azure Education Hub FAQ (Microsoft Learn)](https://learn.microsoft.com/en-us/azure/education-hub/faq)
- [Azure for College Students: offer details MS-AZR-0170P](https://azure.microsoft.com/en-in/pricing/offers/ms-azr-0170p)
- [Azure for Students Starter offer MS-AZR-0144P](https://azure.microsoft.com/en-us/pricing/offers/ms-azr-0144p)
- [Commercial use of the Azure for Students $100 credit (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/6048475/commercial-use-of-azure-for-students-100-credit-fo)
- [Using Azure Education with the free account and $100 credit (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/6059100/using-microsoft-azure-education-with-my-free-accou)
- [Usage scope for Azure for Students software (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/6002424/usage-scope-for-azure-for-students-software-window)
- [Microsoft for Startups eligibility for a student project (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/5970870/microsoft-for-startups-eligibility-for-student-pro)

**Student offers**
- [Azure for Students (official)](https://azure.microsoft.com/en-us/free/students)
- [Azure student subscription question (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/1024119/azure-student-subscription-question)
- [Azure free tier (Microsoft Q&A)](https://learn.microsoft.com/en-us/answers/questions/1191439/azure-free-tier)
- [Azure for Students 2026: credits and eligibility](https://creditforstartups.com/students/azure-for-students)
- [GitHub Student Developer Pack (official)](https://education.github.com/pack)
- [GitHub Student Developer Pack 2026 guide (Masai School)](https://www.masaischool.com/resources/github-student-developer-pack-guide)
- [GitHub Student Developer Pack 2026: every benefit (PerkStack)](https://perkstack.co/blog/github-student-pack-guide)
- [GitHub Student Developer Pack benefits: full list 2026](https://digitavision.com/blog/github-student-developer-pack-benefits/)
- [Heroku for GitHub Students](https://heroku.com/github-students)
- [How the Heroku for GitHub Students program works](https://help.heroku.com/Z3RHNRHD/how-does-the-github-student-developer-pack-work)
- [Re-applying to Heroku for GitHub Students](https://help.heroku.com/MRYM0JZB/can-i-apply-to-the-heroku-for-github-students-program-after-my-credits-expire)

**Supabase**
- [Supabase pricing (official)](https://supabase.com/pricing.md)
- [Supabase docs: Send SMS hook](https://supabase.com/docs/guides/auth/auth-hooks/send-sms-hook)
- [Supabase docs: project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
- [Supabase changelog: paused Free projects restorable for 90 days](https://supabase.com/changelog/27497-paused-free-plan-projects-are-restorable-for-90-days)
- [Supabase billing FAQ](https://supabase.com/docs/guides/platform/billing-faq)
- [Supabase pricing: Free, Pro from $25, Team from $599 (fastero)](https://fastero.com/blog/supabase-pricing)
- [Supabase pricing 2026 guide (jetadmin)](https://www.jetadmin.io/blog/supabase-pricing-2026-guide-to-plans-limits-and-real-world-costs/)
- [Supabase pricing: free tier limits, Pro costs and egress (activepieces)](https://www.activepieces.com/blog/supabase-pricing-free-tier-limits-pro-costs-egress)
- [SMS and WhatsApp sign-in codes for Supabase with MSG91 (DEV)](https://dev.to/aravind-govindhasamy/sms-and-whatsapp-sign-in-codes-for-supabase-with-msg91-1kop)
- [Using the Supabase SMS hook in India (DEV)](https://dev.to/acetrondi/using-supabase-sms-hook-to-send-custom-authentication-messages-in-india-4nj7)

**SMS and DLT**
- [DLT registration for SMS in India: 2026 guide (QuickAuth)](https://quickauth.in/blog/dlt-registration-guide-india)
- [DLT registration: process, fees and time (Ojiva)](https://www.ojiva.ai/blogs/dlt-registration-bulk-sms-india/)
- [Bulk SMS cost in India 2026: DLT fees (Techto Networks)](https://www.techtonetworks.com/post/bulk-sms-cost-india)
- [DLT registration charges in India (Metareach)](https://metareachmarketing.com/dlt-registration-cost-india.php)
- [What does an SMS OTP cost in India? (productgrowth.in)](https://productgrowth.in/numbers/sms-otp-cost-india/)
- [MSG91 vs Twilio vs Kaleyra for Indian teams](https://productgrowth.in/tools/compare/msg91-vs-twilio-vs-kaleyra/)
- [SMS OTP pricing in India (Message Central)](https://www.messagecentral.com/en-in/blog/sms-otp-pricing-india)
- [MSG91 pricing (G2)](https://www.g2.com/products/msg91/pricing)
- [MSG91 OTP widget pricing](https://web.msg91.com/us/pricing/otpwidget)
