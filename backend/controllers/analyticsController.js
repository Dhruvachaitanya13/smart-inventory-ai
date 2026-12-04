/**
 * Analytics: inventory KPIs and demand forecasts computed from the signed-in
 * user's products and their real outbound transactions.
 */
const Product = require('../models/Product');
const Transaction = require('../models/Transaction');
const f = require('../services/forecasting');

const HISTORY_DAYS = 120;
const CHART_HISTORY_DAYS = 60;
const RISK_SCORE = { CRITICAL: 95, HIGH: 75, ANOMALY: 60, OVERSTOCK: 40, STABLE: 10 };
const MODELS = ['auto', 'holt-winters', 'seasonal-naive'];

function stringToHslColor(str, s = 70, l = 50) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
  return `hsl(${Math.abs(hash) % 360}, ${s}%, ${l}%)`;
}

const shortDate = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Loads products and their outbound history, grouped by product id. */
async function loadHistory(userId, productFilter = {}) {
  const products = await Product.find({ user: userId, isDeleted: { $ne: true }, ...productFilter }).lean();
  const since = new Date(Date.now() - (HISTORY_DAYS + 1) * f.DAY_MS);
  const tx = await Transaction.find({
    product: { $in: products.map((p) => p._id) },
    type: 'outbound',
    date: { $gte: since },
  }).select('product type quantity date').lean();
  const byProduct = new Map(products.map((p) => [String(p._id), []]));
  tx.forEach((t) => byProduct.get(String(t.product)).push(t));
  return { products, byProduct };
}

/** Forecast + policy for one product, or null when history is too short. */
function analyzeProduct(p, transactions, horizon, modelType) {
  const series = f.dailySeries(transactions, HISTORY_DAYS);
  let result = f.forecastSeries(series, horizon);
  if (!result) return { series, result: null };
  if (modelType === 'seasonal-naive' && result.model !== 'seasonal-naive') {
    const forecast = f.seasonalNaive(series, horizon);
    const residuals = series.slice(f.SEASON).map((v, i) => v - series[i]);
    result = { ...result, model: 'seasonal-naive', forecast, residuals, sigma: Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / residuals.length) };
  }
  const policy = f.inventoryPolicy({
    forecast: result.forecast,
    sigma: result.sigma,
    onHand: p.quantity,
    leadTimeDays: (p.supplier && p.supplier.leadTime) || 7,
  });
  const anomalies = f.detectAnomalies(series, result.residuals).filter((a) => a.index >= series.length - 14);
  return { series, result, policy, anomalies };
}

function actionFor(level, policy) {
  switch (level) {
    case 'CRITICAL': return `Urgent restock: order ${policy.suggestedOrderQty}`;
    case 'HIGH': return `Restock soon: order ${policy.suggestedOrderQty}`;
    case 'OVERSTOCK': return 'Pause purchasing / promote';
    case 'ANOMALY': return 'Investigate demand spike';
    default: return 'Hold';
  }
}

/**
 * @route GET /api/analytics/stats
 */
exports.getStats = async (req, res) => {
  try {
    const products = await Product.find({ user: req.user.id, isDeleted: { $ne: true } }).lean();
    const totalValue = products.reduce((acc, p) => acc + p.price * p.quantity, 0);
    const potentialProfit = products.reduce((acc, p) => acc + (p.price - (p.cost || 0)) * p.quantity, 0);

    const outOfStock = products.filter((p) => p.quantity === 0).length;
    const lowStock = products.filter((p) => p.quantity > 0 && p.quantity <= p.minStockLevel).length;
    const overStock = products.filter((p) => p.quantity >= p.maxStockLevel).length;

    const datasetStats = { demo: 0, import: 0, manual: 0, api: 0 };
    products.forEach((p) => { if (p.source in datasetStats) datasetStats[p.source] += 1; });

    const categoryMap = {};
    products.forEach((p) => { categoryMap[p.category] = (categoryMap[p.category] || 0) + 1; });
    const categoryData = Object.entries(categoryMap)
      .map(([name, value]) => ({ name, value, fill: stringToHslColor(name) }))
      .sort((a, b) => b.value - a.value);

    const healthScore = Math.floor(((products.length - outOfStock - lowStock * 0.5) / Math.max(products.length, 1)) * 100);

    res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      meta: { version: 'v3.0.0' },
      kpi: { totalProducts: products.length, totalValue, potentialRevenue: totalValue, potentialProfit, healthScore },
      segments: { lowStock, outOfStock, overStock },
      datasetStats,
      charts: { categoryData },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to aggregate analytics data.' });
  }
};

/**
 * @route GET /api/analytics/forecast?modelType=auto|holt-winters|seasonal-naive&horizon=30
 * Per-SKU forecasts with reorder points, plus an aggregate demand chart.
 */
exports.getForecast = async (req, res) => {
  try {
    const horizon = Math.min(90, Math.max(7, parseInt(req.query.horizon, 10) || 30));
    const modelType = MODELS.includes(req.query.modelType) ? req.query.modelType : 'auto';
    const { products, byProduct } = await loadHistory(req.user.id);

    const insights = [];
    const modelCounts = {};
    const totalHistory = new Array(HISTORY_DAYS).fill(0);
    const totalForecast = new Array(horizon).fill(0);
    let variance = 0;
    let absErr = 0;
    let volume = 0;

    for (const p of products) {
      const { series, result, policy, anomalies } = analyzeProduct(p, byProduct.get(String(p._id)), horizon, modelType);
      series.forEach((v, i) => { totalHistory[i] += v; });
      if (!result) continue;

      result.forecast.forEach((v, i) => { totalForecast[i] += v; });
      variance += result.sigma ** 2;
      modelCounts[result.model] = (modelCounts[result.model] || 0) + 1;
      if (result.backtest.wape !== null) {
        const holdoutVolume = series.slice(-f.HOLDOUT).reduce((a, b) => a + b, 0);
        absErr += result.backtest.wape * holdoutVolume;
        volume += holdoutVolume;
      }

      let level = f.riskLevel(policy, p.quantity);
      if (level === 'STABLE' && anomalies.length) level = 'ANOMALY';
      const recent = series.slice(-28).reduce((a, b) => a + b, 0) / 28;
      const ahead = result.forecast.slice(0, 28).reduce((a, b) => a + b, 0) / Math.min(28, horizon);

      insights.push({
        id: p._id,
        name: p.name,
        sku: p.sku,
        category: p.category,
        currentStock: p.quantity,
        predictedDemand: Math.round(result.forecast.reduce((a, b) => a + b, 0)),
        recent30: series.slice(-30).reduce((a, b) => a + b, 0),
        next30: Math.round(result.forecast.slice(0, 30).reduce((a, b) => a + b, 0)),
        confidence: result.backtest.wape === null ? 'n/a' : `${Math.max(0, (1 - result.backtest.wape) * 100).toFixed(1)}%`,
        model: result.model,
        backtest: result.backtest,
        policy,
        anomalies: anomalies.length,
        riskLevel: level,
        riskScore: RISK_SCORE[level],
        action: actionFor(level, policy),
        trend: ahead > recent * 1.05 ? 'UP' : ahead < recent * 0.95 ? 'DOWN' : 'FLAT',
      });
    }

    // Aggregate chart: actual units sold per day, then the forecast with a 95% band.
    const today = Date.now();
    const sd = Math.sqrt(variance);
    const timeSeries = [
      ...totalHistory.slice(-CHART_HISTORY_DAYS).map((v, i) => ({
        date: shortDate(today - (CHART_HISTORY_DAYS - i) * f.DAY_MS),
        actual: v,
        predicted: null,
        upperCI: null,
        lowerCI: null,
      })),
      ...totalForecast.map((v, i) => ({
        date: shortDate(today + i * f.DAY_MS),
        actual: null,
        predicted: Math.round(v),
        upperCI: Math.round(v + 1.96 * sd),
        lowerCI: Math.max(0, Math.round(v - 1.96 * sd)),
      })),
    ];

    const selected = Object.entries(modelCounts).map(([m, n]) => `${m} (${n})`).join(', ') || 'none';
    res.status(200).json({
      success: true,
      meta: { generatedAt: new Date(), requestedModel: modelType, horizon, historyDays: HISTORY_DAYS },
      selectedModel: selected,
      accuracy: volume > 0 ? `${Math.max(0, (1 - absErr / volume) * 100).toFixed(1)}%` : 'n/a',
      data: {
        insights: insights.sort((a, b) => b.riskScore - a.riskScore),
        timeSeries,
        summary: {
          totalAnalyzed: insights.length,
          insufficientHistory: products.length - insights.length,
          criticalItems: insights.filter((i) => i.riskLevel === 'CRITICAL').length,
          anomaliesDetected: insights.filter((i) => i.riskLevel === 'ANOMALY').length,
          reorderNow: insights.filter((i) => i.policy.suggestedOrderQty > 0).length,
        },
      },
    });
  } catch (error) {
    console.error(`[analytics] forecast failed: ${error.message}`);
    res.status(500).json({ success: false, message: 'Forecast failed.' });
  }
};
