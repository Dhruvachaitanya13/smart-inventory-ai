# Smart Inventory AI

Inventory management (MERN) with demand forecasting and reorder recommendations computed from each SKU's real sales history.

![Analytics page](docs/analytics.png)

## What it does

- **Inventory**: products scoped per user, with search, pagination, CSV import and export, and soft delete.
- **Demand forecasting** (`backend/services/forecasting.js`): for every SKU, daily outbound units over the last 120 days are fitted with:
  - additive **Holt-Winters** (level, trend and day-of-week seasonality, parameters by grid search);
  - a **seasonal-naive** baseline ("same weekday last week").

  Each SKU keeps whichever model had the lower error on a 14-day holdout. Accuracy is reported as MASE and as 1 − WAPE.
- **Reorder policy**: safety stock = z·σ·√(lead time); reorder point = lead-time demand + safety stock. The app also reports days of cover, a projected stock-out date and a suggested order quantity per SKU.
- **Anomalies**: days whose forecast residual is more than 3.5 robust standard deviations (MAD) from normal.
- **Auth**: JWT as a bearer token or httpOnly cookie, bcrypt passwords, account lockout after repeated failures. Every inventory and analytics route requires login.

On the seeded demo data, Holt-Winters or the baseline beats "same day last week" for most SKUs (shown live on the Analytics page). The demo history is generated: Poisson demand with weekly seasonality, trend, promotions and restocks.

## Run it

**Quickest (no database install):**

```bash
cd backend && npm install && npm run demo   # API on :5001, in-memory MongoDB, seeded account
cd frontend && npm install && npm start     # app on :3000
# log in: demo@smartinventory.dev / demo-password-123
```

**Docker:**

```bash
cp .env.example .env    # set JWT_SECRET
docker compose up --build   # app :3000, API :5001, MongoDB volume
```

After registering, use "Seed demo data" (`POST /api/inventory/seed`). It replaces only your own demo products.

## Tests

```bash
cd backend && npm test                                       # forecaster unit tests + API tests on in-memory MongoDB
cd frontend && CI=true npx react-scripts test --watchAll=false
```

CI runs both suites, builds the frontend, then starts the full Docker Compose stack and smoke-tests it.

## API

| Method | Path | |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | returns a JWT and sets a cookie |
| GET | `/api/inventory` | your products (search, filter, paginate) |
| POST/PUT/DELETE | `/api/inventory[/:id]` | create, update, archive |
| POST | `/api/inventory/seed` | 40 demo SKUs with 120 days of transactions |
| GET | `/api/analytics/stats` | KPIs and category split |
| GET | `/api/analytics/forecast?modelType=auto\|holt-winters\|seasonal-naive&horizon=30` | per-SKU forecast, backtest, reorder policy, aggregate chart |
| GET | `/api/health` | liveness and database status |

## Known gaps

- The frontend has unused-import lint warnings (the build reports them; CI doesn't fail on them).
- Forecasts are univariate per SKU: no price, promotion or holiday features yet.
