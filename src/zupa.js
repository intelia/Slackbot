"use strict";

const path = require("path");
const SystemProducts = require(path.join(__dirname, "..", "systemProducts"));
const store = require("./data/store");
const { getUserBranches } = require("./data/db");

// Resolves the Zupa branch UUID to send as the X-Branch-Id header.
// Prefers the order's own branch (e.g. order.fulfillment.branch); falls back to
// the acting CSR's assigned branch when they have exactly one (ambiguous with
// 0 or 2+, so no header is sent in that case). Returns null if nothing resolves.
function resolveBranchId({ branch, slackUserId } = {}) {
  if (branch) {
    const id = store.getBranchId(branch);
    if (id) return id;
  }
  if (slackUserId) {
    const csrBranches = getUserBranches(slackUserId);
    if (csrBranches.length === 1) return store.getBranchId(csrBranches[0]);
  }
  return null;
}

// Convert local phone format (09028920538) to international (+2349028920538)
function formatPhone(phone) {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("0") && digits.length === 11)
    return "+234" + digits.slice(1);
  if (digits.startsWith("234") && digits.length === 13) return "+" + digits;
  return phone;
}

// Build the payload expected by SystemProducts.createOrder
function buildZupaPayload(order) {
  const specialNoteParts = [];
  if (order.notes && order.notes.length > 0)
    specialNoteParts.push(order.notes.join(" "));
  if (order.customer.instagram)
    specialNoteParts.push(`IG: ${order.customer.instagram}`);

  const isPickup = order.fulfillment.type === "pickup";

  return {
    clientReference: order.clientReference || null,
    customer: {
      name: order.customer.name || null,
      phoneNumber: formatPhone(order.customer.phone),
    },
    ...(order.recipient &&
      (order.recipient.name || order.recipient.phone) && {
        recipient: {
          name: order.recipient.name || null,
          phoneNumber: formatPhone(order.recipient.phone),
        },
      }),
    order: {
      amount: order.orderTotal,
      specialNote: specialNoteParts.join(" | ") || "",
      items: order.items.map((item) => ({
        productId: item.sizeId, // size-level UUID is the Zupa join key
        quantity: item.qty,
        price: item.unitPrice,
      })),
      ...(order.scheduledDate && { deliveryDate: order.scheduledDate }),
      ...(order.couponCode && { couponCode: order.couponCode }),
      ...(order.priceType && { priceType: order.priceType }),
      ...(order.paymentData?.combined
        ? {
            paymentReference: (order.paymentData.payments || []).map(
              (p) => p.transactionRef,
            ),
          }
        : order.paymentData?.transactionRef
          ? { paymentReference: order.paymentData.transactionRef }
          : {}),
    },
    address: {
      deliveryAddress: isPickup ? null : order.fulfillment.address || null,
      isPickup,
      cityId: order.fulfillment.zoneId || null,
      pickupStore: isPickup
        ? (order.fulfillment.branch || "lekki").toLowerCase()
        : undefined,
    },
  };
}

async function pushToZupa(order, confirmedBy) {
  const payload = buildZupaPayload(order);

  console.log(
    `[Zupa] Pushing order confirmed by ${confirmedBy}:`,
    JSON.stringify(payload, null, 2),
  );

  const branchId = resolveBranchId({ branch: order.fulfillment?.branch, slackUserId: confirmedBy });
  const res = await SystemProducts.createOrder(payload, branchId);

  if (!res) throw new Error("No response from Zupa API");
  if (res.status === "error")
    throw new Error(res.message || "Zupa API returned an error");

  return {
    payload,
    zupaOrderId: res.id || res.orderId || res.data?.id || null,
    orderNumber: res.orderNumber,
    raw: res,
  };
}

// ── Order modification ────────────────────────────────────────────────────────

function buildModPayload(confirmedOrder, mod) {
  const payload = { orderNumber: confirmedOrder.orderNumber };

  if (mod.newName || mod.newPhone) {
    payload.updateCustomer = {};
    if (mod.newName) payload.updateCustomer.name = mod.newName;
    if (mod.newPhone)
      payload.updateCustomer.phoneNumber = formatPhone(mod.newPhone);
  }

  if (mod.addItems.length > 0) {
    payload.addItems = mod.addItems.map((i) => ({
      productId: i.sizeId,
      quantity: i.qty,
      price: i.unitPrice,
    }));
  }

  if (mod.removeItems.length > 0) {
    payload.removeItems = mod.removeItems.map((i) => ({ productId: i.sizeId }));
  }

  if (mod.newZoneId) {
    payload.updateAddress = {
      deliveryAddress: mod.newAddress,
      cityId: mod.newZoneId,
    };
  }

  if (mod.newScheduledDate) {
    payload.deliveryDate = mod.newScheduledDate;
  }

  if (mod.newRecipient && (mod.newRecipient.name || mod.newRecipient.phone)) {
    payload.recipient = {
      name: mod.newRecipient.name || null,
      phoneNumber: formatPhone(mod.newRecipient.phone),
    };
  }

  return payload;
}

async function pushModification(confirmedOrder, mod, modifiedBy) {
  const payload = buildModPayload(confirmedOrder, mod);

  console.log(
    `[Zupa] Pushing modification for ${confirmedOrder.orderNumber} by ${modifiedBy}:`,
    JSON.stringify(payload, null, 2),
  );

  const branchId = resolveBranchId({ branch: confirmedOrder.fulfillment?.branch, slackUserId: modifiedBy });
  const res = await SystemProducts.modifyOrder(payload, branchId);
  if (!res) throw new Error("No response from Zupa API");
  if (res.status === "error")
    throw new Error(res.message || "Zupa API returned an error");

  return { payload, raw: res };
}

// ── Payment verification & OTP ────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Retries on gateway-level failures (502/503/504, or the fetch itself throwing
// — e.g. a timeout/connection reset) since those are transient upstream blips,
// not something the caller's input caused. Does not retry on any other status
// (including 4xx) since those won't change on a retry.
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const PAYMENT_FETCH_RETRIES = 2;
const PAYMENT_FETCH_RETRY_DELAY_MS = 500;

async function paymentFetch(endpoint, body, branchId = null) {
  const url = `${process.env.ZUPA_API}/${endpoint}`;
  let lastErr = null;
  for (let attempt = 0; attempt <= PAYMENT_FETCH_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.ZUPA_API_TOKEN}`,
          ...(branchId && { "X-Branch-Id": branchId }),
        },
        body: JSON.stringify(body),
      });
      if (RETRYABLE_STATUSES.has(res.status) && attempt < PAYMENT_FETCH_RETRIES) {
        console.log(`[payment Fetch] ${endpoint} returned HTTP ${res.status}, retrying (attempt ${attempt + 1}/${PAYMENT_FETCH_RETRIES})`);
        await sleep(PAYMENT_FETCH_RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
      const data = await res.json().catch((err) => {
        console.log(`[payment Fetch] No response from Zupa API`, err);
      });
      console.log(`[payment Fetch] response from ${endpoint} : `, data, body);
      return { status: res.status, data };
    } catch (err) {
      lastErr = err;
      if (attempt < PAYMENT_FETCH_RETRIES) {
        console.log(`[payment Fetch] ${endpoint} request failed (${err.message}), retrying (attempt ${attempt + 1}/${PAYMENT_FETCH_RETRIES})`);
        await sleep(PAYMENT_FETCH_RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
    }
  }
  throw lastErr;
}

// Returns payment object if matched, null if no match (404), throws on other errors.
// opts: { deliveryPrice, couponCode, priceType } — only sent for full-order verification (not modification/adjustment deltas).
// opts: { branch, slackUserId } — used to resolve the X-Branch-Id header.
async function verifyPayment(customerName, recipientName, totalPrice, opts = {}) {
  const body = { customerName, recipientName, totalPrice };
  if (opts.deliveryPrice != null) body.deliveryPrice = opts.deliveryPrice;
  if (opts.couponCode) body.couponCode = opts.couponCode;
  if (opts.priceType) body.priceType = opts.priceType;

  const branchId = resolveBranchId({ branch: opts.branch, slackUserId: opts.slackUserId });
  const { status, data } = await paymentFetch("payment/order/verify-payment", body, branchId);
  if (status === 200 && data.matched) return data;
  if (status === 404) return null;
  throw new Error(
    data.message || `Payment verification failed (HTTP ${status})`,
  );
}

// Explicit, CSR-driven search for one payment covering a group of orders a
// CSR has flagged as siblings (see "Mark as possibly shared payment" / "Link
// Payment From Another Order" in the Slack bot). Pure preview — no IDs, no
// allocation; the real claim happens later, independently, when each order
// is actually confirmed. orders: [{ customerName, recipientName, grandTotal }, ...]
// (at least 2). ctx: { branch, slackUserId }.
// opts: { amountDiff } — same sign convention as the single-order Adjust
// Amount modal (negative when the transfer is for more than the group's
// combined total).
async function verifySiblingPayment(orders, ctx = {}, opts = {}) {
  const branchId = resolveBranchId({ branch: ctx.branch, slackUserId: ctx.slackUserId });
  const body = { orders };
  if (opts.amountDiff != null) body.amountDiff = opts.amountDiff;
  const { status, data } = await paymentFetch("payment/order/verify-sibling-payment", body, branchId);
  if (status === 200 && data.matched) return data;
  if (status === 404) return null;
  throw new Error(
    data.message || `Sibling payment search failed (HTTP ${status})`,
  );
}

// Sends a 6-digit OTP to the operator's WhatsApp. Throws on error.
// order: optional { customer, recipient, orderTotal, items: [{ productName, sizeName, qty, lineTotal }] }
// slackThreadLink: optional permalink to the Slack thread where the OTP was requested;
//   Zupa includes it as a "Go to thread" button in the Slack OTP notification it sends.
// ctx: { branch, slackUserId } — used to resolve the X-Branch-Id header.
async function requestOverrideOtp(clientReference, order = {}, slackThreadLink = null, ctx = {}) {
  const body = { clientReference };

  const customerName = order.customer?.name || null;
  const recipientName = order.recipient?.name || null;
  if (customerName) body.customerName = customerName;
  if (recipientName && recipientName !== customerName) body.recipientName = recipientName;

  if (order.orderTotal != null) {
    body.amount = order.orderTotal;
  }

  if (Array.isArray(order.items) && order.items.length > 0) {
    body.items = order.items.map((i) => ({
      name: `${i.productName} · ${i.sizeName}`,
      quantity: i.qty,
      price: i.lineTotal,
    }));
  }

  if (slackThreadLink) body.slackThreadLink = slackThreadLink;

  const branchId = resolveBranchId({
    branch: ctx.branch || order.fulfillment?.branch,
    slackUserId: ctx.slackUserId,
  });
  const { status, data } = await paymentFetch("payment/order/override-otp", body, branchId);
  if (status === 200 && data.success) return data.slackMessages || [];
  throw new Error(data.message || `OTP request failed (HTTP ${status})`);
}

// Authorises an OTP override without requiring the code — used when the manager
// clicks "Authorize" directly in the Slack OTP notification.
// The backend must confirm that a valid, unexpired OTP was previously issued for this reference.
// ctx: { slackUserId } — the order isn't looked up yet at this point, so branch can only
// come from the authorizing manager's own CSR branch assignment.
async function authorizeOtpOverride(clientReference, ctx = {}) {
  const branchId = resolveBranchId({ slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch(
    "payment/order/override-otp/authorize",
    { clientReference },
    branchId,
  );
  if (status === 200 && data.success) return true;
  throw new Error(data.message || `OTP authorization failed (HTTP ${status})`);
}

// Verifies the OTP. Returns true on success, throws with API message on failure.
// ctx: { branch, slackUserId } — used to resolve the X-Branch-Id header.
async function verifyOverrideOtp(clientReference, otp, ctx = {}) {
  const branchId = resolveBranchId({ branch: ctx.branch, slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch(
    "payment/order/override-otp/verify",
    {
      clientReference,
      otp,
    },
    branchId,
  );
  if (status === 200 && data.success) return true;
  throw new Error(data.message || `OTP verification failed (HTTP ${status})`);
}

// Returns kitchen summary for a date range (YYYY-MM-DD strings).
// For a single day, pass the same date for both startDate and endDate.
// Throws on non-2xx; callers should .catch(() => null) for optional periods.
// Returns the receipt object if found, null if not found, throws on API errors.
// ctx: { slackUserId } — no order is in scope for a receipt lookup, so branch can
// only come from the searching CSR's own branch assignment.
async function lookupReceipt(query, ctx = {}) {
  const branchId = resolveBranchId({ slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch("payment/order/receipt/lookup", query, branchId);
  if (status === 200 && data.found) return data.receipt;
  if (status === 404 || (status === 200 && !data.found)) return null;
  throw new Error(data?.message || `Receipt lookup failed (HTTP ${status})`);
}

// Read-only admin search — unlike lookupReceipt above (pending-only, exact
// single-result, feeds the manual-match flow), this searches by any one or
// combination of transactionRef/payerName/amount regardless of status, and
// returns a page of matches, each resolved to the order(s) it was matched to
// if already used. query may include { page, pageSize } (pageSize up to 200).
// Returns { receipts, pagination } if found, null if not found, throws on API errors.
async function lookupReceiptDetails(query, ctx = {}) {
  const branchId = resolveBranchId({ slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch("payment/order/receipt/details", query, branchId);
  if (status === 200 && data.found) return { receipts: data.receipts, pagination: data.pagination };
  if (status === 404 || (status === 200 && !data.found)) return null;
  throw new Error(data?.message || `Receipt details lookup failed (HTTP ${status})`);
}

// Locks the receipt to an order. Throws with .code === "ALREADY_MATCHED" on 409.
// ctx: { branch, slackUserId } — used to resolve the X-Branch-Id header.
async function confirmReceiptMatch(transactionRef, orderNumber, ctx = {}) {
  const body = { transactionRef };
  if (orderNumber) body.orderNumber = orderNumber;
  if (ctx.slackUserId) body.confirmedBy = ctx.slackUserId;
  const branchId = resolveBranchId({ branch: ctx.branch, slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch("payment/order/receipt/confirm-match", body, branchId);
  if (status === 200) return data;
  if (status === 409) {
    throw Object.assign(
      new Error(data?.message || "Receipt already matched to another order"),
      { code: "ALREADY_MATCHED" },
    );
  }
  throw new Error(data?.message || `Receipt confirm failed (HTTP ${status})`);
}

// Records a manual, no-receipt match (half/partial payment, or a payment
// channel we don't auto-track) straight from payer name + amount — no
// order_payment_receipt lookup involved. ctx: { branch, slackUserId }.
async function confirmManualMatch(orderNumber, { payerName, amount, isHalfPayment, confirmedBy } = {}, ctx = {}) {
  const body = { orderNumber, payerName, amount, isHalfPayment, confirmedBy };
  const branchId = resolveBranchId({ branch: ctx.branch, slackUserId: ctx.slackUserId });
  const { status, data } = await paymentFetch("payment/order/receipt/manual-match", body, branchId);
  if (status === 200) return data;
  throw new Error(data?.message || `Manual match failed (HTTP ${status})`);
}

// ctx: { slackUserId } — these aggregate across all branches, so branch (when sent)
// can only come from the requesting CSR's own single assigned branch.
async function fetchKitchenSummary(startDate, endDate, ctx = {}) {
  const branchId = resolveBranchId({ slackUserId: ctx.slackUserId });
  const url = new URL(`${process.env.ZUPA_API}/kitchen-api/daily-summary`);
  url.searchParams.set("startDate", startDate);
  url.searchParams.set("endDate", endDate);
  console.log(`[Zupa] Fetching kitchen summary ${startDate}→${endDate}`);
  const res = await fetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${process.env.ZUPA_API_TOKEN}`,
      ...(branchId && { "X-Branch-Id": branchId }),
    },
  });
  console.log(`[Zupa] Kitchen summary response: ${res.status}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(
      err.message || `Kitchen summary API failed (HTTP ${res.status})`,
    );
  }
  const result = await res.json();
  console.log("[Zupa] Kitchen summary data:", result);
  return result;
}

async function fetchTerminalDailySummary(startDate, endDate, ctx = {}) {
  const branchId = resolveBranchId({ slackUserId: ctx.slackUserId });
  const url = new URL(`${process.env.ZUPA_API}/kitchen-api/terminal-daily-summary`);
  url.searchParams.set("startDate", startDate);
  url.searchParams.set("endDate", endDate);
  console.log(`[Zupa] Fetching terminal daily summary ${startDate}→${endDate}`);
  const res = await fetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${process.env.ZUPA_API_TOKEN}`,
      ...(branchId && { "X-Branch-Id": branchId }),
    },
  });
  console.log(`[Zupa] Terminal daily summary response: ${res.status}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(
      err.message || `Terminal daily summary API failed (HTTP ${res.status})`,
    );
  }
  const result = await res.json();
  console.log("[Zupa] Terminal daily summary data:", result);
  return result;
}

// phoneNumber: any local/international format — the API normalizes it the
// same way formatPhone does before matching against stored customers.
async function fetchLoyaltyBalance(phoneNumber) {
  const endpoint = `customer-requests/stores/${SystemProducts.storeId}/whatsapp-agent/loyalty-points`;
  const res = await SystemProducts.makeRequest({
    endpoint,
    query: { phoneNumber },
  });
  return res?.data;
}

async function fetchCouponInfo(code) {
  const endpoint = `customer-requests/stores/${SystemProducts.storeId}/whatsapp-agent/coupon`;
  const res = await SystemProducts.makeRequest({
    endpoint,
    query: { code },
  });
  return res?.data;
}

// Current active promotion (if any) for the Slack bot's own /promo-info
// command and order review — same promotion.findActiveMatch() lookup the
// WhatsApp AI agent's FAQ context and createBotOrder's auto-apply use, so a
// branch-scoped deal (e.g. Abuja-only free delivery) only comes back when
// resolved against that branch, matching how it only auto-applies to orders
// actually placed there. ctx: { branch, slackUserId } — used to resolve the
// X-Branch-Id header, same convention as verifyPayment/requestOverrideOtp.
async function fetchActivePromotion(ctx = {}) {
  const endpoint = `customer-requests/stores/${SystemProducts.storeId}/whatsapp-agent/active-promotion`;
  const branchId = resolveBranchId(ctx);
  const res = await SystemProducts.makeRequest({ endpoint, branchId });
  return res?.data;
}

// Single source of truth for an order's actual price — coupon, promotion,
// and a staff-priced order's tag, plus delivery/loyalty — resolved by the
// exact same resolveOrderPricing() createBotOrder itself calls at real
// order creation (zupa-api's customer-request/util.js). Called once items
// are all resolved, before the CSR hits Confirm, so:
//  - the Review Order card shows the real, discount-inclusive total instead
//    of a client-computed raw sum (see resolvePricingForReview in
//    handlers.js, which this replaces attachActivePromotion for), and
//  - verifyPayment can send this same resolved grandTotal with
//    priceResolved: true, so payment verification checks against it
//    directly instead of re-deriving a second, independent discount.
// Returns { error, data }: error is a genuine pricing problem (invalid
// coupon, unknown price tag, or a coupon combined with a staff-priced
// order) worth surfacing to the CSR — never thrown, so a lookup failure (or
// no resolvable items yet) just leaves data null and the review falls back
// to the unresolved total, same tolerance attachActivePromotion had.
async function resolvePricing(order, ctx = {}) {
  const items = (order.items || [])
    .filter((item) => item.match !== "unresolved" && item.sizeId)
    .map((item) => ({ productId: item.sizeId, quantity: item.qty }));
  if (!items.length) return { error: null, data: null };

  const isPickup = order.fulfillment?.type === "pickup";
  const body = {
    items,
    address: {
      deliveryAddress: isPickup ? null : order.fulfillment?.address || null,
      isPickup,
      cityId: order.fulfillment?.zoneId || null,
      pickupStore: isPickup
        ? (order.fulfillment?.branch || "lekki").toLowerCase()
        : undefined,
    },
    ...(order.couponCode && { couponCode: order.couponCode }),
    ...(order.priceType && { priceType: order.priceType }),
  };

  try {
    const branchId = resolveBranchId({ branch: order.fulfillment?.branch, ...ctx });
    const { status, data } = await paymentFetch(
      "customer-requests/stores/slack-bot/order/resolve",
      body,
      branchId,
    );
    if (status === 200) return { error: null, data: data.data };
    return { error: data?.message || `Price resolution failed (HTTP ${status})`, data: null };
  } catch (err) {
    return { error: null, data: null };
  }
}

module.exports = {
  formatPhone,
  pushToZupa,
  buildZupaPayload,
  pushModification,
  buildModPayload,
  verifyPayment,
  verifySiblingPayment,
  requestOverrideOtp,
  verifyOverrideOtp,
  lookupReceipt,
  lookupReceiptDetails,
  confirmReceiptMatch,
  confirmManualMatch,
  authorizeOtpOverride,
  fetchKitchenSummary,
  fetchTerminalDailySummary,
  fetchLoyaltyBalance,
  fetchCouponInfo,
  fetchActivePromotion,
  resolvePricing,
};
