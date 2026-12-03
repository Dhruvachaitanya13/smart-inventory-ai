const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';
const app = require('../app');

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function signUp(email) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Test User', email, password: 'correct-horse-9' });
  expect(res.status).toBe(201);
  return { token: res.body.token, user: res.body.user };
}

const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('auth', () => {
  it('rejects unauthenticated access to inventory, analytics and seed', async () => {
    for (const [method, url] of [['get', '/api/inventory'], ['get', '/api/analytics/forecast'], ['post', '/api/inventory/seed']]) {
      const res = await request(app)[method](url);
      expect(res.status).toBe(401);
    }
  });

  it('does not let a new account choose its role', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Mallory', email: 'm@example.com', password: 'longenough1', role: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('user');
  });

  it('accepts the token as a cookie as well as a bearer header', async () => {
    const { token } = await signUp('cookie@example.com');
    const res = await request(app).get('/api/auth/me').set('Cookie', `token=${token}`);
    expect(res.status).toBe(200);
  });
});

describe('inventory and forecasting', () => {
  let alice;
  let bob;

  beforeAll(async () => {
    alice = await signUp('alice@example.com');
    bob = await signUp('bob@example.com');
    const seeded = await request(app).post('/api/inventory/seed').set(auth(alice.token));
    expect(seeded.status).toBe(200);
    expect(seeded.body.products).toBe(40);
    expect(seeded.body.transactions).toBeGreaterThan(3000);
  }, 60000);

  it("keeps each user's products private", async () => {
    const mine = await request(app).get('/api/inventory?limit=100').set(auth(alice.token));
    const theirs = await request(app).get('/api/inventory?limit=100').set(auth(bob.token));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain('DEMO-');
    expect(JSON.stringify(theirs.body)).not.toContain('DEMO-');
  });

  it("cannot update or delete another user's product", async () => {
    const mine = await request(app).get('/api/inventory?limit=1').set(auth(alice.token));
    const id = JSON.stringify(mine.body).match(/"_id":"([a-f0-9]{24})"/)[1];
    expect((await request(app).put(`/api/inventory/${id}`).set(auth(bob.token)).send({ quantity: 1 })).status).toBe(404);
    expect((await request(app).delete(`/api/inventory/${id}`).set(auth(bob.token))).status).toBe(404);
  });

  it('forecasts every seeded SKU from its transactions', async () => {
    const res = await request(app).get('/api/analytics/forecast?horizon=30').set(auth(alice.token));
    expect(res.status).toBe(200);
    const { insights, timeSeries, summary } = res.body.data;
    expect(insights).toHaveLength(40);
    expect(summary.insufficientHistory).toBe(0);
    expect(timeSeries).toHaveLength(60 + 30);
    expect(timeSeries[0].actual).toBeGreaterThan(0);
    expect(timeSeries[59].predicted).toBeNull();
    expect(timeSeries[60].predicted).toBeGreaterThan(0);
    expect(timeSeries[60].upperCI).toBeGreaterThanOrEqual(timeSeries[60].predicted);
    expect(res.body.accuracy).toMatch(/^\d+(\.\d)?%$/);
    for (const i of insights) {
      expect(['holt-winters', 'seasonal-naive']).toContain(i.model);
      expect(i.policy.reorderPoint).toBeGreaterThanOrEqual(i.policy.safetyStock);
    }
  });

  it('flags out-of-stock SKUs as critical with an order quantity', async () => {
    const res = await request(app).get('/api/analytics/forecast').set(auth(alice.token));
    const empty = res.body.data.insights.filter((i) => i.currentStock === 0);
    expect(empty.length).toBeGreaterThan(0);
    for (const i of empty) {
      expect(i.riskLevel).toBe('CRITICAL');
      expect(i.policy.suggestedOrderQty).toBeGreaterThan(0);
    }
    // Sorted by risk.
    const scores = res.body.data.insights.map((i) => i.riskScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('returns stats for the signed-in user only', async () => {
    const a = await request(app).get('/api/analytics/stats').set(auth(alice.token));
    const b = await request(app).get('/api/analytics/stats').set(auth(bob.token));
    expect(a.body.kpi.totalProducts).toBe(40);
    expect(b.body.kpi.totalProducts).toBe(0);
  });

  it('re-seeding replaces demo data instead of duplicating it', async () => {
    await request(app).post('/api/inventory/seed').set(auth(alice.token));
    const a = await request(app).get('/api/analytics/stats').set(auth(alice.token));
    expect(a.body.kpi.totalProducts).toBe(40);
  });
});
