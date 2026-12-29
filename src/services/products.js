'use strict';
/**
 * Product catalogue. Availability is a daily on/off flag set by the butcher,
 * not a stock quantity.
 */
const { notFound, conflict, badRequest } = require('../lib/errors');
const { setPricesOf, suggestedPricesPaise } = require('../lib/pricing');
const { deleteImageIfUnreferenced, discardImage } = require('./images');

/** Plain fields an update may change: input key -> column. */
const UPDATABLE_COLUMNS = Object.freeze({
  name: 'name',
  category: 'category',
  description: 'description',
  pricePerKgPaise: 'price_per_kg_paise',
  price250gPaise: 'price_250g_paise',
  price500gPaise: 'price_500g_paise',
  price750gPaise: 'price_750g_paise',
});

/**
 * A bigger pack must never cost less than a smaller one: checked on the
 * prices as they will be saved (partial updates merged with the stored row).
 */
function assertPricesRise(prices) {
  const steps = [
    ['price250g', '250 g', prices[250]],
    ['price500g', '500 g', prices[500]],
    ['price750g', '750 g', prices[750]],
    ['pricePerKg', '1 kg', prices[1000]],
  ];
  for (let i = 1; i < steps.length; i++) {
    const [field, label, paise] = steps[i];
    const [, prevLabel, prevPaise] = steps[i - 1];
    if (paise < prevPaise) {
      throw badRequest(`The ${label} price cannot be lower than the ${prevLabel} price.`, {
        [field]: `Must be at least the ${prevLabel} price.`,
      });
    }
  }
}

function toProductDto(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description,
    pricePerKg: row.price_per_kg_paise / 100,
    // Set prices in rupees by weight in grams; above 1 kg the price is pricePerKg x kg.
    prices: Object.fromEntries(Object.entries(setPricesOf(row)).map(([grams, paise]) => [grams, paise / 100])),
    imageUrl: row.image_filename ? `/uploads/${row.image_filename}` : null,
    isAvailable: row.is_available === 1,
    updatedAt: row.updated_at,
  };
}

function createProductService(db, uploadsDir, logger) {
  const listAll = db.prepare('SELECT * FROM products ORDER BY sort_order, id');
  const getById = db.prepare('SELECT * FROM products WHERE id = ?');
  const nameTaken = db.prepare('SELECT id FROM products WHERE name = ? AND id != ?');
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) FROM products').pluck();
  const insert = db.prepare(`
    INSERT INTO products (name, category, description, price_per_kg_paise, price_250g_paise, price_500g_paise,
                          price_750g_paise, image_filename, is_available, sort_order, availability_updated_at,
                          availability_updated_by, created_at, updated_at)
    VALUES (@name, @category, @description, @pricePerKgPaise, @price250gPaise, @price500gPaise,
            @price750gPaise, @imageFilename, @isAvailable, @sortOrder, @now, @actor, @now, @now)`);
  const remove = db.prepare('DELETE FROM products WHERE id = ?');
  const setAvailability = db.prepare(
    `UPDATE products SET is_available = ?, availability_updated_at = ?, availability_updated_by = ?, updated_at = ?
     WHERE id = ?`,
  );

  function assertNameFree(name, exceptId = 0) {
    if (name && nameTaken.get(name, exceptId)) {
      throw conflict('A product with this name already exists.', 'DUPLICATE_NAME', { name: 'Name already in use.' });
    }
  }

  function requireProduct(id) {
    const row = getById.get(id);
    if (!row) throw notFound('Product not found.');
    return row;
  }

  return {
    list() {
      return listAll.all().map(toProductDto);
    },

    get(id) {
      return toProductDto(requireProduct(id));
    },

    /** `imageFilename` is an already-stored upload (or null). */
    create(input, imageFilename, actor) {
      try {
        assertNameFree(input.name);
        const suggested = suggestedPricesPaise(input.pricePerKgPaise);
        const set = {
          price250gPaise: input.price250gPaise ?? suggested.price250gPaise,
          price500gPaise: input.price500gPaise ?? suggested.price500gPaise,
          price750gPaise: input.price750gPaise ?? suggested.price750gPaise,
        };
        assertPricesRise({ 250: set.price250gPaise, 500: set.price500gPaise, 750: set.price750gPaise, 1000: input.pricePerKgPaise });
        const info = insert.run({
          name: input.name,
          category: input.category,
          description: input.description || '',
          pricePerKgPaise: input.pricePerKgPaise,
          ...set,
          imageFilename: imageFilename || null,
          isAvailable: input.isAvailable === false ? 0 : 1,
          sortOrder: maxSort.get() + 1,
          now: Date.now(),
          actor,
        });
        return this.get(Number(info.lastInsertRowid));
      } catch (err) {
        if (imageFilename) discardImage(uploadsDir, imageFilename);
        throw err;
      }
    },

    update(id, input, newImageFilename, actor) {
      let oldImage = null;
      try {
        db.transaction(() => {
          const row = requireProduct(id);
          if (input.name !== undefined) assertNameFree(input.name, id);
          const stored = setPricesOf(row);
          assertPricesRise({
            250: input.price250gPaise ?? stored[250],
            500: input.price500gPaise ?? stored[500],
            750: input.price750gPaise ?? stored[750],
            1000: input.pricePerKgPaise ?? stored[1000],
          });
          const fields = [];
          const params = { id, now: Date.now(), actor };
          for (const [key, column] of Object.entries(UPDATABLE_COLUMNS)) {
            if (input[key] !== undefined) {
              fields.push(`${column} = @${key}`);
              params[key] = input[key];
            }
          }
          if (input.isAvailable !== undefined && (input.isAvailable ? 1 : 0) !== row.is_available) {
            fields.push('is_available = @isAvailable', 'availability_updated_at = @now', 'availability_updated_by = @actor');
            params.isAvailable = input.isAvailable ? 1 : 0;
          }
          if (newImageFilename || input.removeImage) {
            fields.push('image_filename = @imageFilename');
            params.imageFilename = newImageFilename || null;
            oldImage = row.image_filename;
          }
          fields.push('updated_at = @now');
          db.prepare(`UPDATE products SET ${fields.join(', ')} WHERE id = @id`).run(params);
        })();
      } catch (err) {
        if (newImageFilename) discardImage(uploadsDir, newImageFilename);
        throw err;
      }
      if (oldImage && oldImage !== newImageFilename) deleteImageIfUnreferenced(db, uploadsDir, oldImage, logger);
      return this.get(id);
    },

    /** Order history is unaffected: order_items keep name/price snapshots and product_id becomes NULL. */
    delete(id) {
      const row = requireProduct(id);
      remove.run(id);
      const imageDeleted = deleteImageIfUnreferenced(db, uploadsDir, row.image_filename, logger);
      return { id, imageDeleted };
    },

    setAvailability(id, isAvailable, actor) {
      requireProduct(id);
      const now = Date.now();
      setAvailability.run(isAvailable ? 1 : 0, now, actor, now, id);
      return this.get(id);
    },
  };
}

module.exports = { createProductService };
