/**
 * Demand forecasting and inventory policy, computed from real outbound transactions.
 *
 * Models (chosen per SKU by backtest on the last HOLDOUT days):
 *   - seasonal naive: next Monday = last Monday (the baseline to beat)
 *   - Holt-Winters additive, weekly season (level + trend + day-of-week)
 *
 * Inventory policy (continuous review):
 *   safety stock  = z * sigma_daily * sqrt(lead time)
 *   reorder point = forecast demand over lead time + safety stock
 */

const SEASON = 7;
const HOLDOUT = 14;
const Z = { 0.9: 1.2816, 0.95: 1.6449, 0.975: 1.96, 0.99: 2.3263 };
const DAY_MS = 24 * 60 * 60 * 1000;

const sum = (a) => a.reduce((s, v) => s + v, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const std = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(sum(a.map((v) => (v - m) ** 2)) / (a.length - 1));
};
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Daily outbound units for the `days` days ending yesterday (UTC), oldest first. */
function dailySeries(transactions, days, now = new Date()) {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = end - days * DAY_MS;
  const series = new Array(days).fill(0);
  for (const t of transactions) {
    if (t.type !== 'outbound') continue;
    const ts = new Date(t.date).getTime();
    if (ts < start || ts >= end) continue;
    series[Math.floor((ts - start) / DAY_MS)] += t.quantity;
  }
  return series;
}

function seasonalNaive(series, horizon, m = SEASON) {
  const last = series.slice(-m);
  return Array.from({ length: horizon }, (_, i) => last[i % m]);
}

/** Additive Holt-Winters. Returns in-sample one-step fitted values and a forecast. */
function holtWinters(series, horizon, { alpha, beta, gamma }, m = SEASON) {
  const n = series.length;
  let level = mean(series.slice(0, m));
  let trend = (mean(series.slice(m, 2 * m)) - level) / m;
  const season = series.slice(0, m).map((v) => v - level);
  const fitted = [];
  for (let t = 0; t < n; t++) {
    const s = season[t % m];
    fitted.push(level + trend + s);
    const prevLevel = level;
    level = alpha * (series[t] - s) + (1 - alpha) * (level + trend);
    trend = beta * (level - prevLevel) + (1 - beta) * trend;
    season[t % m] = gamma * (series[t] - level) + (1 - gamma) * s;
  }
  const forecast = Array.from({ length: horizon }, (_, h) => level + (h + 1) * trend + season[(n + h) % m]);
  return { fitted, forecast };
}

/** Picks smoothing parameters by grid search on one-step in-sample squared error. */
function fitHoltWinters(series) {
  const grid = [0.05, 0.1, 0.2, 0.3, 0.5];
  let best = null;
  for (const alpha of grid) {
    for (const beta of [0.01, 0.05, 0.1]) {
      for (const gamma of [0.05, 0.1, 0.3]) {
        const { fitted } = holtWinters(series, 0, { alpha, beta, gamma });
        const sse = sum(fitted.slice(SEASON).map((f, i) => (series[i + SEASON] - f) ** 2));
        if (!best || sse < best.sse) best = { alpha, beta, gamma, sse };
      }
    }
  }
  return best;
}

const mae = (actual, pred) => mean(actual.map((a, i) => Math.abs(a - pred[i])));

/**
 * Forecasts one SKU. Needs at least 4 weeks of history; returns null otherwise.
 * Accuracy is reported as MASE: MAE on the holdout / MAE of the seasonal-naive
 * baseline in-sample. Below 1 means better than "same day last week".
 */
function forecastSeries(series, horizon = 30) {
  if (series.length < 4 * SEASON || sum(series) === 0) return null;

  const train = series.slice(0, -HOLDOUT);
  const test = series.slice(-HOLDOUT);
  const naiveScale = mae(train.slice(SEASON), train.slice(0, -SEASON)) || 1;

  const params = fitHoltWinters(train);
  const candidates = {
    'holt-winters': mae(test, holtWinters(train, HOLDOUT, params).forecast),
    'seasonal-naive': mae(test, seasonalNaive(train, HOLDOUT)),
  };
  const model = candidates['holt-winters'] <= candidates['seasonal-naive'] ? 'holt-winters' : 'seasonal-naive';

  // Refit the winner on all data for the real forecast.
  let forecast;
  let residuals;
  if (model === 'holt-winters') {
    const full = holtWinters(series, horizon, fitHoltWinters(series));
    forecast = full.forecast;
    residuals = series.slice(SEASON).map((v, i) => v - full.fitted[i + SEASON]);
  } else {
    forecast = seasonalNaive(series, horizon);
    residuals = series.slice(SEASON).map((v, i) => v - series[i]);
  }
  forecast = forecast.map((v) => Math.max(0, v));
  const sigma = std(residuals);

  return {
    model,
    params: model === 'holt-winters' ? { alpha: params.alpha, beta: params.beta, gamma: params.gamma } : null,
    forecast,
    sigma,
    residuals,
    backtest: {
      holdoutDays: HOLDOUT,
      mae: Number(candidates[model].toFixed(3)),
      mase: Number((candidates[model] / naiveScale).toFixed(3)),
      baselineMae: Number(candidates['seasonal-naive'].toFixed(3)),
      // Weighted absolute percentage error on the holdout; accuracy = 1 - WAPE.
      wape: sum(test) > 0 ? Number((candidates[model] / mean(test)).toFixed(3)) : null,
    },
  };
}

/** Reorder point, safety stock, cover and stock-out date for one SKU. */
function inventoryPolicy({ forecast, sigma, onHand, leadTimeDays = 7, serviceLevel = 0.95, now = new Date() }) {
  const z = Z[serviceLevel] || Z[0.95];
  const leadDemand = sum(forecast.slice(0, leadTimeDays));
  const safetyStock = z * sigma * Math.sqrt(leadTimeDays);
  const reorderPoint = leadDemand + safetyStock;

  let remaining = onHand;
  let stockoutDay = null;
  for (let d = 0; d < forecast.length; d++) {
    remaining -= forecast[d];
    if (remaining <= 0) {
      stockoutDay = d + 1;
      break;
    }
  }
  const avgDaily = mean(forecast);
  // Order enough to reach the reorder point plus one lead time of cover.
  const orderUpTo = reorderPoint + avgDaily * leadTimeDays;

  return {
    leadTimeDays,
    serviceLevel,
    safetyStock: Math.ceil(safetyStock),
    reorderPoint: Math.ceil(reorderPoint),
    daysOfCover: avgDaily > 0 ? Number((onHand / avgDaily).toFixed(1)) : null,
    stockoutDate: stockoutDay ? new Date(now.getTime() + stockoutDay * DAY_MS).toISOString().slice(0, 10) : null,
    suggestedOrderQty: onHand <= reorderPoint ? Math.ceil(orderUpTo - onHand) : 0,
  };
}

/** Days whose residual is beyond `k` robust standard deviations (median absolute deviation). */
function detectAnomalies(series, residuals, k = 3.5) {
  const offset = series.length - residuals.length;
  const med = median(residuals);
  const mad = median(residuals.map((r) => Math.abs(r - med))) * 1.4826 || std(residuals) || 1;
  const out = [];
  residuals.forEach((r, i) => {
    const score = (r - med) / mad;
    if (Math.abs(score) > k) out.push({ index: i + offset, value: series[i + offset], score: Number(score.toFixed(2)) });
  });
  return out;
}

function riskLevel(policy, onHand) {
  if (onHand === 0) return 'CRITICAL';
  if (policy.stockoutDate && policy.daysOfCover !== null && policy.daysOfCover <= policy.leadTimeDays) return 'CRITICAL';
  if (onHand <= policy.reorderPoint) return 'HIGH';
  if (policy.daysOfCover !== null && policy.daysOfCover > 120) return 'OVERSTOCK';
  return 'STABLE';
}

module.exports = {
  DAY_MS,
  SEASON,
  HOLDOUT,
  dailySeries,
  seasonalNaive,
  holtWinters,
  fitHoltWinters,
  forecastSeries,
  inventoryPolicy,
  detectAnomalies,
  riskLevel,
};
