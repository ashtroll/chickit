'use strict';
/**
 * Seeds the starting catalogue (the seven Chickit products) on first run.
 * Runs once per database: the 'catalogue_seeded' flag stops deleted products
 * from coming back. Prices are starting points for the admin to adjust.
 * Seed photos are placeholders: replace them with real photos from the shop.
 */
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { writeImage } = require('../services/images');
const { suggestedPricesPaise } = require('../lib/pricing');

const SEED_IMAGE_DIR = path.join(__dirname, '..', '..', 'seed', 'images');

const SEED_PRODUCTS = [
  { name: 'Whole chicken', category: 'Whole & curry cut', price: 220, image: 'whole-chicken.jpg',
    description: 'Whole bird, cleaned and dressed. We can cut it to your liking.' },
  { name: 'Curry cut', category: 'Whole & curry cut', price: 260, image: 'curry-cut.jpg',
    description: 'Bone-in, skinless pieces cut small for curries and biryani.' },
  { name: 'Boneless breast', category: 'Boneless', price: 380, image: 'boneless-breast.jpg',
    description: 'Lean breast fillets, trimmed. Great for grilling, tikka and stir-fry.' },
  { name: 'Chicken legs', category: 'Bone-in pieces', price: 300, image: 'chicken-legs.jpg',
    description: 'Whole legs with thigh and drumstick, skin on. Juicy for tandoori and roasts.' },
  { name: 'Chicken wings', category: 'Bone-in pieces', price: 240, image: 'chicken-wings.jpg',
    description: 'Full wings, cleaned. Fry, bake or toss on the grill.' },
  { name: 'Chicken mince', category: 'Mince & liver', price: 360, image: 'chicken-mince.jpg',
    description: 'Freshly minced keema for kebabs, cutlets and keema pav.' },
  { name: 'Chicken liver', category: 'Mince & liver', price: 180, image: 'chicken-liver.jpg',
    description: 'Cleaned liver, ideal for a quick masala fry.' },
];

async function prepareSeedImage(uploadsDir, file, logger) {
  const source = path.join(SEED_IMAGE_DIR, file);
  if (!fs.existsSync(source)) return null;
  try {
    const webp = await sharp(source).resize({ width: 1000, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
    return writeImage(uploadsDir, webp);
  } catch (err) {
    logger?.warn('seed image skipped', { file, reason: err.message });
    return null;
  }
}

async function seedProducts(db, uploadsDir, logger) {
  const seeded = db.prepare("SELECT value FROM app_meta WHERE key = 'catalogue_seeded'").get();
  if (seeded) return false;
  const markSeeded = db.prepare("INSERT INTO app_meta (key, value) VALUES ('catalogue_seeded', ?)");
  const count = db.prepare('SELECT COUNT(*) FROM products').pluck().get();
  if (count === 0) {
    // Images are prepared first (async), then all rows are inserted in one transaction.
    const images = [];
    for (const p of SEED_PRODUCTS) images.push(await prepareSeedImage(uploadsDir, p.image, logger));
    const now = Date.now();
    const insert = db.prepare(`
      INSERT INTO products (name, category, description, price_per_kg_paise, price_250g_paise, price_500g_paise,
                            price_750g_paise, image_filename, is_available, sort_order, availability_updated_at,
                            availability_updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'system', ?, ?)`);
    db.transaction(() => {
      SEED_PRODUCTS.forEach((p, i) => {
        const set = suggestedPricesPaise(p.price * 100);
        insert.run(p.name, p.category, p.description, p.price * 100, set.price250gPaise, set.price500gPaise, set.price750gPaise,
          images[i], i + 1, now, now, now);
      });
      markSeeded.run(String(now));
    })();
    logger?.info('catalogue seeded', { products: SEED_PRODUCTS.length });
    return true;
  }
  markSeeded.run(String(Date.now()));
  return false;
}

module.exports = { seedProducts };
