'use strict';

// Courier routes + pure haul-planning maths, shared by the Freight, Liquidation
// and PI tabs (loaded as a plain script before app.js) and the Jest suite. Keep this the single source of truth —
// app.js used to carry its own copy of the fill loop, which drifted.

const FREIGHT_PROVIDER = 'Inordinate Logistics';
const FREIGHT_CALCULATOR_URL = 'https://aa.beancursion.org/freight/calculator';
const FREIGHT_ACCEPT_DAYS = 7;    // contract expiration the calculator asks for
const FREIGHT_DELIVER_DAYS = 3;   // "days to complete"

// Standard routes as listed on the provider's calculator (read 2026-12-03; the
// id is the calculator's own route id). Reward = base + per_m3 × volume +
// collateral_pct % of collateral, rounded up to the next 1M ISK. Rush routes are
// left out: they are only quoted while one of the provider's pilots is online.
// The first route matching a direction is that direction's default.
const FREIGHT_ROUTES = [
  { id: 13, from: 'Jita', to: 'P-ZMZV', base: 0, per_m3: 750, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
  { id: 17, from: 'Jita', to: '3-FKCZ', base: 0, per_m3: 750, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
  { id: 21, from: 'Jita', to: 'YW-SYT', base: 0, per_m3: 750, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
  { id: 15, from: 'P-ZMZV', to: 'Jita', base: 0, per_m3: 750, collateral_pct: 1, max_volume: 125_000, max_collateral: 50_000_000_000 },
  { id: 3, from: '3-FKCZ', to: 'Jita', base: 0, per_m3: 750, collateral_pct: 1, max_volume: 125_000, max_collateral: 50_000_000_000 },
  { id: 14, from: 'Amarr', to: 'P-ZMZV', base: 0, per_m3: 350, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
  { id: 19, from: 'Amarr', to: '3-FKCZ', base: 0, per_m3: 350, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
  { id: 16, from: 'P-ZMZV', to: 'Amarr', base: 0, per_m3: 350, collateral_pct: 1, max_volume: 125_000, max_collateral: 50_000_000_000 },
  { id: 18, from: '3-FKCZ', to: 'Amarr', base: 0, per_m3: 350, collateral_pct: 1, max_volume: 125_000, max_collateral: 50_000_000_000 },
  { id: 12, from: '3-FKCZ', to: 'P-ZMZV', both_ways: true, base: 0, per_m3: 100, collateral_pct: 1, max_volume: 1_197_000, max_collateral: 50_000_000_000 },
  { id: 22, from: 'P-ZMZV', to: 'YW-SYT', both_ways: true, base: 9_728_000, per_m3: 0, collateral_pct: 1, max_volume: 350_000, max_collateral: 50_000_000_000 },
];

function freightRouteLabel(r) {
  return `${r.from} ${r.both_ways ? '↔' : '→'} ${r.to}`;
}

/** Routes out of Jita ('import'), into Jita ('export'), or all of them. */
function freightRoutesFor(direction) {
  if (direction === 'import') return FREIGHT_ROUTES.filter((r) => r.from === 'Jita');
  if (direction === 'export') return FREIGHT_ROUTES.filter((r) => r.to === 'Jita');
  return FREIGHT_ROUTES;
}

/**
 * Courier reward for a shipment. Mirrors `courier_cost` in python/liquidation.py.
 * An empty shipment costs nothing.
 */
function freightCost(route, volume, collateral) {
  if (!route || (!(volume > 0) && !(collateral > 0))) return 0;
  const raw = route.base + route.per_m3 * (volume || 0) + (route.collateral_pct / 100) * (collateral || 0);
  return Math.ceil(Math.round(raw) / 1_000_000) * 1_000_000 || 1_000_000;
}

const FREIGHT_SELL_MARKUP = 1.20;              // what the alliance sells fits at

/**
 * Why a ship can't be added to a haul, or '' when it can.
 *
 * A haul is only planned against numbers we can stand behind: both the full
 * fit volume and the full fit price must be known. A hull-only fallback would
 * understate the real cost, so it is deliberately not used here.
 */
function freightBlockReason(priceEntry, hasFit) {
  if (!hasFit) return 'no fit in Auth';
  if (priceEntry?.fit_price == null) return 'no price';
  if (priceEntry?.fit_volume == null) return 'no volume';
  return '';
}

/**
 * Is a pasted inventory worth shipping and selling at the route's destination?
 *
 * `items` are `{name, quantity, unit_volume_m3, buy_unit, sell_unit}` at that
 * hub; `paid` / `tax` / `broker` are fractions (0.9 = bought at 90% of Jita buy,
 * 0 = already ours). Collateral is the Jita buy value. `instant` sells into buy
 * orders, `listed` puts up sell orders. Row profits carry their own share of the
 * freight; the totals use the real reward, which rounds up to the next 1M ISK.
 */
function freightWorth(items, route, { paid, tax, broker }) {
  const rows = items.map((i) => {
    const vol = i.quantity * i.unit_volume_m3;
    const buy = i.quantity * i.buy_unit;
    const sell = i.quantity * i.sell_unit;
    const cost = buy * paid;
    const ship = route.per_m3 * vol + (route.collateral_pct / 100) * buy;
    return {
      ...i, vol, buy, cost,
      instantGross: buy * (1 - tax) - cost,
      listedGross: sell * (1 - tax - broker) - cost,
      instant: buy * (1 - tax) - cost - ship,
      listed: sell * (1 - tax - broker) - cost - ship,
    };
  });
  const total = (list) => {
    const sum = (key) => list.reduce((n, r) => n + r[key], 0);
    const vol = sum('vol');
    const collateral = sum('buy');
    const reward = freightCost(route, vol, collateral);
    return {
      vol, collateral, reward, cost: sum('cost'),
      instant: sum('instantGross') - reward,
      listed: sum('listedGross') - reward,
    };
  };
  const winners = rows.filter((r) => r.instant > 0);
  return {
    rows: rows.sort((a, b) => a.instant - b.instant),
    losers: rows.length - winners.length,
    all: total(rows),
    winnersOnly: total(winners),
  };
}

/** True when a ship has both a full fit volume and a full fit price. */
function freightIsAddable(priceEntry) {
  return priceEntry?.fit_volume != null && priceEntry?.fit_price != null;
}

/**
 * Running totals for the sticky header.
 *
 * `vol`/`isk` fall back to the bare hull figures so the caps still count
 * something for any row that predates a price lookup; `sellValue`/`buyValue`
 * only count fully-priced fits, since the profit line must not mix the two.
 */
function freightTotals(qty, priceCache) {
  let vol = 0, isk = 0, sellValue = 0, buyValue = 0;
  for (const [tid, q] of Object.entries(qty || {})) {
    if (!q) continue;
    const p = priceCache[tid];
    if (!p) continue;
    vol += q * (p.fit_volume != null ? p.fit_volume : (p.packaged_volume || 0));
    isk += q * (p.fit_price != null ? p.fit_price : (p.min_sell || 0));
    if (p.fit_price != null) sellValue += q * p.fit_price;
    if (p.fit_buy_price != null) buyValue += q * p.fit_buy_price;
  }
  return { vol, isk, sellValue, buyValue };
}

/** Estimated profit on a haul: what it sells for, less what it cost and shipping. */
function freightProfit(sellValue, buyValue, shipping, markup = FREIGHT_SELL_MARKUP) {
  return (sellValue * markup) - buyValue - shipping;
}

/**
 * Greedily fill a haul in quota (priority) order until a cap is hit.
 *
 * Ships without a full fit volume and price are skipped entirely — they are
 * the same rows the table locks to 0.
 */
function freightFillByPriority(quotas, priceCache, overQuota, maxVol, maxIsk) {
  const qty = {};
  let vol = 0, isk = 0;
  for (const q of quotas || []) {
    const missing = Number(q.missing) || 0;
    if (!overQuota && missing <= 0) continue;
    const tid = String(q.ship_type_id);
    const p = priceCache[tid];
    if (!freightIsAddable(p)) continue;
    const unitVol = p.fit_volume;
    const unitIsk = p.fit_price;
    let canFit = overQuota ? 999 : missing;
    if (unitVol > 0) canFit = Math.min(canFit, Math.floor((maxVol - vol) / unitVol));
    if (unitIsk > 0) canFit = Math.min(canFit, Math.floor((maxIsk - isk) / unitIsk));
    if (canFit <= 0) continue;
    qty[tid] = canFit;
    vol += canFit * unitVol;
    isk += canFit * unitIsk;
  }
  return qty;
}

/**
 * Read a /api/market/jita-sell response, separating a real failure from a null
 * we should believe.
 *
 * A null `min_sell` is honest: the item has no Jita sell order. A null
 * `packaged_volume` is not — every type has a volume, so it only appears when
 * the server's type-info lookup threw and swallowed the error behind a 200.
 * Only failures are worth retrying.
 */
function freightClassifySell(ok, status, data) {
  if (!ok) return { minSell: null, vol: null, failed: true };
  const minSell = data?.min_sell ?? null;
  const vol = data?.packaged_volume ?? null;
  return { minSell, vol, failed: vol == null };
}

/**
 * Read a /api/market/jita-buy response.
 *
 * 422 is the server saying no Janice API key is configured. That is a settled
 * answer rather than a blip: without this case every item on a keyless install
 * would count as failed and the retry button would offer hundreds of lookups
 * that can only fail again.
 */
function freightClassifyBuy(ok, status, data) {
  if (!ok) return { maxBuy: null, failed: status !== 422 };
  return { maxBuy: data?.max_buy ?? null, failed: false };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    freightTotals,
    freightFillByPriority,
    freightBlockReason,
    freightIsAddable,
    freightProfit,
    freightClassifySell,
    freightClassifyBuy,
    freightCost,
    freightWorth,
    freightRoutesFor,
    freightRouteLabel,
    FREIGHT_ROUTES,
    FREIGHT_SELL_MARKUP,
  };
}
