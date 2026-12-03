'use strict';

const {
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
  FREIGHT_ROUTES,
  FREIGHT_SELL_MARKUP,
} = require('../renderer/freight-utils');

// A fully-priced ship: both fit volume and fit price known, so it is addable.
const fitted = (vol, price, buyPrice = null) => ({
  fit_volume: vol,
  fit_price: price,
  fit_buy_price: buyPrice,
  packaged_volume: vol,
  min_sell: price,
});

// ── constants ─────────────────────────────────────────────────────────────────

describe('freightWorth', () => {
  const route = FREIGHT_ROUTES.find((r) => r.id === 15);  // P-ZMZV -> Jita
  const fees = { paid: 0.9, tax: 0.0337, broker: 0.03 };
  const item = (name, quantity, unit_volume_m3, buy_unit, sell_unit) =>
    ({ name, quantity, unit_volume_m3, buy_unit, sell_unit });
  const module = item('module', 100, 5, 10_000_000, 11_000_000);
  const hull = item('hull', 10, 15_000, 48_000_000, 50_000_000);

  test('compact goods make the discount less tax and freight', () => {
    const { all, losers } = freightWorth([module], route, fees);
    // 1B buy value: 100M discount - 33.7M tax - 11M reward (10.375M rounded up)
    expect(all.reward).toBe(11_000_000);
    expect(all.instant).toBeCloseTo(55_300_000, 0);
    // 1.1B listed less 6.37% fees, 900M cost and the reward
    expect(all.listed).toBeCloseTo(118_930_000, 0);
    expect(losers).toBe(0);
  });

  test('bulky goods lose ISK, and are left out of winnersOnly', () => {
    const w = freightWorth([module, hull], route, fees);
    expect(w.rows[0].name).toBe('hull');
    expect(w.rows[0].instant).toBeLessThan(0);
    expect(w.losers).toBe(1);
    expect(w.all.instant).toBeLessThan(0);
    expect(w.winnersOnly.instant).toBeCloseTo(55_300_000, 0);
  });

  test('goods we already own only have to cover freight and fees', () => {
    expect(freightWorth([hull], route, { ...fees, paid: 0 }).all.instant).toBeGreaterThan(0);
  });

  test('nothing worth shipping leaves an empty winnersOnly', () => {
    expect(freightWorth([hull], route, fees).winnersOnly).toMatchObject({ vol: 0, reward: 0, instant: 0 });
  });
});

describe('freightCost', () => {
  const route = (id) => FREIGHT_ROUTES.find((r) => r.id === id);

  // Expected rewards were read off the provider's own calculator on 2026-12-03.
  test.each([
    [13, 12_345, 1_234_567_890, 22_000_000],
    [13, 10_000, 1_460_000_000, 23_000_000],  // 22.1M rounds up
    [13, 10_000, 1_450_000_000, 22_000_000],  // exactly 22M stays put
    [13, 1, 1, 1_000_000],
    [22, 1_000, 100_000_000, 11_000_000],     // route with a base price
  ])('matches the calculator (route %i, %i m³, %i ISK)', (id, vol, coll, reward) => {
    expect(freightCost(route(id), vol, coll)).toBe(reward);
  });

  test('an empty shipment costs nothing', () => {
    expect(freightCost(route(13), 0, 0)).toBe(0);
  });

  test('P-ZMZV is the default in both directions', () => {
    expect(freightRoutesFor('import')[0]).toMatchObject({ from: 'Jita', to: 'P-ZMZV' });
    expect(freightRoutesFor('export')[0]).toMatchObject({ from: 'P-ZMZV', to: 'Jita' });
  });
});

// ── freightBlockReason / freightIsAddable ────────────────────────────────────────

describe('freightBlockReason', () => {
  test('a fully-priced ship with a fit is not blocked', () => {
    expect(freightBlockReason(fitted(50000, 100_000_000), true)).toBe('');
  });

  test('no fit in Auth blocks the ship even when hull prices are known', () => {
    const hullOnly = { fit_volume: null, fit_price: null, packaged_volume: 50000, min_sell: 100_000_000 };
    expect(freightBlockReason(hullOnly, false)).toBe('no fit in Auth');
  });

  test('a fit whose items are not all priced blocks with "no price"', () => {
    const unpriced = { fit_volume: 50000, fit_price: null, packaged_volume: 50000, min_sell: 100_000_000 };
    expect(freightBlockReason(unpriced, true)).toBe('no price');
  });

  test('a fit with an unmeasured item blocks with "no volume"', () => {
    const unmeasured = { fit_volume: null, fit_price: 100_000_000, packaged_volume: 50000 };
    expect(freightBlockReason(unmeasured, true)).toBe('no volume');
  });

  test('missing price is reported before missing volume', () => {
    const neither = { fit_volume: null, fit_price: null };
    expect(freightBlockReason(neither, true)).toBe('no price');
  });

  test('a ship with no cache entry at all is blocked, not crashed on', () => {
    expect(freightBlockReason(undefined, true)).toBe('no price');
  });
});

describe('freightIsAddable', () => {
  test('requires both fit volume and fit price', () => {
    expect(freightIsAddable(fitted(50000, 100_000_000))).toBe(true);
    expect(freightIsAddable({ fit_volume: 50000, fit_price: null })).toBe(false);
    expect(freightIsAddable({ fit_volume: null, fit_price: 100_000_000 })).toBe(false);
    expect(freightIsAddable(undefined)).toBe(false);
  });

  test('hull-only figures do not make a ship addable', () => {
    expect(freightIsAddable({ packaged_volume: 50000, min_sell: 100_000_000 })).toBe(false);
  });
});

// ── freightTotals ───────────────────────────────────────────────────────────────

describe('freightTotals', () => {
  test('returns zeroes for an empty qty map', () => {
    expect(freightTotals({}, {})).toEqual({ vol: 0, isk: 0, sellValue: 0, buyValue: 0 });
  });

  test('returns zeroes when every qty is 0', () => {
    const cache = { '123': fitted(50000, 100_000_000) };
    expect(freightTotals({ '123': 0 }, cache)).toEqual({ vol: 0, isk: 0, sellValue: 0, buyValue: 0 });
  });

  test('multiplies fit volume and fit price by quantity', () => {
    const cache = { '123': fitted(50000, 100_000_000) };
    const { vol, isk } = freightTotals({ '123': 3 }, cache);
    expect(vol).toBe(150000);
    expect(isk).toBe(300_000_000);
  });

  test('sums across multiple ships', () => {
    const cache = { '1': fitted(50000, 200_000_000), '2': fitted(10000, 50_000_000) };
    const { vol, isk } = freightTotals({ '1': 2, '2': 4 }, cache);
    expect(vol).toBe(2 * 50000 + 4 * 10000);
    expect(isk).toBe(2 * 200_000_000 + 4 * 50_000_000);
  });

  test('prefers fit figures over the bare hull figures', () => {
    const cache = { '1': { fit_volume: 80000, fit_price: 300_000_000, packaged_volume: 50000, min_sell: 100_000_000 } };
    const { vol, isk } = freightTotals({ '1': 1 }, cache);
    expect(vol).toBe(80000);
    expect(isk).toBe(300_000_000);
  });

  test('falls back to hull figures when the fit total is unknown', () => {
    const cache = { '1': { fit_volume: null, fit_price: null, packaged_volume: 50000, min_sell: 100_000_000 } };
    const { vol, isk } = freightTotals({ '1': 2 }, cache);
    expect(vol).toBe(100000);
    expect(isk).toBe(200_000_000);
  });

  test('sell value counts only fully-priced fits, so the profit line never mixes bases', () => {
    const cache = {
      '1': fitted(50000, 200_000_000),
      '2': { fit_volume: null, fit_price: null, packaged_volume: 10000, min_sell: 50_000_000 },
    };
    const { isk, sellValue } = freightTotals({ '1': 1, '2': 1 }, cache);
    expect(isk).toBe(250_000_000);      // collateral still counts the hull fallback
    expect(sellValue).toBe(200_000_000); // but sell value does not
  });

  test('buy value accumulates fit_buy_price only when present', () => {
    const cache = { '1': fitted(50000, 200_000_000, 150_000_000), '2': fitted(10000, 50_000_000) };
    const { buyValue } = freightTotals({ '1': 2, '2': 3 }, cache);
    expect(buyValue).toBe(300_000_000);
  });

  test('skips ships with no price cache entry', () => {
    const cache = { '1': fitted(50000, 100_000_000) };
    const { vol, isk } = freightTotals({ '1': 1, '2': 5 }, cache);
    expect(vol).toBe(50000);
    expect(isk).toBe(100_000_000);
  });

  test('treats null hull volume and price as 0', () => {
    const cache = { '1': { fit_volume: null, fit_price: null, packaged_volume: null, min_sell: null } };
    expect(freightTotals({ '1': 3 }, cache)).toEqual({ vol: 0, isk: 0, sellValue: 0, buyValue: 0 });
  });
});

// ── freightProfit ───────────────────────────────────────────────────────────────

describe('freightProfit', () => {
  test('applies the sell markup, then subtracts cost and shipping', () => {
    // 5B sell × 1.20 = 6B, less 4B bought, less 400M shipping
    expect(freightProfit(5_000_000_000, 4_000_000_000, 400_000_000)).toBe(1_600_000_000);
  });

  test('goes negative when the margin does not cover shipping', () => {
    expect(freightProfit(1_000_000_000, 1_150_000_000, 400_000_000)).toBe(-350_000_000);
  });

  test('the default markup is 20%', () => {
    expect(FREIGHT_SELL_MARKUP).toBe(1.20);
  });
});

// ── freightFillByPriority ───────────────────────────────────────────────────────

const ship = (id, missing, vol, isk) => ({
  ship_type_id: id,
  missing,
  _cache: fitted(vol, isk),
});

function makeCache(ships) {
  return Object.fromEntries(ships.map((s) => [String(s.ship_type_id), s._cache]));
}

describe('freightFillByPriority', () => {
  test('returns empty object when there are no quotas', () => {
    expect(freightFillByPriority([], {}, false)).toEqual({});
  });

  test('tolerates a null quota list', () => {
    expect(freightFillByPriority(null, {}, false)).toEqual({});
  });

  test('skips ships with no gap when overQuota is false', () => {
    const ships = [ship(1, 0, 50000, 100_000_000)];
    expect(freightFillByPriority(ships, makeCache(ships), false)).toEqual({});
  });

  test('fills the missing count for a single ship', () => {
    const ships = [ship(1, 3, 50000, 100_000_000)];
    expect(freightFillByPriority(ships, makeCache(ships), false, Infinity, Infinity)).toEqual({ '1': 3 });
  });

  test('stops filling when the volume cap is reached', () => {
    const ships = [ship(1, 5, 150000, 100_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), false, 360000, Infinity);
    expect(qty['1']).toBe(2);
  });

  test('stops filling when the ISK cap is reached', () => {
    const ships = [ship(1, 5, 1000, 3_000_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), false, Infinity, 5_000_000_000);
    expect(qty['1']).toBe(1);
  });

  test('fills in priority order, stopping mid-list when full', () => {
    const ships = [ship(1, 2, 150000, 100_000_000), ship(2, 3, 150000, 100_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), false, 360000, Infinity);
    expect(qty['1']).toBe(2);
    expect(qty['2']).toBeUndefined();
  });

  test('partially fills the ship that straddles the limit', () => {
    const ships = [ship(1, 1, 200000, 100_000_000), ship(2, 5, 100000, 100_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), false, 360000, Infinity);
    expect(qty['1']).toBe(1);
    expect(qty['2']).toBe(1);
  });

  test('overQuota=true includes at-quota ships', () => {
    const ships = [ship(1, 0, 50000, 100_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), true, Infinity, Infinity);
    expect(qty['1']).toBe(999);
  });

  test('overQuota=true still respects the volume cap', () => {
    const ships = [ship(1, 0, 150000, 100_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), true, 360000, Infinity);
    expect(qty['1']).toBe(2);
  });

  test('does not exceed the ISK cap across multiple ships', () => {
    const ships = [ship(1, 2, 1000, 2_000_000_000), ship(2, 2, 1000, 2_000_000_000)];
    const qty = freightFillByPriority(ships, makeCache(ships), false, Infinity, 5_000_000_000);
    expect(qty['1']).toBe(2);
    expect(qty['2']).toBeUndefined();
  });

  // ── blocked ships ───────────────────────────────────────────────────────────
  // A haul must never be planned against costs we can't stand behind.

  test('skips a ship with no price cache entry rather than filling it uncapped', () => {
    const ships = [ship(1, 3, 50000, 100_000_000)];
    expect(freightFillByPriority(ships, {}, false)).toEqual({});
  });

  test('skips a ship whose fit has an unpriced item', () => {
    const cache = { '1': { fit_volume: 50000, fit_price: null, packaged_volume: 50000, min_sell: 100_000_000 } };
    expect(freightFillByPriority([ship(1, 3, 50000, 100_000_000)], cache, false)).toEqual({});
  });

  test('skips a ship whose fit volume is unknown', () => {
    const cache = { '1': { fit_volume: null, fit_price: 100_000_000, packaged_volume: 50000 } };
    expect(freightFillByPriority([ship(1, 3, 50000, 100_000_000)], cache, false)).toEqual({});
  });

  test('does not fall back to the bare hull volume and price', () => {
    // Hull figures are present and would fit comfortably, but the fit is unpriced.
    const cache = { '1': { fit_volume: null, fit_price: null, packaged_volume: 1000, min_sell: 1_000_000 } };
    expect(freightFillByPriority([ship(1, 5, 1000, 1_000_000)], cache, false)).toEqual({});
  });

  test('a blocked ship does not consume capacity from the ships after it', () => {
    const ships = [ship(1, 2, 150000, 100_000_000), ship(2, 2, 150000, 100_000_000)];
    const cache = makeCache(ships);
    cache['1'] = { fit_volume: null, fit_price: null, packaged_volume: 150000, min_sell: 100_000_000 };
    const qty = freightFillByPriority(ships, cache, false, 360000, Infinity);
    expect(qty['1']).toBeUndefined();
    expect(qty['2']).toBe(2);
  });

  test('blocked ships are skipped under overQuota too', () => {
    const cache = { '1': { fit_volume: null, fit_price: null, packaged_volume: 50000, min_sell: 100_000_000 } };
    expect(freightFillByPriority([ship(1, 0, 50000, 100_000_000)], cache, true, Infinity, Infinity)).toEqual({});
  });
});

// ── freightClassifySell / freightClassifyBuy ─────────────────────────────────────

describe('freightClassifySell', () => {
  test('a good response yields both numbers and is not a failure', () => {
    expect(freightClassifySell(true, 200, { min_sell: 1000, packaged_volume: 2500 }))
      .toEqual({ minSell: 1000, vol: 2500, failed: false });
  });

  test('a null min_sell is an honest answer, not a failure', () => {
    // The item is simply not on the Jita sell book. Retrying cannot change it.
    expect(freightClassifySell(true, 200, { min_sell: null, packaged_volume: 2500 }))
      .toEqual({ minSell: null, vol: 2500, failed: false });
  });

  test('a null packaged_volume is a failure', () => {
    // Every EVE type has a volume, so a null one means the server's type-info
    // lookup threw and swallowed the error while still returning 200.
    expect(freightClassifySell(true, 200, { min_sell: 1000, packaged_volume: null }))
      .toEqual({ minSell: 1000, vol: null, failed: true });
  });

  test('a non-ok response is a failure', () => {
    expect(freightClassifySell(false, 502, null))
      .toEqual({ minSell: null, vol: null, failed: true });
  });

  test('a network throw, passed as ok=false with no status, is a failure', () => {
    expect(freightClassifySell(false, 0, null))
      .toEqual({ minSell: null, vol: null, failed: true });
  });
});

describe('freightClassifyBuy', () => {
  test('a good response yields the buy price and is not a failure', () => {
    expect(freightClassifyBuy(true, 200, { max_buy: 900 }))
      .toEqual({ maxBuy: 900, failed: false });
  });

  test('a missing max_buy is an honest answer, not a failure', () => {
    expect(freightClassifyBuy(true, 200, { max_buy: null }))
      .toEqual({ maxBuy: null, failed: false });
  });

  test('422 means no Janice key is configured, so it is not retryable', () => {
    // Retrying would fail identically every time and would leave the button
    // permanently offering hundreds of doomed lookups.
    expect(freightClassifyBuy(false, 422, null))
      .toEqual({ maxBuy: null, failed: false });
  });

  test('any other non-ok response is a failure', () => {
    expect(freightClassifyBuy(false, 502, null))
      .toEqual({ maxBuy: null, failed: true });
  });
});
