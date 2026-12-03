const f = require('../services/forecasting');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-06-01T12:00:00Z');

/** level 20, +0.05/day trend, weekend dip, small deterministic noise */
const synthetic = (n) =>
  Array.from({ length: n }, (_, t) => {
    const weekly = [4, 3, 2, 3, 5, -8, -9][t % 7];
    const noise = ((t * 7919) % 11) / 5 - 1;
    return Math.max(0, 20 + 0.05 * t + weekly + noise);
  });

describe('dailySeries', () => {
  it('buckets outbound quantities by UTC day and ignores other types and old days', () => {
    const tx = [
      { type: 'outbound', quantity: 3, date: new Date(NOW - 1 * DAY) },
      { type: 'outbound', quantity: 2, date: new Date(NOW - 1 * DAY - 3600e3) },
      { type: 'inbound', quantity: 50, date: new Date(NOW - 1 * DAY) },
      { type: 'outbound', quantity: 9, date: new Date(NOW - 40 * DAY) },
      { type: 'outbound', quantity: 1, date: NOW }, // today is incomplete: excluded
    ];
    const s = f.dailySeries(tx, 30, NOW);
    expect(s).toHaveLength(30);
    expect(s[29]).toBe(5);
    expect(s.reduce((a, b) => a + b)).toBe(5);
  });
});

describe('forecastSeries', () => {
  it('needs four weeks of history', () => {
    expect(f.forecastSeries(synthetic(20))).toBeNull();
    expect(f.forecastSeries(new Array(60).fill(0))).toBeNull();
  });

  it('learns the weekly pattern and beats the naive baseline on a clean series', () => {
    const r = f.forecastSeries(synthetic(120), 14);
    expect(r.forecast).toHaveLength(14);
    expect(r.backtest.mase).toBeLessThan(1);
    // Weekend (t % 7 in {5,6}) is lower than midweek in the forecast too.
    const day = (h) => (120 + h) % 7;
    const weekend = r.forecast.filter((_, h) => day(h) >= 5);
    const weekday = r.forecast.filter((_, h) => day(h) < 5);
    expect(Math.max(...weekend)).toBeLessThan(Math.min(...weekday));
  });

  it('never forecasts negative demand', () => {
    const falling = Array.from({ length: 60 }, (_, t) => Math.max(0, 30 - t));
    falling[0] = 31;
    const r = f.forecastSeries(falling, 30);
    expect(Math.min(...r.forecast)).toBeGreaterThanOrEqual(0);
  });
});

describe('inventoryPolicy', () => {
  const flat = new Array(30).fill(10);

  it('computes safety stock and reorder point from lead time and variability', () => {
    const p = f.inventoryPolicy({ forecast: flat, sigma: 4, onHand: 500, leadTimeDays: 9, serviceLevel: 0.95, now: NOW });
    expect(p.safetyStock).toBe(Math.ceil(1.6449 * 4 * 3)); // z * sigma * sqrt(9)
    expect(p.reorderPoint).toBe(Math.ceil(90 + 1.6449 * 12));
    expect(p.suggestedOrderQty).toBe(0);
    expect(p.daysOfCover).toBe(50);
    expect(p.stockoutDate).toBeNull();
  });

  it('dates the stock-out and suggests an order when below the reorder point', () => {
    const p = f.inventoryPolicy({ forecast: flat, sigma: 0, onHand: 25, leadTimeDays: 7, now: NOW });
    expect(p.stockoutDate).toBe('2026-06-04');
    expect(p.suggestedOrderQty).toBe(70 + 70 - 25);
    expect(f.riskLevel(p, 25)).toBe('CRITICAL');
  });

  it('flags overstock', () => {
    const p = f.inventoryPolicy({ forecast: flat, sigma: 1, onHand: 2000, now: NOW });
    expect(f.riskLevel(p, 2000)).toBe('OVERSTOCK');
  });
});

describe('detectAnomalies', () => {
  it('finds a single demand spike', () => {
    const s = synthetic(90);
    s[70] += 60;
    const r = f.forecastSeries(s, 7);
    const hits = f.detectAnomalies(s, r.residuals);
    expect(hits.map((h) => h.index)).toContain(70);
    expect(hits.length).toBeLessThanOrEqual(3);
  });
});
