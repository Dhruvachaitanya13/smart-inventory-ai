/**
 * npm run demo: starts the API on an in-memory MongoDB with a seeded demo account.
 * No database install needed. Data is gone when the process stops.
 *   login: demo@smartinventory.dev / demo-password-123
 */
const { MongoMemoryServer } = require('mongodb-memory-server');

(async () => {
  const mongo = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongo.getUri('smart_inventory');
  process.env.NODE_ENV = process.env.NODE_ENV || 'development';

  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Transaction = require('../models/Transaction');
  const { generateDemo } = require('../controllers/seedController');

  require('../server');
  await new Promise((resolve) => mongoose.connection.once('connected', resolve));

  const user = await User.create({ name: 'Demo Manager', email: 'demo@smartinventory.dev', password: 'demo-password-123' });
  const { products, transactions } = generateDemo(user.id);
  const created = await Product.insertMany(products);
  await Transaction.insertMany(created.flatMap((p, i) => transactions[i].map((t) => ({ ...t, product: p._id }))));
  console.log('\nDemo ready. Log in as demo@smartinventory.dev / demo-password-123\n');
})();
