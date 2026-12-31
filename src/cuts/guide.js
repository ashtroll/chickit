'use strict';
/**
 * Wording for the meat pages (/chicken, /mutton, /fish and one page per cut):
 * the names people in the city use for a cut, what it is good for, and one
 * cooking tip. Edit the text here; prices and stock always come from the shop.
 *
 * Each note applies to the products whose name matches `match`; the first match
 * wins, so the narrow ones come first. A cut with no note simply shows less.
 */

const FISH = /\b(fish|basa|pangas\w*|rohu|catla|katla|singhara|surmai|pomfret|hilsa|prawns?|machh?li)\b/i;
const MUTTON = /\b(mutton|goat|lamb|bakr[ae])\b/i;
const NOT_MEAT = /\b(eggs?|anda|masala|spices?|marinade|charcoal|oil)\b/i;

/** 'chicken' | 'mutton' | 'fish', or null for things that are not a cut of meat. */
function kindOf(product) {
  const label = `${product.name} ${product.category}`;
  if (FISH.test(label)) return 'fish';
  if (MUTTON.test(label)) return 'mutton';
  if (NOT_MEAT.test(product.name)) return null;
  return 'chicken';
}

const LIVER_TIP = 'Cook it until it is no longer pink inside, then stop. Longer on the flame makes it hard.';

const NOTES = {
  chicken: [
    { match: /liver|kaleji/i, aka: 'chicken kaleji, murge ki kaleji', use: 'kaleji masala and pepper fry', tip: LIVER_TIP },
    { match: /gizzard|pota/i, aka: 'pota, pathri', use: 'bhuna masala and dry fry', tip: 'It is a firm muscle. Pressure-cook or simmer it until soft, then fry it with the masala.' },
    { match: /heart/i, aka: 'chicken dil', use: 'tawa fry and skewers', tip: 'Cut each one in half so the masala gets inside.' },
    { match: /mince|keema/i, aka: 'chicken keema', use: 'keema curry, kebabs and stuffed paratha', tip: 'Break up the lumps while it browns, before you add any water.' },
    { match: /wing/i, aka: 'chicken wings', use: 'frying, grilling and tandoori wings', tip: 'Pat the wings dry before frying so they turn crisp.' },
    { match: /quarter|full leg/i, aka: 'full leg, leg piece', use: 'roasting, grilling and rich curries', tip: 'Leg meat stays juicy, so it forgives a few extra minutes of cooking.' },
    { match: /drumstick|tangdi|legs?\b/i, aka: 'tangdi, leg piece', use: 'tandoori tangdi, fry and curry', tip: 'Make two or three cuts down to the bone so the marinade goes all the way in.' },
    { match: /fillet/i, aka: 'chicken breast', use: 'grilling, pan-frying and high-protein meals', tip: 'Beat the thick end flat so the whole piece cooks evenly.' },
    { match: /boneless|breast/i, aka: 'boneless chicken, tikka pieces', use: 'tikka, kebabs, chilli chicken and fried rice', tip: 'Breast meat dries out fast. Marinate it in curd, then cook it quickly on high heat.' },
    { match: /whole|full chicken/i, aka: 'poora murga, full chicken', use: 'roasting whole, or a curry for the whole family', tip: 'Want it in pieces? Write how many in the special instructions.' },
    { match: /curry/i, aka: 'chicken with bone, murga curry cut', use: 'everyday chicken curry, korma and biryani', tip: 'The bone gives the gravy its flavour. Keep the flame low and the lid on.' },
  ],
  mutton: [
    { match: /liver|kaleji/i, aka: 'bakre ki kaleji, goat liver', use: 'kaleji fry and kaleji masala', tip: LIVER_TIP },
    { match: /paya|trotter|legs?\b/i, aka: 'bakre ke paye, goat trotters', use: 'paya curry, shorba and winter gravies', tip: 'Paya needs time: hours on a low flame, or a long turn in the pressure cooker.' },
    { match: /mince|keema/i, aka: 'mutton keema', use: 'keema matar, kebabs and samosas', tip: 'Brown it well until the water dries up, then add the masala.' },
    { match: /boneless/i, aka: 'boneless goat meat', use: 'boti kebab and quick curries', tip: 'Marinate it overnight so it turns soft.' },
    { match: /curry|bone|mutton/i, aka: 'bakre ka gosht, goat meat', use: 'mutton curry, rogan josh, korma and biryani', tip: 'Brown the pieces first, then cook slowly until the meat comes off the bone.' },
  ],
  fish: [
    { match: /boneless|fillet/i, aka: 'pangas fillet, basa machhli', use: 'fish fry, fish tikka and fish fingers', tip: 'Dry the pieces well and fry them in hot oil. Turn them only once so they do not break.' },
    { match: /curry/i, aka: 'pangas, basa machhli', use: 'mustard or tomato fish curry', tip: 'Fry the pieces lightly first, then simmer them in the gravy for the last few minutes.' },
    { match: /whole/i, aka: 'pangas, basa machhli', use: 'shallow fry and light curry', tip: 'Make shallow cuts on both sides so the masala and the heat reach the middle.' },
  ],
};

/** { aka, use, tip } for a product, or null. */
function noteFor(product, kind = kindOf(product)) {
  return (NOTES[kind] || []).find((n) => n.match.test(product.name)) || null;
}

/** Page text for each kind of meat. `city` and prices are filled in by index.js. */
const KINDS = {
  chicken: {
    path: '/chicken',
    label: 'Chicken',
    noun: 'chicken',
    title: (city) => `Fresh Chicken Delivery in ${city}, Cut to Order`,
    heading: (city) => `Fresh chicken delivery in ${city}`,
    lede: 'Raw chicken, cleaned and cut by hand only after you order. Pick the cut, pick the weight, and we bring it to your door.',
    describe: (city, from) => `Order raw chicken online in ${city}: curry cut, boneless, tangdi, leg, wings and kaleji${from ? ` from ${from} a kg` : ''}. Cut after you order.`,
    gramsEach: 250,
    portion: 'For a curry with bone, about 250 g of raw chicken a person is a safe guess. For boneless, 150 g is usually enough.',
    hindi: {
      title: (city) => `${city} में चिकन की होम डिलीवरी`,
      text: 'ताज़ा कच्चा चिकन, ऑर्डर मिलने के बाद ही साफ़ करके हाथ से काटा जाता है और आपके घर पहुँचाया जाता है। करी कट, बोनलेस, टंगड़ी, लेग पीस, कलेजी और पोटा, 250 ग्राम से।',
      name: 'चिकन',
    },
  },
  mutton: {
    path: '/mutton',
    label: 'Mutton',
    noun: 'mutton',
    title: (city) => `Mutton Home Delivery in ${city}, Cut to Order`,
    heading: (city) => `Fresh mutton delivery in ${city}`,
    lede: 'Goat meat, cut by hand after you order. Curry pieces with bone, kaleji and paya, delivered to your door.',
    describe: (city, from) => `Order fresh mutton online in ${city}: goat curry cut with bone, kaleji and paya${from ? ` from ${from} a kg` : ''}. Cut after you order.`,
    gramsEach: 250,
    portion: 'Mutton with bone shrinks as it cooks. About 250 g of raw meat a person works for a curry or biryani.',
    hindi: {
      title: (city) => `${city} में मटन की होम डिलीवरी`,
      text: 'ताज़ा बकरे का गोश्त, ऑर्डर मिलने के बाद ही हाथ से काटा जाता है और आपके घर पहुँचाया जाता है। मटन करी कट, कलेजी और पाये, 250 ग्राम से।',
      name: 'मटन',
    },
  },
  fish: {
    path: '/fish',
    label: 'Fish',
    noun: 'fish',
    title: (city) => `Fresh Fish Home Delivery in ${city}`,
    heading: (city) => `Fresh fish delivery in ${city}`,
    lede: 'Pangas (basa), cleaned and cut the way you want it: whole, in curry pieces or boneless.',
    describe: (city, from) => `Order fresh fish online in ${city}: pangas (basa) whole, curry cut or boneless${from ? ` from ${from} a kg` : ''}. Cleaned and cut after you order.`,
    gramsEach: 250,
    portion: 'For fish with bone, about 250 g a person is a safe guess. For boneless, 150 g is usually enough.',
    hindi: {
      title: (city) => `${city} में मछली की होम डिलीवरी`,
      text: 'मछली ऑर्डर मिलने के बाद ही साफ़ करके काटी जाती है और आपके घर पहुँचाई जाती है। साबुत, करी कट या बोनलेस, 250 ग्राम से।',
      name: 'मछली',
    },
  },
};

/** City names in Hindi, for the Hindi part of each page (left out for a city not listed here). */
const HINDI_CITY = { Bareilly: 'बरेली' };

module.exports = { KINDS, HINDI_CITY, kindOf, noteFor };
