'use strict';

const crypto = require('crypto');
const { segment } = require('./ai-segmenter');
const { matchProduct, matchPickup, pickupBranch, matchZone, getSurgeTwins, canonicalSize } = require('./matcher');
const { reconcile } = require('./reconciler');

// Confidence thresholds
const HIGH_CONFIDENCE_SCORE = 0.7;

// Staff-price tag — a CSR includes this literal phrase in the order text,
// the same way a coupon code is written in, to mark the whole order as
// staff-priced (zupa-api applies the discount and tags the order
// priceType: "staff" server-side; see resolveOrderPricing). Detected with a
// plain regex rather than left to the AI segmenter, since it drives a real
// discount and must not depend on model inference — and stripped from the
// text before segmentation so it can't leak into notes or confuse product
// matching.
const STAFF_PRICE_TAG_RE = /\bstaff\s*price\b/i;

function generateOrderRef() {
  const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `GT-${date}-${suffix}`;
}

function resolveItem(itemLine) {
  const { raw, productPhrase, sizeToken, qty, statedPrice } = itemLine;

  if (!productPhrase) {
    return {
      raw, productPhrase: '', sizeToken, qty, statedPrice,
      productName: null, sizeName: null, sizeId: null,
      unitPrice: null, lineTotal: null,
      confidence: 'unmatched', match: 'unresolved',
      candidates: [], issue: 'unmatched',
    };
  }

  const candidates = matchProduct(productPhrase, sizeToken, statedPrice, qty);

  if (candidates.length === 0) {
    return {
      raw, productPhrase, sizeToken, qty, statedPrice,
      productName: null, sizeName: null, sizeId: null,
      unitPrice: null, lineTotal: null,
      confidence: 'unmatched', match: 'unresolved',
      candidates: [], issue: 'unmatched',
    };
  }

  const best = candidates[0];

  // Check if the best match is unambiguous:
  // - score high enough
  // - if sizeToken given: only one candidate has that size
  // - if statedPrice given: best has priceMatch
  const isHighConfidence =
    best.score >= HIGH_CONFIDENCE_SCORE &&
    (!statedPrice || best.priceMatch || candidates.filter(c => c.priceMatch).length === 0);

  // Ambiguous only if runner-up is very close AND the top score isn't near-perfect
  const hasAmbiguity =
    candidates.length > 1 &&
    best.score < 0.95 &&
    candidates[1].score >= best.score * 0.85 &&
    !best.priceMatch;

  let issue = null;
  let confidence = 'high';
  let match = 'auto';

  if (!isHighConfidence || hasAmbiguity) {
    confidence = 'low';
    match = 'unresolved';
    issue = 'ambiguous_product';
  }

  // Price mismatch check — statedPrice may be a unit price OR a line total
  if (statedPrice && confidence === 'high') {
    const unitFromTotal = qty > 1 ? Math.round(statedPrice / qty) : null;
    const priceOk = best.price === statedPrice || (unitFromTotal && best.price === unitFromTotal);
    if (!priceOk) {
      confidence = 'low';
      match = 'unresolved';
      issue = 'price_mismatch';
    }
  }

  const unitPrice = best.price;
  const lineTotal = unitPrice * qty;

  return {
    raw, productPhrase, sizeToken, qty, statedPrice,
    productName: best.productName,
    sizeName: best.sizeName,
    sizeId: best.sizeId,
    unitPrice,
    lineTotal,
    confidence,
    match,
    candidates,
    issue,
  };
}

async function parse(rawMessage, restrictBranches) {
  const isStaffPriced = STAFF_PRICE_TAG_RE.test(rawMessage);
  const messageForSegmenting = isStaffPriced
    ? rawMessage.replace(STAFF_PRICE_TAG_RE, " ").trim()
    : rawMessage;
  const seg = await segment(messageForSegmenting);

  // Resolve fulfillment
  let fulfillment = {
    type: seg.fulfillment.type || 'unknown',
    address: seg.fulfillment.address,
    branch: seg.fulfillment.branch,
    zoneId: null,
    zoneName: null,
    fee: seg.fulfillment.statedFee || 0,
    resolved: false,
  };

  if (fulfillment.type === 'pickup') {
    const pickupRow = matchPickup(fulfillment.address, fulfillment.branch, restrictBranches);
    if (pickupRow) {
      fulfillment.zoneId = pickupRow.id;
      fulfillment.zoneName = pickupRow.name;
      fulfillment.fee = 0;
      fulfillment.branch = pickupBranch(pickupRow);
      fulfillment.resolved = true;
    }
  } else if (fulfillment.type === 'delivery' || fulfillment.address) {
    fulfillment.type = 'delivery';
    const zone = matchZone(fulfillment.address, restrictBranches);
    if (zone) {
      fulfillment.zoneId = zone.id;
      fulfillment.zoneName = zone.name;
      fulfillment.branch = zone.branch;
      fulfillment.surgeTwins = getSurgeTwins(zone);
      if (seg.fulfillment.statedFee) {
        // Explicit delivery fee stated — accept it as resolved
        fulfillment.fee = seg.fulfillment.statedFee;
        fulfillment.resolved = true;
      } else {
        // Zone known from address but fee unconfirmed — reconciler will verify from total gap
        fulfillment.fee = 0;
        fulfillment.resolved = false;
      }
    }
  }

  // Resolve items
  const items = seg.itemLines.map((line, index) => ({
    index,
    ...resolveItem(line),
  }));

  // Reconcile totals
  const { reconciliation, fulfillment: updatedFulfillment, itemsSubtotal, orderTotal } = reconcile(
    items,
    fulfillment,
    seg.statedTotal
  );

  // Overall order status
  const hasUnresolved = items.some(item => item.match === 'unresolved') ||
    !updatedFulfillment.resolved ||
    reconciliation.status === 'mismatch';

  const status = hasUnresolved ? 'needs_confirmation' : 'auto_accepted';

  // Normalise recipient: keep only if it has at least a name or phone,
  // and is genuinely distinct from the customer.
  const rec = seg.recipient;
  const recipientIsDistinct = rec && (rec.name || rec.phone) &&
    !(rec.name === seg.customer.name && rec.phone === seg.customer.phone);
  const recipient = recipientIsDistinct ? { name: rec.name || null, phone: rec.phone || null } : null;

  return {
    rawMessage,
    clientReference: generateOrderRef(),
    customer: seg.customer,
    recipient,
    receiptName: seg.receiptName || null,
    couponCode: seg.couponCode || null,
    priceType: isStaffPriced ? "staff" : null,
    fulfillment: updatedFulfillment,
    items,
    statedTotal: seg.statedTotal,
    scheduledDate: seg.scheduledDate || null,
    itemsSubtotal,
    orderTotal,
    reconciliation,
    notes: seg.notes,
    status,
  };
}

module.exports = { parse };
