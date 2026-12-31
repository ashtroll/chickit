'use strict';
/**
 * Wording of the shop's policy pages. Edit the text here; the layout lives in
 * index.js and the shop's own details come from .env (see .env.example).
 *
 * The pages describe how the app really works (automatic full refunds,
 * delivery codes, opt-in offers, the map pin being deleted when an order
 * closes). If you change that behaviour, change the wording here too.
 *
 * Laws the wording is written against (India):
 *  - Consumer Protection Act 2019 and the Consumer Protection (E-Commerce)
 *    Rules 2020: seller identity, contact details, grievance officer
 *    (acknowledge within 48 hours, resolve within one month), refund,
 *    cancellation and delivery terms shown before purchase.
 *  - Digital Personal Data Protection Act 2023 and the DPDP Rules 2025:
 *    a plain notice of what is collected and why, how to withdraw consent,
 *    the rights to access, correct and erase, and the Data Protection Board.
 *  - FSSAI: the licence or registration number is shown to customers.
 * This is a careful starting point, not legal advice.
 */
const { html } = require('./html');

/** Matches the retention promise below; also printed in the README. */
const RECORD_YEARS = 8;
/** How long after delivery a quality problem can be reported. */
const QUALITY_REPORT_HOURS = 2;

function telHref(phone) {
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return `tel:${digits}`;
  return `tel:${digits.length === 10 ? `+91${digits}` : digits}`;
}

function facts(config) {
  const name = config.shopName;
  const phone = config.shopPhone ? html`<a href="${telHref(config.shopPhone)}">${config.shopPhone}</a>` : null;
  const email = config.shopEmail ? html`<a href="mailto:${config.shopEmail}">${config.shopEmail}</a>` : null;
  return {
    name,
    legal: config.shopLegalName || name,
    phone,
    email,
    // "call 98… or email …" with whatever is configured.
    reach: phone && email ? html`call ${phone} or email ${email}` : phone ? html`call ${phone}` : email ? html`email ${email}` : html`contact the shop`,
    fee: config.deliveryFeeRupees ? `₹${config.deliveryFeeRupees}` : null,
    // Which outside services actually see data, so the policy names the real ones.
    codeBy: config.smsProvider === 'whatsapp' ? 'on WhatsApp' : 'by SMS',
    whatsapp: config.smsProvider === 'whatsapp',
    googleMap: Boolean(config.googleMapsKey),
  };
}

/** One row of a two-column fact list. Rows with no value are left out. */
const row = (label, value) => (value ? html`<div><dt>${label}</dt><dd>${value}</dd></div>` : null);

const PAGES = [
  {
    slug: 'refunds',
    nav: 'Refunds and cancellations',
    title: 'Refunds and cancellations',
    description: (c) => `When ${c.shopName} refunds an order, how to cancel, and what to do if something is wrong with your order.`,
    short: (c, f) => [
      html`If we can't deliver your order, you get a <strong>full refund automatically</strong>. You don't need to ask.`,
      html`To cancel, ${f.reach} <strong>before we start cutting</strong>. You get a full refund.`,
      html`Something wrong with your order? Tell us within <strong>${QUALITY_REPORT_HOURS} hours of delivery</strong>, with a photo, and we'll replace it or refund you.`,
      html`Refunds go back to the UPI, card or bank account you paid from. Banks usually take <strong>5 to 7 working days</strong> to show them.`,
    ],
    body: (c, f) => html`
      <section aria-labelledby="cancel">
        <h2 id="cancel">Cancelling an order</h2>
        <p>Your order page shows where your order is. To cancel, ${f.reach} and give your order number.</p>
        <ul>
          <li><strong>While the order page says "Order placed"</strong>, we haven't started on it. We cancel it and refund you in full.</li>
          <li><strong>Once it says "Being cut fresh"</strong>, your order has been cleaned and cut for you and can't go back on the counter. We may not be able to cancel at this stage. If we do cancel, the refund is still in full.</li>
          <li><strong>Once it is out for delivery or delivered</strong>, it can't be cancelled.</li>
        </ul>
        <p>You can't cancel from the website yet, so please call: it's also the fastest way to reach the butcher before cutting starts.</p>
      </section>

      <section aria-labelledby="we-cancel">
        <h2 id="we-cancel">When we cancel</h2>
        <p>We may decline or cancel an order, for example if a cut has run out, your address is outside our delivery area, or the rider can't reach you at the door after we have tried to call you. Whenever we decline or cancel a paid order, the full amount is refunded automatically, the moment it is cancelled.</p>
      </section>

      <section aria-labelledby="quality">
        <h2 id="quality">If something is wrong with your order</h2>
        <p>For food safety we can't take back raw meat or fish once it has been delivered. But if your order is short in weight, has the wrong cut, is missing an item, or isn't fresh, we'll put it right.</p>
        <ol>
          <li>Within ${QUALITY_REPORT_HOURS} hours of delivery, ${f.reach}.</li>
          <li>Tell us your order number and what is wrong, and send a photo of the meat or fish and its packaging if we ask for one.</li>
          <li>Keep it refrigerated until we've agreed what to do.</li>
        </ol>
        <p>Depending on the problem, we send a replacement or refund the affected item or the whole order. We'll tell you which on the call, and refunds are started the same day.</p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how">How refunds are paid</h2>
        <ul>
          <li>Refunds go back to the same UPI account, card or bank account you paid from, through our payment partner Razorpay. We can't refund in cash or to a different account.</li>
          <li>We start the refund straight away. Banks and card issuers usually take 5 to 7 working days to show it in your account.</li>
          <li>Your order page shows when a refund has been started and when it has gone through.</li>
          <li>If you paid but the order didn't go through, or your payment arrived after the order had timed out, the money is refunded automatically.</li>
        </ul>
        <p>If a refund hasn't reached you after 7 working days, ${f.reach} and we'll check it with Razorpay. You can also raise it with our grievance officer (see <a href="/contact">Contact and grievances</a>).</p>
      </section>`,
  },
  {
    slug: 'delivery',
    nav: 'Delivery',
    title: 'Delivery',
    metaTitle: (c) => `Meat Delivery in ${c.shopCity}: Hours, Charges and Area`,
    description: (c) => `Where and when ${c.shopName} delivers chicken, mutton and fish in ${c.shopCity}, what it costs, and what happens at your door.`,
    short: (c, f) => [
      c.deliveryArea ? html`We deliver to: <strong>${c.deliveryArea}</strong>.` : html`We deliver to homes near the shop. If you're too far, we decline the order and refund you in full.`,
      c.shopHours ? html`Orders are cut and delivered <strong>${c.shopHours}</strong>.` : null,
      f.fee ? html`Delivery costs <strong>${f.fee}</strong> per order, shown before you pay.` : html`Delivery is <strong>free</strong>.`,
      html`Our rider asks for the <strong>4-digit delivery code</strong> on your order page. Your order is only handed over for that code.`,
    ].filter(Boolean),
    body: (c, f) => html`
      <section aria-labelledby="where">
        <h2 id="where">Where and when we deliver</h2>
        <dl class="facts">
          ${row('Delivery area', c.deliveryArea || 'Homes near the shop')}
          ${row('Delivery hours', c.shopHours)}
          ${row('Delivery charge', f.fee ? `${f.fee} per order` : 'Free')}
          ${row('Minimum order', '250 g')}
        </dl>
        <p>We only show cuts that are on the counter today. If your address turns out to be outside our area, we call you, decline the order, and refund the full amount.</p>
      </section>

      <section aria-labelledby="timing">
        <h2 id="timing">How long it takes</h2>
        <p>Every order is cleaned and cut by hand after you order, so nothing sits pre-cut. Your order page shows each step as it happens: placed, being cut, out for delivery and delivered. When a rider picks it up, the page shows their first name and a button to call them.</p>
        <p>Busy hours and weather can slow us down. If we're running late we'll call you, and you can call us at any time.</p>
      </section>

      <section aria-labelledby="door">
        <h2 id="door">At your door</h2>
        <ul>
          <li>Your order page shows a 4-digit delivery code. Tell it to the rider when they arrive; they hand over the order only for the right code. Don't share it before the rider is at your door.</li>
          <li>The rider calls the mobile number you gave if they can't find you. Please keep your phone with you.</li>
          <li>If the rider can't reach you, they report it to the shop. We call you and either send the order again or cancel it with a full refund.</li>
          <li>A full address with your flat or house number, and a landmark, helps the rider find you first time. You can also share an exact map pin at checkout.</li>
        </ul>
      </section>

      <section aria-labelledby="storage">
        <h2 id="storage">When it arrives</h2>
        <p>Raw meat and fish should go into the fridge as soon as they arrive. Cook them within 1 to 2 days, or freeze them. Keep them apart from cooked and ready-to-eat food, and cook chicken until the juices run clear.</p>
      </section>`,
  },
  {
    slug: 'privacy',
    nav: 'Privacy notice',
    title: 'Privacy notice',
    description: (c) => `What personal data ${c.shopName} collects when you order, why, who sees it, how long it is kept, and your rights.`,
    short: (c, f) => [
      html`We ask only for what we need to deliver your order: your name, mobile number and address.`,
      html`We send offers <strong>only if you tick the box</strong> at checkout, and you can stop them any time from your order page.`,
      html`We never see your card, UPI PIN or bank login: Razorpay handles payment. We don't sell your data.`,
      html`You can ask us to show, correct or delete your details: ${f.reach}.`,
    ],
    body: (c, f) => html`
      <section aria-labelledby="who">
        <h2 id="who">Who we are</h2>
        <p>This website is run by ${f.legal}${c.shopAddress ? html`, ${c.shopAddress}` : ''}. Under India's Digital Personal Data Protection Act, 2023, we are responsible for the personal data you give us when you order. For anything about your data, contact our grievance officer (details under <a href="#rights">Your rights</a>).</p>
      </section>

      <section aria-labelledby="what">
        <h2 id="what">What we collect, and why</h2>
        <dl class="facts facts--wide">
          ${row('Name and mobile number', 'To deliver your order: the rider and the shop call this number. Orders from the same number are kept together as your customer record, so we can see what you have ordered before.')}
          ${row('Delivery address, landmark and PIN code', 'To deliver your order and check it is in our delivery area.')}
          ${row('Map pin (only if you pin your door on the map)', 'To guide the rider to your door. If you use "Find my location", your phone\'s position is used only to start the map near you; we keep just the spot you confirm, and delete it as soon as the order is delivered or cancelled.')}
          ${row('What you ordered, and your note to the butcher', 'To prepare the order, give you a receipt, and keep the accounts the law requires.')}
          ${row('Payment record', 'The amount, payment status and Razorpay reference numbers, to confirm payment and pay refunds. Card numbers, UPI PINs and bank logins go only to Razorpay and never reach us.')}
          ${row('Your choice about offers', 'Whether you agreed to offers, and when you agreed or stopped them, as proof of your choice.')}
          ${row('Phone verification (if switched on)', `If we ask you to confirm your number with a code sent ${f.codeBy}, we keep a scrambled copy of the code for a few minutes to check it.`)}
        </dl>
        <p>We don't ask for your email, date of birth or any ID, and we don't use advertising cookies or tracking tools on this website.</p>
      </section>

      <section aria-labelledby="device">
        <h2 id="device">What stays on your phone</h2>
        <p>Your cart, links to your last few orders and, if you leave "Save my details on this phone" ticked, your name, number and address are kept in your browser's storage, on your phone only. Untick the box at checkout, or clear this site's data in your browser settings, to remove them.</p>
      </section>

      <section aria-labelledby="offers">
        <h2 id="offers">Offers, and only with your consent</h2>
        <p>The offers box at checkout starts unticked. If you tick it, we may send you offers and news of new cuts by SMS or WhatsApp, and we may show you our ads on Facebook, Instagram or Google by giving those companies your mobile number (they scramble it before matching it to their users). We use the products you have bought to choose which offers to send.</p>
        <p>You can stop at any time with the "Stop offers" button on any of your order pages, or by asking us. Stopping takes effect straight away, and we stop including your number in ad lists. It doesn't affect your orders.</p>
      </section>

      <section aria-labelledby="share">
        <h2 id="share">Who sees your details</h2>
        <ul>
          <li><strong>Our butcher and riders</strong>: your name, phone number, address, map pin and order, to prepare and deliver it.</li>
          <li><strong>Razorpay</strong>, our payment partner: the amount and the details you enter on the payment screen. Their own privacy policy covers what they do with them.</li>
          <li><strong>Our hosting provider</strong>, Amazon Web Services, which runs the computer this website and its records are stored on.</li>
          ${f.googleMap
            ? html`<li><strong>Google</strong> (Google Maps), only if you open the map at checkout: it supplies the map and satellite pictures, so it sees your device's internet address and the area you look at, not your name, number or order. If Google's map cannot load, <strong>OpenStreetMap</strong> supplies the pictures instead, and sees the same.</li>`
            : html`<li><strong>OpenStreetMap</strong>, only if you open the map at checkout: it supplies the map pictures, so it sees your device's internet address and the area you look at, not your name, number or order.</li>`}
          ${f.whatsapp
            ? html`<li><strong>Meta (WhatsApp)</strong>, only if we ask you to confirm your number: your number, to send you the code on WhatsApp.</li>`
            : html`<li><strong>Our SMS provider</strong>, only if we ask you to confirm your number: your number, to send the code.</li>`}
          <li><strong>Meta and Google</strong>, only if you agreed to offers: your mobile number (and PIN code for Meta), to show you our ads.</li>
          <li><strong>Government authorities</strong>, only when the law requires us to.</li>
        </ul>
        <p>We don't sell your personal data or give it to anyone else.</p>
      </section>

      <section aria-labelledby="keep">
        <h2 id="keep">How long we keep it</h2>
        <ul>
          <li><strong>Orders, receipts and payment records</strong>: ${RECORD_YEARS} years, because Indian tax and accounting law requires businesses to keep sales records for that long.</li>
          <li><strong>Map pin</strong>: deleted when the order is delivered or cancelled.</li>
          <li><strong>Your choice about offers</strong>: until you stop offers; the record of when you agreed and stopped is kept with your orders, as proof.</li>
          <li><strong>Web server logs</strong> (address of the device, time and page requested, used to keep the site secure): about 14 days.</li>
          <li><strong>Backups</strong> are overwritten on a rolling basis, so deleted details leave them within about 30 days.</li>
        </ul>
      </section>

      <section aria-labelledby="rights">
        <h2 id="rights">Your rights</h2>
        <p>You can ask us to:</p>
        <ul>
          <li>tell you what personal data we hold about you and who we have shared it with;</li>
          <li>correct or complete it;</li>
          <li>delete it, except what the law makes us keep (such as receipts and payment records, which we keep only for that purpose);</li>
          <li>stop using it for offers (withdrawing consent doesn't affect anything done before);</li>
          <li>record someone to act for you if you die or can't act yourself.</li>
        </ul>
        <p>To do any of these, contact our grievance officer${c.grievanceOfficer ? html`, ${c.grievanceOfficer}` : ''}: ${f.reach}. We may ask you to confirm the mobile number you ordered with, so that nobody else can see or change your details. We reply within 48 hours and complete requests within 30 days.</p>
        <p>If you're not satisfied with our answer, you can complain to the Data Protection Board of India.</p>
      </section>

      <section aria-labelledby="children">
        <h2 id="children">Children</h2>
        <p>Orders must be placed by adults. We don't knowingly collect data about children under 18.</p>
      </section>

      <section aria-labelledby="changes">
        <h2 id="changes">Changes to this notice</h2>
        <p>If we change how we use your data, we'll update this page and the date at the top. If a change needs your consent, we'll ask for it first.</p>
      </section>`,
  },
  {
    slug: 'terms',
    nav: 'Terms of sale',
    title: 'Terms of sale',
    description: (c) => `The terms that apply when you order from ${c.shopName}.`,
    short: (c, f) => [
      html`You're buying from <strong>${f.legal}</strong>, a local butcher. These terms apply to every order on this website.`,
      html`You pay online before we start. The price on screen, including any delivery charge, is the full price.`,
      html`Our <a href="/refunds">refund policy</a>, <a href="/delivery">delivery terms</a> and <a href="/privacy">privacy notice</a> are part of these terms.`,
      html`Nothing here takes away your rights under the Consumer Protection Act, 2019.`,
    ],
    body: (c, f) => html`
      <section aria-labelledby="seller">
        <h2 id="seller">Who you're buying from</h2>
        <dl class="facts">
          ${row('Seller', f.legal)}
          ${row('Trading as', c.shopLegalName && c.shopLegalName !== c.shopName ? c.shopName : null)}
          ${row('Address', c.shopAddress)}
          ${row('FSSAI licence or registration', c.shopFssai)}
          ${row('GSTIN', c.shopGstin)}
          ${row('Phone', f.phone)}
          ${row('Email', f.email)}
        </dl>
      </section>

      <section aria-labelledby="ordering">
        <h2 id="ordering">Placing an order</h2>
        <ul>
          <li>When you place and pay for an order, you're asking us to prepare it. It is confirmed when the shop accepts it, which your order page shows. If we can't accept it, we decline it and refund you in full.</li>
          <li>You must be 18 or over, and give a mobile number you can be reached on and an address in our delivery area.</li>
          <li>Please check your order and address before paying. To change anything afterwards, call the shop.</li>
        </ul>
      </section>

      <section aria-labelledby="prices">
        <h2 id="prices">Prices and weight</h2>
        <ul>
          <li>Prices are in Indian rupees, per kilogram, and are the full price: there are no hidden charges. ${f.fee ? `A delivery charge of ${f.fee} is added and shown before you pay.` : 'Delivery is free.'}</li>
          <li>You choose weights in steps of 250 g. Each order is cut by hand, so the weight of the pieces you receive can differ a little from what you ordered. If it is noticeably short, tell us (see <a href="/refunds">Refunds and cancellations</a>).</li>
          <li>Photos show the kind of cut; your pieces will look a little different.</li>
          <li>Prices can change, but the price you paid is the price of your order.</li>
        </ul>
      </section>

      <section aria-labelledby="paying">
        <h2 id="paying">Paying</h2>
        <ul>
          <li>We take payment online only, by UPI, card or netbanking, through Razorpay. The shop starts on your order only after payment is confirmed.</li>
          <li>An order that isn't paid within ${c.paymentTimeoutMinutes} minutes is cancelled automatically. If a payment arrives after that, it is refunded automatically.</li>
          <li>You can download a receipt from your order page.</li>
        </ul>
      </section>

      <section aria-labelledby="delivering">
        <h2 id="delivering">Delivery, cancellations and refunds</h2>
        <p>Delivery is covered on the <a href="/delivery">Delivery</a> page, and cancelling, refunds and problems with an order on the <a href="/refunds">Refunds and cancellations</a> page.</p>
      </section>

      <section aria-labelledby="food">
        <h2 id="food">Food safety</h2>
        <p>We handle and cut chicken, mutton and fish under our FSSAI ${c.shopFssai ? 'licence' : 'registration'}. Once it's delivered, keep it refrigerated and cook it thoroughly. Tell us before ordering if you have particular needs, such as skin on or off, in the note to the butcher.</p>
      </section>

      <section aria-labelledby="responsibility">
        <h2 id="responsibility">Our responsibility</h2>
        <p>We take care to deliver fresh, correctly weighed meat and fish on time. If we get something wrong, we'll replace it or refund you as our refund policy describes. We aren't responsible for delays caused by things outside our control, such as severe weather or road closures, but we'll keep you informed and refund you if we can't deliver. Nothing in these terms limits your rights as a consumer under Indian law.</p>
      </section>

      <section aria-labelledby="disputes">
        <h2 id="disputes">Complaints and disputes</h2>
        <p>Please tell us first: most problems are fixed with one call. Complaints can also go to our grievance officer (see <a href="/contact">Contact and grievances</a>). These terms are governed by the laws of India, and you can always take a complaint to the National Consumer Helpline or a consumer commission.</p>
      </section>

      <section aria-labelledby="updates">
        <h2 id="updates">Changes to these terms</h2>
        <p>We may update these terms; the date at the top shows the latest version. The terms that applied when you placed an order apply to that order.</p>
      </section>`,
  },
  {
    slug: 'contact',
    nav: 'Contact and grievances',
    title: 'Contact and grievances',
    description: (c) => `How to reach ${c.shopName}, and how complaints are handled by our grievance officer.`,
    short: (c, f) => [
      html`For anything about an order, ${f.reach}. Have your order number ready: it's on your receipt, which you can download from your order page.`,
      html`Complaints go to our grievance officer. We acknowledge them within <strong>48 hours</strong> and resolve them within <strong>one month</strong>.`,
    ],
    body: (c, f) => html`
      <section aria-labelledby="shop">
        <h2 id="shop">The shop</h2>
        <dl class="facts">
          ${row('Name', f.legal)}
          ${row('Trading as', c.shopLegalName && c.shopLegalName !== c.shopName ? c.shopName : null)}
          ${row('Address', c.shopAddress)}
          ${row('Phone', f.phone)}
          ${row('Email', f.email)}
          ${row('Hours', c.shopHours)}
          ${row('FSSAI licence or registration', c.shopFssai)}
          ${row('GSTIN', c.shopGstin)}
        </dl>
      </section>

      <section aria-labelledby="grievance">
        <h2 id="grievance">Grievance officer</h2>
        <p>Under the Consumer Protection (E-Commerce) Rules, 2020 and the Digital Personal Data Protection Act, 2023, complaints about an order, a refund, or your personal data can go to our grievance officer:</p>
        <dl class="facts">
          ${row('Name', c.grievanceOfficer)}
          ${row('Designation', 'Grievance Officer')}
          ${row('Phone', f.phone)}
          ${row('Email', f.email)}
          ${row('Address', c.shopAddress)}
        </dl>
        <p>Tell us your name, mobile number, order number and what went wrong. We acknowledge every complaint within 48 hours and resolve it within one month of receiving it.</p>
      </section>

      <section aria-labelledby="escalate">
        <h2 id="escalate">If you're not satisfied</h2>
        <ul>
          <li>For a consumer complaint, contact the National Consumer Helpline on 1915 or at consumerhelpline.gov.in, or file a complaint with a consumer commission at edaakhil.nic.in.</li>
          <li>For a complaint about your personal data, you can go to the Data Protection Board of India.</li>
        </ul>
      </section>`,
  },
];

module.exports = { PAGES, facts, RECORD_YEARS, QUALITY_REPORT_HOURS };
