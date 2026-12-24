'use strict';

const store   = require('../data/store');
const ALIAS_MAP = require('../data/alias-map.json');

// ── Normalization ─────────────────────────────────────────────────────────────

function normalize(s) {
  return (s || '')
    .toUpperCase()
    .trim()
    .replace(/[''"`]/g, '')
    .replace(/[/\\]+/g, ' ')   // "Eco/Winners" → "Eco Winners"
    .replace(/[-–—]+/g, ' ')
    .replace(/\s+/g, ' ');
}

const STOP_WORDS = new Set(['AND', 'WITH', 'THE', 'OF', 'IN', 'A', 'AN', 'X']);
function tokenize(normalized) {
  return normalized.split(' ').filter(t => t.length >= 2 && !STOP_WORDS.has(t));
}

// ── Product index (rebuilt whenever store data is refreshed) ──────────────────

function buildProductIndex(products) {
  return products.map(p => {
    const n = normalize(p.name);
    return {
      ...p,
      normalized: n,
      tokens: tokenize(n),
      tokensNoBread: tokenize(n.replace(/\bBREAD\b/, '').replace(/\bCAKE\b/, '')),
    };
  });
}

let _productIndex = buildProductIndex(store.getProducts());

// Called by loader.js after a successful API fetch
function refreshIndexes() {
  _productIndex = buildProductIndex(store.getProducts());
}

function getProductIndex() { return _productIndex; }

// ── Product scoring ───────────────────────────────────────────────────────────

// Order-preserving prefix match: each query token must be a prefix of the next
// unmatched product token in sequence. Enables abbreviation-style search:
// "ha ca ha coc" → "Half Carrot x Half Cocobanana" (stop-word "x" already removed)
function sequentialPrefixScore(queryTokens, productTokens) {
  if (queryTokens.length === 0 || productTokens.length === 0) return 0;
  let qi = 0;
  for (let pi = 0; pi < productTokens.length && qi < queryTokens.length; pi++) {
    if (productTokens[pi].startsWith(queryTokens[qi])) qi++;
  }
  if (qi === 0) return 0;
  const ratio = qi / queryTokens.length;
  return ratio === 1 ? 0.95 : ratio * 0.7;
}

function scoreProductMatch(phraseNorm, phraseTokens, product) {
  const prodNorm     = product.normalized;
  const prodTokens   = product.tokens;
  const prodTokensNB = product.tokensNoBread;

  if (phraseNorm === prodNorm) return 1.0;
  if (prodNorm.includes(phraseNorm)) return 0.9;
  const prodNormNB = prodNorm.replace(/\bBREAD\b/, '').replace(/\bCAKE\b/, '').trim();
  if (prodNormNB === phraseNorm || prodNormNB.includes(phraseNorm)) return 0.88;
  // Compressed check: normalize() turns hyphens into spaces (e.g. "Za-yith" → "ZA YITH"),
  // so a query like "zayi" won't be a substring of "ZA YITH YOGHURT".
  // Removing spaces from both sides catches these cross-boundary prefix searches.
  const prodCompact = prodNorm.replace(/\s+/g, '');
  const phraseCompact = phraseNorm.replace(/\s+/g, '');
  if (prodCompact.includes(phraseCompact)) return 0.87;

  if (phraseTokens.length === 0) return 0;

  let matchCount = 0;
  for (const t of phraseTokens) {
    if (prodTokens.includes(t) || prodTokensNB.includes(t)) {
      matchCount += 1;
    } else if (t.length >= 4) {
      const fuzzy = [...prodTokens, ...prodTokensNB].some(pt => pt.startsWith(t) || t.startsWith(pt));
      if (fuzzy) matchCount += 0.8;
    }
  }
  const forwardScore = matchCount / phraseTokens.length;

  let reverseMatch = 0;
  for (const t of prodTokensNB) {
    if (phraseTokens.includes(t)) reverseMatch++;
    else if (t.length >= 4 && phraseTokens.some(pt => pt.startsWith(t) || t.startsWith(pt))) reverseMatch += 0.5;
  }
  const reverseScore = prodTokensNB.length > 0 ? reverseMatch / prodTokensNB.length : 0;

  const tokenScore = Math.min(1, forwardScore * 0.7 + reverseScore * 0.3);
  const seqScore   = Math.max(
    sequentialPrefixScore(phraseTokens, prodTokens),
    sequentialPrefixScore(phraseTokens, prodTokensNB),
  );
  return Math.max(tokenScore, seqScore);
}

// ── Size helpers ──────────────────────────────────────────────────────────────

const SIZE_NORM_MAP = {
  'MINI': 'Mini', 'MIDI': 'Midi', 'REGULAR': 'Regular', 'REG': 'Regular',
  'MAXI': 'Maxi', 'EXTRA LARGE': 'Extra Large', 'EXTRA-LARGE': 'Extra Large',
  'XL': 'Extra Large', 'STANDARD': 'Standard', 'PACK': 'Pack(s)', 'PACKS': 'Pack(s)',
  '6"': '6"', "6''": '6"', '6IN': '6"',
  '8"': '8"', "8''": '8"', '8IN': '8"',
  '10"': '10"', "10''": '10"', '10IN': '10"',
  '12"': '12"', "12''": '12"', '12IN': '12"',
  '14"': '14"', "14''": '14"', '14IN': '14"',
  '25CL': '25CL', '50CL': '50CL', '1L': '1L',
  '1.5L': '1.5L', '2.5L': '2.5L', '3.5L': '3.5L', 'BOWL': 'Bowl',
};

function canonicalSize(sizeToken) {
  if (!sizeToken) return null;
  return SIZE_NORM_MAP[sizeToken.toUpperCase()] || null;
}

function findSize(product, sizeName) {
  if (!sizeName) return null;
  const upper = sizeName.toUpperCase();
  return product.sizes.find(s => s.name.toUpperCase() === upper) || null;
}

// ── Product match ─────────────────────────────────────────────────────────────

function matchProduct(productPhrase, sizeToken, statedPrice, qty, limit = 6) {
  const phraseNorm  = normalize(productPhrase);
  const phraseTokens = tokenize(phraseNorm);
  const canonSize   = canonicalSize(sizeToken);
  const SCORE_THRESHOLD = 0.25;
  const candidates  = [];

  // statedPrice may be a unit price OR a line total; derive both possibilities
  const effectiveQty   = (qty && qty > 1) ? qty : 1;
  const unitFromTotal  = (statedPrice && effectiveQty > 1) ? Math.round(statedPrice / effectiveQty) : null;

  for (const product of _productIndex) {
    if (product.sizes.length === 0) continue;

    const score = scoreProductMatch(phraseNorm, phraseTokens, product);
    if (score < SCORE_THRESHOLD) continue;

    // A size the product doesn't have (e.g. "pack" on a lunch pack that only
    // comes in Standard, "regular" on a pancake) used to drop the product
    // entirely — even when the name was an exact match — leaving the item
    // unmatched. Fall back to its real sizes with a small penalty instead, so
    // a product that does carry the stated size still ranks first.
    const sizedMatches = canonSize
      ? product.sizes.filter(s => s.name.toUpperCase() === canonSize.toUpperCase())
      : product.sizes;
    const sizeFallback = canonSize && sizedMatches.length === 0;
    const targetSizes  = sizeFallback ? product.sizes : sizedMatches;

    for (const size of targetSizes) {
      let skuScore   = sizeFallback ? score - 0.05 : score;
      let priceMatch = false;

      if (statedPrice && size.price === statedPrice) {
        // unit price matches directly
        skuScore   = Math.min(1, skuScore + 0.4);
        priceMatch = true;
      } else if (unitFromTotal && size.price === unitFromTotal) {
        // statedPrice is the line total; unit price matches when divided by qty
        skuScore   = Math.min(1, skuScore + 0.4);
        priceMatch = true;
      } else if (statedPrice && Math.abs(size.price - statedPrice) / statedPrice < 0.05) {
        skuScore = Math.min(1, skuScore + 0.1);
      }

      candidates.push({ productName: product.name, sizeName: size.name, sizeId: size.id, price: size.price, score: skuScore, priceMatch, nameScore: score });
    }
  }

  // score is capped at 1, so a merely similar product with a matching price
  // (e.g. "Super Fried Rice" for "Super Jollof Rice" — same price) used to tie
  // the exact name and win on catalogue order: about half of all CSR
  // hand-corrections in Dec 2026 were this. On a tie, a matching price wins
  // first (strong evidence), then the closer name.
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.priceMatch && !b.priceMatch) return -1;
    if (b.priceMatch && !a.priceMatch) return 1;
    if (b.nameScore !== a.nameScore) return b.nameScore - a.nameScore;
    return 0;
  });

  return candidates.slice(0, limit);
}

// ── Zone matching ─────────────────────────────────────────────────────────────

// restrictBranches: a non-empty array of branch names to restrict to, or
// null/undefined/[] for no restriction (a user with no branch assignment).
function filterByBranch(rows, restrictBranches) {
  if (!restrictBranches || restrictBranches.length === 0) return rows;
  const allowed = new Set(restrictBranches.map(b => b.toLowerCase()));
  return rows.filter(r => allowed.has((r.branch || '').toLowerCase()));
}

// Branch a pickup row collects from. Derived from the row name first — the API
// may not set closestStore on pickup rows — then the loader's branch, then Lekki.
function pickupBranch(row) {
  const name = (row && row.name) || '';
  if (/opebi/i.test(name))    return 'Opebi';
  if (/mainland/i.test(name)) return 'Mainland';
  if (/abuja/i.test(name))    return 'Abuja';
  if (/lekki/i.test(name))    return 'Lekki';
  return (row && row.branch) || 'Lekki';
}

function matchPickup(address, branch, restrictBranches) {
  const pickupRows  = filterByBranch(store.getCities().pickupRows, restrictBranches);
  const upper       = (address || '').toUpperCase();
  const branchUpper = (branch  || '').toUpperCase();

  if (pickupRows.length === 0) return null;
  if (branchUpper === 'OPEBI' || upper.includes('OPEBI')) return pickupRows.find(r => /opebi/i.test(r.name)) || pickupRows[0];
  if (branchUpper === 'ABUJA' || upper.includes('ABUJA')) return pickupRows.find(r => /abuja/i.test(r.name)) || pickupRows[0];
  if (branchUpper === 'LEKKI' || upper.includes('LEKKI')) return pickupRows.find(r => /lekki/i.test(r.name)) || pickupRows[0];
  return pickupRows.find(r => /^pickup$/i.test(r.name)) || pickupRows[0];
}

function matchZone(address, restrictBranches) {
  if (!address) return null;
  const namedZones    = filterByBranch(store.getCities().namedZones, restrictBranches);
  const addressNorm   = normalize(address);
  const addressTokens = tokenize(addressNorm);

  // 1. Alias map (only honored if it doesn't cross the caller's branch restriction)
  const aliasMatches = (alias) =>
    !restrictBranches || restrictBranches.length === 0 ||
    restrictBranches.some(b => b.toLowerCase() === (alias.branch || '').toLowerCase());

  const aliasKey = addressNorm.replace(/[^A-Z0-9\s]/g, '').trim();
  if (ALIAS_MAP[aliasKey] && aliasMatches(ALIAS_MAP[aliasKey])) {
    const alias = ALIAS_MAP[aliasKey];
    return namedZones.find(z => z.id === alias.zoneId) || { id: alias.zoneId, name: alias.zoneName, price: 0, branch: alias.branch, isSurge: false };
  }
  for (const token of addressTokens) {
    if (ALIAS_MAP[token] && aliasMatches(ALIAS_MAP[token])) {
      const alias = ALIAS_MAP[token];
      return namedZones.find(z => z.id === alias.zoneId) || { id: alias.zoneId, name: alias.zoneName, price: 0, branch: alias.branch, isSurge: false };
    }
  }

  // 2. Direct zone match
  let bestScore = 0;
  let bestZone  = null;

  for (const zone of namedZones) {
    if (zone.isSurge) continue;
    const zoneNorm   = zone.normalized;
    const zoneTokens = tokenize(zoneNorm);

    if (zoneNorm === addressNorm) return zone;

    if (zoneNorm.includes(addressNorm) || addressNorm.includes(zoneNorm)) {
      if (0.85 > bestScore) { bestScore = 0.85; bestZone = zone; }
      continue;
    }

    let matches = 0;
    for (const t of addressTokens) { if (zoneTokens.includes(t)) matches++; }
    const score = addressTokens.length > 0 ? matches / addressTokens.length : 0;
    if (score >= 0.5 && score > bestScore) { bestScore = score; bestZone = zone; }
  }

  return bestScore >= 0.5 ? bestZone : null;
}

function getSurgeTwins(baseZone) {
  if (!baseZone || !baseZone.surgeTwinIds) return [];
  const { namedZones } = store.getCities();
  return baseZone.surgeTwinIds.map(id => namedZones.find(z => z.id === id)).filter(Boolean);
}

function getZoneById(id) {
  const { namedZones, rideHailTiers, pickupRows } = store.getCities();
  return namedZones.find(z => z.id === id) || rideHailTiers.find(z => z.id === id) || pickupRows.find(z => z.id === id) || null;
}

module.exports = {
  matchProduct,
  matchPickup,
  pickupBranch,
  matchZone,
  getSurgeTwins,
  getZoneById,
  canonicalSize,
  findSize,
  normalize,
  getProductIndex,
  refreshIndexes,
  get namedZones()    { return store.getCities().namedZones; },
  get rideHailTiers() { return store.getCities().rideHailTiers; },
  get pickupRows()    { return store.getCities().pickupRows; },
  ALIAS_MAP,
};
