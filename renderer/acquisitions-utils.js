'use strict';

// Pure inventory-merge maths for the Acquisitions tab, shared by the renderer
// (loaded as a plain script before app.js) and the Jest suite. Kept out of
// app.js so it can be unit-tested without a DOM.

const ACQ_HULL_CATEGORY_ID = 6;  // EVE inventory category for ships

/**
 * Merge a freshly-parsed list into the existing inventory.
 *
 * Everything is keyed by type_id. A parsed item that matches something already
 * held sums its quantity onto the stored entry; a new type_id is appended. The
 * merged set is then re-split into hulls (category 6) and modules, matching how
 * the tab partitions a plain parse.
 *
 * Existing hull/module entries and parsed items share the shape
 * {type_id, name, quantity, category_id}. Returns the two lists plus counts of
 * how many distinct types were newly added vs. topped up, for the status line.
 */
function mergeInventory(existingHulls, existingItems, parsedItems) {
  const byId = new Map();
  for (const it of [...(existingHulls || []), ...(existingItems || [])]) {
    if (it.type_id == null) continue;
    byId.set(String(it.type_id), { ...it, quantity: Number(it.quantity) || 0 });
    if (it.locations) byId.get(String(it.type_id)).locations = it.locations.map((l) => ({ ...l }));
  }
  const existingIds = new Set(byId.keys());

  for (const it of parsedItems || []) {
    if (it.type_id == null) continue;
    const id = String(it.type_id);
    const qty = Number(it.quantity) || 0;
    const cur = byId.get(id);
    if (cur) {
      cur.quantity += qty;
      if (it.locations?.length) cur.locations = addLocations(cur.locations, it.locations);
    } else {
      const added = {
        type_id: it.type_id,
        name: it.name,
        quantity: qty,
        category_id: it.category_id ?? null,
      };
      if (it.locations?.length) added.locations = it.locations.map((l) => ({ ...l }));
      byId.set(id, added);
    }
  }

  // Count distinct parsed types as new vs. updated (a type pasted twice counts once).
  let newTypes = 0;
  let updatedTypes = 0;
  const countedNew = new Set();
  for (const it of parsedItems || []) {
    if (it.type_id == null) continue;
    const id = String(it.type_id);
    if (existingIds.has(id)) {
      // updated — but only tally each distinct type once
      if (!countedNew.has('u:' + id)) { updatedTypes += 1; countedNew.add('u:' + id); }
    } else if (!countedNew.has('n:' + id)) {
      newTypes += 1;
      countedNew.add('n:' + id);
    }
  }

  const merged = [...byId.values()];
  return {
    hulls: merged.filter((it) => it.category_id === ACQ_HULL_CATEGORY_ID),
    items: merged.filter((it) => it.category_id !== ACQ_HULL_CATEGORY_ID),
    newTypes,
    updatedTypes,
  };
}

/**
 * Sum two per-division breakdowns ([{name, quantity}]) by division name,
 * returning a new array. Neither input is mutated.
 */
function addLocations(base, extra) {
  const out = (base || []).map((l) => ({ ...l }));
  for (const l of extra || []) {
    const hit = out.find((o) => o.name === l.name);
    if (hit) hit.quantity += l.quantity;
    else out.push({ ...l });
  }
  return out;
}

/**
 * Corp hangar contents for the selected divisions, collapsed to one row per
 * type_id. Hulls also carry `locations` — [{name, quantity}] per division, in
 * hangar order — so the Contracts tab can say where each one sits. Modules skip
 * the breakdown: nothing shows it, and it would bloat the saved/pushed inventory.
 */
function collapseHangarItems(hangars, selectedFlags) {
  const selected = new Set((selectedFlags || []).map(canonicalHangarFlag));
  const byId = new Map();
  for (const h of hangars || []) {
    if (!selected.has(canonicalHangarFlag(h.flag))) continue;
    for (const it of h.items || []) {
      const id = String(it.type_id);
      const qty = Number(it.quantity) || 0;
      let row = byId.get(id);
      if (!row) {
        row = { ...it, quantity: 0 };
        if (it.category_id === ACQ_HULL_CATEGORY_ID) row.locations = [];
        byId.set(id, row);
      }
      row.quantity += qty;
      if (row.locations) {
        const loc = row.locations.find((l) => l.name === h.name);
        if (loc) loc.quantity += qty;
        else row.locations.push({ name: h.name, quantity: qty });
      }
    }
  }
  return [...byId.values()];
}

/**
 * "Corp Hangar 2 ×2 · Corp Hangar 5 ×1" for a stored hull row. Quantity the
 * breakdown doesn't account for (pasted hulls, or hulls added after the last
 * corp import) is shown as unknown rather than dropped. '' when the hull has no
 * location data at all.
 */
function formatHullLocations(hull) {
  const locs = hull?.locations;
  if (!locs?.length) return '';
  const parts = locs.map((l) => `${l.name} ×${l.quantity}`);
  const unknown = (Number(hull.quantity) || 0) - locs.reduce((n, l) => n + l.quantity, 0);
  if (unknown > 0) parts.push(`Unknown location ×${unknown}`);
  return parts.join(' · ');
}

/** Split a flat parsed list into hulls vs. modules, the plain (replace) partition. */
function splitInventory(parsedItems) {
  const all = parsedItems || [];
  return {
    hulls: all.filter((it) => it.category_id === ACQ_HULL_CATEGORY_ID),
    items: all.filter((it) => it.category_id !== ACQ_HULL_CATEGORY_ID),
  };
}

/**
 * Render hulls + items as Janice-format paste text: "Name xQty", one per
 * line, hulls first. Used to refill the Acquisitions paste box with an
 * export of the current inventory when the user clicks Add/Replace on an
 * empty box instead of pasting something new.
 */
function formatJaniceExport(hulls, items) {
  return [...(hulls || []), ...(items || [])]
    .map((it) => `${it.name} x${it.quantity}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Build finder — which quota ships this inventory can actually deliver.
// Design: docs/superpowers/specs/2026-07-24-acquisitions-build-finder-design.md
// ---------------------------------------------------------------------------

// Fraction of a fit's required units that must already be in inventory before
// the remainder is worth buying on the UEXO market. Constant by design.
const ACQ_MARKET_THRESHOLD = 0.8;

const ACQ_MODES = {
  FULL: 'full',
  FITS_NO_HULL: 'fitsNoHull',
  MARKET: 'marketCompletable',
};

/** Flatten the page's hulls + modules into one type_id -> quantity map. */
function buildPool(hulls, items) {
  const pool = new Map();
  for (const row of [...(hulls || []), ...(items || [])]) {
    if (row?.type_id == null) continue;
    const key = String(row.type_id);
    pool.set(key, (pool.get(key) || 0) + (Number(row.quantity) || 0));
  }
  return pool;
}

/**
 * A fit's module requirements as type_id -> units.
 *
 * The hull row is always dropped: fits list their own hull, and leaving it in
 * would make every build demand a second one. This deliberately does NOT use
 * app.js's fitItemsForReadiness, which only strips the hull when the
 * excludeHulls display toggle is on — a UI preference must not change which
 * ships come out buildable.
 */
function fitModuleUnits(fit) {
  const units = new Map();
  let unevaluatable = false;
  const hullKey = fit?.hullTypeId != null ? String(fit.hullTypeId) : null;
  for (const item of fit?.items || []) {
    if (item?.typeId == null) { unevaluatable = true; continue; }
    const key = String(item.typeId);
    if (key === hullKey) continue;
    units.set(key, (units.get(key) || 0) + (Number(item.qty) || 0));
  }
  return { units, unevaluatable };
}

/**
 * Test one build of one ship against the pool as it currently stands.
 *
 * Pure: never mutates `pool`. The caller deducts on acceptance, which is what
 * stops two ships being promised the same module.
 */
function evaluateBuild({ pool, hullTypeId, units, mode, market, threshold = ACQ_MARKET_THRESHOLD }) {
  const hullKey = hullTypeId != null ? String(hullTypeId) : null;
  const hullPresent = hullKey != null && (pool.get(hullKey) || 0) >= 1;

  let required = 0;
  let held = 0;
  const missing = [];
  for (const [tid, need] of units) {
    const have = Math.min(pool.get(tid) || 0, need);
    required += need;
    held += have;
    if (have < need) missing.push({ type_id: tid, qty: need - have });
  }
  const coverage = required === 0 ? 1 : held / required;

  let ok;
  if (mode === ACQ_MODES.FULL) {
    ok = hullPresent && missing.length === 0;
  } else if (mode === ACQ_MODES.FITS_NO_HULL) {
    ok = !hullPresent && missing.length === 0;
  } else {
    // Every shortfall must be buyable in the quantity needed — a type that is
    // listed but nearly sold out does not make the build completable.
    const buyable = missing.every((m) => {
      const byType = market?.by_type || {};
      const entry = byType[m.type_id] || byType[Number(m.type_id)];
      return !!entry && (entry.total_volume || 0) >= m.qty;
    });
    ok = hullPresent && coverage >= threshold && buyable;
  }

  return { ok, hullPresent, coverage, missing };
}

/**
 * Walk targets in priority order, building what the remaining pool allows.
 *
 * Works on a copy of the pool, so each mode can be run from the same starting
 * inventory. In FITS_NO_HULL a hull that IS available is consumed along with
 * its modules: that unit is a complete build, not a hull-less one, and its
 * modules must not be offered again as a spare set.
 */
function planAcquisitions({ pool, targets, mode, market, threshold = ACQ_MARKET_THRESHOLD }) {
  const remaining = new Map(pool);
  const builds = [];
  const blocked = [];

  const take = (tid, qty) => remaining.set(tid, (remaining.get(tid) || 0) - qty);

  for (const t of targets || []) {
    if ((t.needed || 0) <= 0) continue;
    if (t.unevaluatable) {
      blocked.push({
        shipTypeId: t.shipTypeId, shipName: t.shipName, fitName: t.fitName,
        reason: 'unevaluatable',
      });
      continue;
    }

    let made = 0;
    for (let i = 0; i < t.needed; i += 1) {
      const r = evaluateBuild({
        pool: remaining, hullTypeId: t.shipTypeId, units: t.units, mode, market, threshold,
      });

      // A hull-backed unit in FITS_NO_HULL mode is a full build: consume it and
      // move on, so its modules are not re-reported as a spare fit.
      if (mode === ACQ_MODES.FITS_NO_HULL && r.hullPresent && r.missing.length === 0) {
        take(String(t.shipTypeId), 1);
        for (const [tid, need] of t.units) take(tid, need);
        continue;
      }
      if (!r.ok) break;

      if (mode !== ACQ_MODES.FITS_NO_HULL) take(String(t.shipTypeId), 1);
      for (const [tid, need] of t.units) {
        take(tid, Math.min(remaining.get(tid) || 0, need));
      }
      builds.push({
        shipTypeId: t.shipTypeId, shipName: t.shipName, fitName: t.fitName,
        missing: r.missing, coverage: r.coverage,
      });
      made += 1;
    }

    if (made === 0) {
      blocked.push({
        shipTypeId: t.shipTypeId, shipName: t.shipName, fitName: t.fitName,
        reason: 'no-match',
      });
    }
  }

  return { builds, blocked };
}

/**
 * Turn the contracts scan's quota rows into allocator targets, in quota order.
 *
 * Fit selection follows the convention already used in app.js: prefer a fit
 * whose name equals the quota's, else the first fit registered for that hull.
 * A quota with no fit at all is unevaluatable — we cannot know what it needs.
 */
function buildTargets(quotas, fitsById) {
  const byHull = new Map();
  for (const fit of Object.values(fitsById || {})) {
    if (fit?.hullTypeId == null) continue;
    const key = String(fit.hullTypeId);
    if (!byHull.has(key)) byHull.set(key, []);
    byHull.get(key).push(fit);
  }

  return (quotas || []).map((q) => {
    const key = String(q.ship_type_id);
    const candidates = byHull.get(key) || [];
    const fit = candidates.find((f) => f.name === q.name) || candidates[0] || null;
    const { units, unevaluatable } = fit
      ? fitModuleUnits(fit)
      : { units: new Map(), unevaluatable: true };
    return {
      shipTypeId: q.ship_type_id,
      shipName: fit?.hullName || q.name || String(q.ship_type_id),
      fitName: fit?.name || null,
      needed: Number(q.missing) || 0,
      quota: Number(q.required) || 0,
      units,
      unevaluatable,
    };
  });
}

/**
 * Compute coverage fraction and estimated ISK gap for one target against a
 * pool snapshot. Returns data for Section 3 (shopping candidates) and
 * Section 4 (out of reach) of the Hull Completion Analysis.
 *
 * @param {object} target   - One entry from buildTargets() output
 * @param {Map}    pool     - Mutable pool snapshot (not consumed — pure read)
 * @param {object|null} market - aaState.market (may be null if market not loaded)
 * @returns {{
 *   coverage: number,       // 0–1 fraction of module units held
 *   gapIsk: number,         // sum of short_qty × UEXO min_price for each missing item
 *   items: Array<{          // one row per item short
 *     type_id: string,
 *     need: number,
 *     have: number,
 *     short: number,
 *     price: number,        // UEXO min_price (0 if not in market)
 *     onMarket: boolean,    // true if UEXO has >= short qty
 *   }>
 * }}
 */
function computeShoppingGap(target, pool, market) {
  let required = 0;
  let held = 0;
  let gapIsk = 0;
  const items = [];
  const byType = market?.by_type || {};

  for (const [tid, need] of target.units) {
    const have = Math.min(pool.get(tid) || 0, need);
    const short = need - have;
    required += need;
    held += have;
    const entry = byType[tid] || byType[Number(tid)] || {};
    const price = entry.min_price || 0;
    const qty = entry.total_volume || 0;
    const onMarket = !!entry && qty >= short;
    if (short > 0) {
      gapIsk += price * short;
      items.push({ type_id: tid, need, have, short, price, qty, onMarket });
    }
  }

  const coverage = required === 0 ? 1 : held / required;
  return { coverage, gapIsk, items };
}

// ---------------------------------------------------------------------------
// Hangar-division filtering — shared by the Acquisitions and Stockpile ESI
// scans. ESI's HangarAll (older/simple corp hangar setups) and CorpSAG1 (the
// modern flag) both mean "Division 1"; canonicalHangarFlag collapses them so
// a saved selection matches regardless of which flag a given corp reports.
// ---------------------------------------------------------------------------

function canonicalHangarFlag(flag) {
  return flag === 'HangarAll' ? 'CorpSAG1' : flag;
}

/** Flatten the items of every hangar whose flag is in `selectedFlags`. */
function filterItemsByHangar(hangars, selectedFlags) {
  const selected = new Set((selectedFlags || []).map(canonicalHangarFlag));
  return (hangars || [])
    .filter((h) => selected.has(canonicalHangarFlag(h.flag)))
    .flatMap((h) => h.items || []);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mergeInventory, splitInventory, formatJaniceExport, ACQ_HULL_CATEGORY_ID,
    ACQ_MARKET_THRESHOLD, ACQ_MODES, buildPool, fitModuleUnits, evaluateBuild,
    planAcquisitions, buildTargets, computeShoppingGap,
    canonicalHangarFlag, filterItemsByHangar, collapseHangarItems, formatHullLocations,
  };
}
