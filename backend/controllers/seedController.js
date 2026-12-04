/**
 * POST /api/inventory/seed
 * Replaces the signed-in user's demo products with 40 SKUs and 120 days of
 * realistic sales history (weekly seasonality, trend, noise, occasional promo
 * spikes, periodic restocks). Deterministic: the same user gets the same data.
 * Only the caller's own `source: 'demo'` data is touched.
 */
const Product = require('../models/Product');
const Transaction = require('../models/Transaction');

const DAY = 24 * 60 * 60 * 1000;
const HISTORY_DAYS = 120;

/** Small seeded PRNG (mulberry32) so demo data is reproducible. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(rand, lambda) {
  // Knuth for small means, normal approximation above 30.
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(rand)));
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= rand();
  } while (p > L);
  return k - 1;
}

function gauss(rand) {
  return Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());
}

// [category, name, price, base daily demand, weekend factor, supplier lead time]
const CATALOG = [
  ['Laptops', 'ProBook 14 Gen5', 1249, 3, 0.6, 14],
  ['Laptops', 'UltraSlim 13 Air', 999, 4, 0.7, 14],
  ['Monitors', '27" 4K IPS Monitor', 379, 5, 0.6, 10],
  ['Monitors', '34" Ultrawide Curved', 549, 2, 0.6, 10],
  ['Accessories', 'USB-C Dock 12-in-1', 149, 9, 0.5, 7],
  ['Accessories', 'Wireless Mouse M3', 39, 22, 0.8, 5],
  ['Accessories', 'Mechanical Keyboard K8', 119, 8, 0.8, 7],
  ['Accessories', 'Laptop Sleeve 14"', 29, 12, 1.1, 5],
  ['Audio', 'Studio Headphones MK2', 199, 6, 1.3, 9],
  ['Audio', 'ANC Earbuds Pro', 149, 14, 1.4, 9],
  ['Audio', 'USB Condenser Mic', 89, 5, 1.2, 9],
  ['Networking', 'Gigabit Switch 24-Port', 289, 2, 0.3, 12],
  ['Networking', 'Wi-Fi 7 Router AX', 329, 4, 0.9, 12],
  ['Networking', 'Cat6 Cable 3m (10-pack)', 24, 18, 0.4, 4],
  ['Servers', 'RackServer X420 1U', 4890, 0.4, 0.2, 21],
  ['Servers', 'NAS 4-Bay Storage', 699, 1, 0.3, 14],
  ['Tablets', 'Tab S 11"', 649, 4, 1.5, 10],
  ['Phones', 'Pixel-class Phone 128GB', 799, 6, 1.6, 10],
  ['Wearables', 'Fitness Band 6', 79, 10, 1.7, 8],
  ['Gaming', 'Wireless Controller', 69, 11, 1.8, 6],
  ['Gaming', 'Gaming Headset 7.1', 99, 6, 1.6, 6],
  ['Office Supplies', 'A4 Copy Paper (box)', 42, 15, 0.2, 3],
  ['Office Supplies', 'Toner Cartridge TN-760', 89, 6, 0.2, 5],
  ['Furniture', 'Ergonomic Chair E2', 349, 2, 0.9, 18],
  ['Furniture', 'Standing Desk 140cm', 529, 1.5, 0.8, 18],
  ['Hardware', 'NVMe SSD 2TB', 139, 9, 1.0, 7],
  ['Hardware', 'DDR5 32GB Kit', 119, 7, 1.0, 7],
  ['Hardware', 'External HDD 4TB', 109, 6, 1.0, 7],
  ['Electronics', 'Smart Plug (4-pack)', 39, 9, 1.3, 6],
  ['Electronics', '65W GaN Charger', 49, 16, 1.2, 5],
  ['Electronics', 'Power Bank 20,000mAh', 45, 12, 1.4, 5],
  ['Electronics', 'Webcam 4K', 129, 5, 0.7, 8],
  ['Tablets', 'E-reader 7"', 159, 3, 1.6, 10],
  ['Phones', 'Phone Case Clear', 19, 20, 1.3, 4],
  ['Wearables', 'Smartwatch S2', 249, 4, 1.5, 9],
  ['Gaming', 'Handheld Console', 399, 2, 1.9, 12],
  ['Monitors', 'Portable 15.6" Monitor', 199, 3, 0.9, 10],
  ['Networking', 'Mesh Wi-Fi (3-pack)', 279, 2, 1.1, 12],
  ['Hardware', 'Thunderbolt 4 Cable', 35, 10, 0.8, 5],
  ['Accessories', 'Monitor Arm Dual', 89, 3, 0.6, 8],
];

/** Builds products and their transaction history for one user. Pure: no DB access. */
function generateDemo(userId, now = new Date()) {
  const rand = rng(parseInt(String(userId).slice(-8), 16) || 42);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const products = [];
  const transactions = [];

  CATALOG.forEach(([category, name, price, base, weekend, leadTime], i) => {
    const sku = `DEMO-${String(userId).slice(-6).toUpperCase()}-${String(i + 1).padStart(3, '0')}`;
    const trend = (rand() - 0.4) * 0.006; // -0.24% .. +0.36% per day
    const promoDay = HISTORY_DAYS - 10 - Math.floor(rand() * 60);
    const sales = [];
    for (let d = 0; d < HISTORY_DAYS; d++) {
      const date = new Date(today - (HISTORY_DAYS - d) * DAY);
      const dow = date.getUTCDay();
      let lambda = base * (1 + trend * d) * (dow === 0 || dow === 6 ? weekend : 1);
      if (d >= promoDay && d < promoDay + 3) lambda *= 2.5; // short promotion
      sales.push(poisson(rand, Math.max(0, lambda)));
    }

    // Stock: start with ~6 weeks of cover, restock when it runs low.
    const avg = sales.reduce((a, b) => a + b, 0) / HISTORY_DAYS;
    let stock = Math.ceil(avg * 42) + 5;
    const productTx = [];
    sales.forEach((qty, d) => {
      const date = new Date(today - (HISTORY_DAYS - d) * DAY + (9 + Math.floor(rand() * 9)) * 3600e3);
      if (stock < avg * leadTime && rand() < 0.5) {
        const restock = Math.ceil(avg * 35) + 5;
        stock += restock;
        productTx.push({ type: 'inbound', quantity: restock, reason: 'Purchase order received', date });
      }
      const sold = Math.min(qty, stock);
      if (sold > 0) {
        stock -= sold;
        productTx.push({ type: 'outbound', quantity: sold, reason: 'Regular Sale', unitPriceSnapshot: price, date });
      }
    });
    // A few SKUs end low or empty so the dashboard has real risk to show.
    if (i % 9 === 4) stock = Math.floor(avg * 2);
    if (i % 13 === 7) stock = 0;

    products.push({
      user: userId,
      name,
      category,
      price,
      cost: Math.round(price * (0.55 + rand() * 0.2) * 100) / 100,
      quantity: stock,
      minStockLevel: Math.ceil(avg * leadTime),
      maxStockLevel: Math.ceil(avg * 120) + 10,
      sku,
      description: `${name} (${category}). Demo item with ${HISTORY_DAYS} days of generated sales history.`,
      supplier: { name: `${category} Wholesale Co.`, leadTime },
      source: 'demo',
    });
    transactions.push(productTx.map((t) => ({ ...t, user: userId })));
  });
  return { products, transactions };
}

exports.generateDemo = generateDemo;

exports.seedData = async (req, res) => {
  try {
    const userId = req.user.id;
    const old = await Product.find({ user: userId, source: 'demo' }).select('_id');
    await Transaction.deleteMany({ product: { $in: old.map((p) => p._id) } });
    await Product.deleteMany({ user: userId, source: 'demo' });

    const { products, transactions } = generateDemo(userId);
    const created = await Product.insertMany(products);
    const tx = created.flatMap((p, i) => transactions[i].map((t) => ({ ...t, product: p._id })));
    await Transaction.insertMany(tx);

    res.status(200).json({
      success: true,
      message: `Seeded ${created.length} demo products with ${tx.length} transactions.`,
      products: created.length,
      transactions: tx.length,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
