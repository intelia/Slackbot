"use strict";

const crypto = require("crypto");
const { parse } = require("../parser/index");
const {
  matchProduct,
  getZoneById,
  getProductIndex,
  normalize,
  pickupBranch,
} = require("../parser/matcher");
const store = require("../data/store");
const { reconcile } = require("../parser/reconciler");
const {
  pushToZupa,
  pushModification,
  fetchKitchenSummary,
  fetchTerminalDailySummary,
  verifyPayment,
  verifySiblingPayment,
  requestOverrideOtp,
  verifyOverrideOtp,
  lookupReceipt,
  lookupReceiptDetails,
  confirmReceiptMatch,
  confirmManualMatch,
  authorizeOtpOverride,
  formatPhone,
  fetchLoyaltyBalance,
  fetchCouponInfo,
  fetchActivePromotion,
  resolvePricing,
} = require("../zupa");
const {
  findDuplicate,
  recordOrder,
  saveConfirmedOrder,
  getConfirmedOrder,
  getConfirmedOrderRow,
  getConfirmedOrderRowByOrderNumber,
  updateConfirmedOrder,
  getDailySummary,
  getAllOrdersToday,
  getOrdersForPeriod,
  getOtpOverridesForPeriod,
  lagosWeekBounds,
  lagosMonthBounds,
  lagosDateBoundsForDate,
  isLastDayOfLagosMonth,
  savePendingOrder,
  deletePendingOrder,
  getAllPendingOrders,
  clearAllPendingOrders,
  setCsrInitial,
  getCsrByInitial,
  getAllCsrInitials,
  addUserBranch,
  removeUserBranch,
  getUserBranches,
  getAllUserBranches,
  addSharedPaymentCandidate,
  removeSharedPaymentCandidate,
  getSharedPaymentCandidate,
  getAllSharedPaymentCandidates,
  isIouChannel,
  getOrCreateIouUser,
  recordIou,
} = require("../data/db");
const { parseModification } = require("../parser/mod-segmenter");
const { forceRefresh } = require("../data/loader");
const SystemProducts = require("../../systemProducts");
const {
  PAYMENT_ADJUSTMENT_LIMIT,
  MANAGER_USER_IDS,
  APP_MANAGER_USER_IDS,
} = require("../constants");
const {
  fmt,
  trunc,
  buildReviewOrderBlocks,
  buildConfirmationBlocks,
  buildDuplicateWarningBlocks,
  buildZonePickerModal,
  buildDatePickerModal,
  buildProductSearchModal,
  buildModAddSearchModal,
  buildModCityPickerModal,
  buildModReviewBlocks,
  buildPaymentNotFoundBlocks,
  buildOtpPendingBlocks,
  buildPaymentNameModal,
  buildSiblingPickerModal,
  buildOtpModal,
  buildMenuModal,
  buildCitiesModal,
  zoneOptionText,
  buildSummaryModal,
  buildSummaryChannelBlocks,
  buildDailyReportBlocks,
  buildTerminalDailySummaryBlocks,
  buildUnconfirmedOrdersBlocks,
  buildUnconfirmedOrdersModal,
  buildWeeklyReportBlocks,
  buildMonthlyReportBlocks,
  buildAvailabilityModal,
  applyAvailabilityFilter,
  buildAmountAdjustModal,
  buildReceiptLookupModal,
  buildManualMatchConfirmModal,
  buildReceiptFoundModal,
  buildReceiptDetailsLookupModal,
  buildReceiptDetailsTableBlocks,
  RECEIPT_TABLE_PAGE_SIZE,
} = require("./blocks");

// ── Ephemeral helper ──────────────────────────────────────────────────────────
// Always posts in-thread when threadTs is provided so mobile users see it.
function ephem(client, { channel, user, threadTs, text }) {
  const payload = { channel, user, text };
  if (threadTs) payload.thread_ts = threadTs;
  return client.chat.postEphemeral(payload).catch(() => {});
}

// ── Availability cache (short-lived — inventory changes in real time) ─────────
let _availCache = null;
let _availCacheAt = 0;
const AVAIL_CACHE_TTL = 2 * 60 * 1000; // 2 minutes

async function _fetchAvailability() {
  const now = Date.now();
  if (_availCache && now - _availCacheAt < AVAIL_CACHE_TTL) return _availCache;
  _availCache = await SystemProducts.fetchProductsWithAvailability();
  _availCacheAt = now;
  return _availCache;
}

// ── CSR initial helpers ───────────────────────────────────────────────────────
// Extracts #XX at the very end of a message (1–4 uppercase letters after #).
function extractInitial(text) {
  const match = (text || "").trim().match(/#([A-Za-z]{1,4})\s*$/);
  return match ? match[1].toUpperCase() : null;
}

// Returns the display label for who posted the order.
// Format: "Bimbo  ·  #BB" | "#BB" (no mapping) | "<@slackId>" (no initial)
function resolveParsedBy(initial, slackUserId) {
  if (initial) {
    const row = getCsrByInitial(initial);
    return row ? `${row.name}  ·  #${initial}` : `#${initial}`;
  }
  return slackUserId ? `<@${slackUserId}>` : "—";
}

// ── In-memory order state (backed by SQLite for restart recovery) ─────────────
// Key: `${channelId}:${ts}` → DraftOrder
const orderStateMap = new Map();

function stateKey(channelId, ts) {
  return `${channelId}:${ts}`;
}

function getOrder(channelId, ts) {
  return orderStateMap.get(stateKey(channelId, ts));
}

function saveOrder(channelId, ts, order) {
  orderStateMap.set(stateKey(channelId, ts), order);
  savePendingOrder(channelId, ts, order);
}

function deleteOrder(channelId, ts) {
  orderStateMap.delete(stateKey(channelId, ts));
  deletePendingOrder(channelId, ts);
  removeSharedPaymentCandidate(channelId, ts); // harmless no-op if never marked
}

// ── In-memory modification state ──────────────────────────────────────────────
// Key: `${channelId}:${modMessageTs}` → { threadTs, confirmedOrder, mod }
const modStateMap = new Map();

// ── In-memory pending-parse state (awaiting duplicate confirmation) ────────────
// Key: `${channelId}:${warningMessageTs}` → { channelId, rawText, threadTs? }
const pendingParseMap = new Map();

// Human-readable label for an absolute Lagos-local date ("YYYY-MM-DD"), e.g. "Tuesday, 25 August 2026".
function _humanDateLabel(dateStr) {
  return new Date(`${dateStr}T12:00:00+01:00`).toLocaleDateString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// Builds clientReference → { parsedBy, otpOverride, otpAuthorizedBy, channelId, ts } from our
// own confirmed-order records, so the kitchen API's unconfirmed list (joined on
// platformOrderReference === our clientReference) can show who posted/authorized each order,
// and link back to the order's main Slack thread.
function _buildClientRefLookup(orders) {
  const lookup = {};
  for (const o of orders) {
    if (!o.clientReference) continue;
    lookup[o.clientReference] = {
      parsedBy: o.parsedBy || null,
      otpOverride: o.otpOverride || false,
      otpAuthorizedBy: o.otpAuthorizedBy || null,
      channelId: o._channelId || null,
      ts: o._ts || null,
    };
  }
  return lookup;
}

// Sets up an order's payment-verification state right after parsing — skips
// payment verification (and therefore OTP) entirely for a channel seeded via
// scripts/seed-iou-channel.js, so it can always be confirmed.
function initPaymentStatus(order, channelId) {
  if (isIouChannel(channelId)) {
    order.paymentExempt = true;
    order.isIou = true;
  } else {
    order.paymentStatus = "verifying";
  }
}

function _enrichUnconfirmedOrders(unconfirmedOrders, lookup) {
  return (unconfirmedOrders || []).map((o) => ({
    ...o,
    ...(lookup[o.platformOrderReference] || {}),
  }));
}

// Backend-resolved pricing (coupon, promotion, or a staff-priced order's
// tag, plus delivery/loyalty) for the Review Order card and for payment
// verification — see resolvePricing in zupa.js, which calls the same
// resolveOrderPricing() createBotOrder itself calls at real order creation.
// Replaces the old attachActivePromotion, which re-derived a promotion
// discount by hand in this file from a separate, narrower endpoint — this
// is the one place that math now happens, so the CSR-facing total and the
// amount actually billed can never drift apart.
// Never throws: a lookup/validation failure just leaves order.resolvedPricing
// null and order.pricingError set to a genuine problem (e.g. an invalid
// coupon, or a coupon combined with a staff-priced order) worth showing the
// CSR before they confirm, or to null for a transient lookup failure — the
// review then falls back to the unresolved total either way, same
// tolerance attachActivePromotion had for never blocking the review.
// ctx: { slackUserId } — same branch-resolution fallback verifyPayment uses
// when order.fulfillment.branch isn't set yet.
async function resolvePricingForReview(order, ctx = {}) {
  try {
    const { error, data } = await resolvePricing(order, ctx);
    order.resolvedPricing = data;
    order.pricingError = error;
  } catch (err) {
    console.error("[resolvePricingForReview]", err.message);
    order.resolvedPricing = null;
    order.pricingError = null;
  }
}

// Re-run reconciliation after an item/zone change and update aggregates
async function reReconcile(order) {
  const { reconciliation, fulfillment, itemsSubtotal, orderTotal } = reconcile(
    order.items,
    order.fulfillment,
    order.statedTotal,
  );
  order.reconciliation = reconciliation;
  order.fulfillment = fulfillment;
  order.itemsSubtotal = itemsSubtotal;
  order.orderTotal = orderTotal;
  await resolvePricingForReview(order);

  const hasUnresolved =
    order.items.some((i) => i.issue !== null) ||
    !order.fulfillment.resolved ||
    order.reconciliation.status === "mismatch";
  order.status = hasUnresolved ? "needs_confirmation" : "auto_accepted";
  return order;
}

// ── Slash command: /parse-order ───────────────────────────────────────────────

async function handleParseOrderCommand({ command, ack, client }) {
  await ack();
  await client.views.open({
    trigger_id: command.trigger_id,
    view: {
      type: "modal",
      callback_id: "parse_order_submit",
      private_metadata: JSON.stringify({ channelId: command.channel_id }),
      title: { type: "plain_text", text: "Parse Order" },
      submit: { type: "plain_text", text: "Parse" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "input",
          block_id: "raw_order",
          label: {
            type: "plain_text",
            text: "Paste the raw order message below:",
          },
          element: {
            type: "plain_text_input",
            action_id: "order_text",
            multiline: true,
            placeholder: {
              type: "plain_text",
              text: "Paste WhatsApp / IG DM text here…",
            },
          },
        },
      ],
    },
  });
}

// ── Modal: order text submitted → parse + post review ────────────────────────

async function handleParseOrderSubmit({ ack, body, view, client }) {
  await ack();

  const meta = JSON.parse(view.private_metadata || "{}");
  const channelId = meta.channelId;
  const rawText = view.state.values.raw_order.order_text.value;

  if (!rawText || !channelId) return;

  const submitterId = body.user.id;
  const existing = findDuplicate(rawText);
  if (existing) {
    const warning = await client.chat.postMessage({
      channel: channelId,
      text: "Duplicate order detected",
      blocks: buildDuplicateWarningBlocks(existing),
    });
    if (warning.ts) {
      pendingParseMap.set(stateKey(channelId, warning.ts), {
        channelId,
        rawText,
        userId: submitterId,
      });
    }
    return;
  }

  const loading = await client.chat.postMessage({
    channel: channelId,
    text: "Parsing order…",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: *Parsing order…*",
        },
      },
    ],
  });

  const order = await parse(rawText, getUserBranches(submitterId));
  initPaymentStatus(order, channelId);
  await resolvePricingForReview(order, { slackUserId: submitterId });
  order.parsedByInitial = extractInitial(rawText);
  order.parsedBy = resolveParsedBy(order.parsedByInitial, submitterId);
  const blocks = buildReviewOrderBlocks(order);

  if (loading.ts) {
    await client.chat.update({
      channel: channelId,
      ts: loading.ts,
      text: "Review Order",
      blocks,
    });
    saveOrder(channelId, loading.ts, order);
    if (!order.paymentExempt) verifyPaymentBackground(client, order, channelId, loading.ts);
  }
}

// ── App mention: @bot <order text> → parse + post review ─────────────────────
// Shared by both the initial @mention and a later edit of that same message
// (handleMessageChanged below) — editing should re-trigger the same flow.

async function parseAndPostOrderReply(client, channelId, rawText, threadTs, userId) {
  if (!rawText) return;

  const existing = findDuplicate(rawText);
  if (existing) {
    const warning = await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: "Duplicate order detected",
      blocks: buildDuplicateWarningBlocks(existing),
    });
    if (warning.ts) {
      pendingParseMap.set(stateKey(channelId, warning.ts), {
        channelId,
        rawText,
        threadTs,
        userId,
      });
    }
    return;
  }

  const loading = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "Parsing order…",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: *Parsing order…*",
        },
      },
    ],
  });

  const order = await parse(rawText, getUserBranches(userId));
  order.slackRootTs = threadTs; // thread root = the mentioning message, not the bot's reply ts
  initPaymentStatus(order, channelId);
  await resolvePricingForReview(order, { slackUserId: userId });
  order.parsedByInitial = extractInitial(rawText);
  order.parsedBy = resolveParsedBy(order.parsedByInitial, userId);
  const blocks = buildReviewOrderBlocks(order);

  if (loading.ts) {
    await client.chat.update({
      channel: channelId,
      ts: loading.ts,
      text: "Review Order",
      blocks,
    });
    saveOrder(channelId, loading.ts, order);
    if (!order.paymentExempt) verifyPaymentBackground(client, order, channelId, loading.ts);
  }
}

async function handleMentionOrder({ event, client }) {
  const channelId = event.channel;
  const rawText = (event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
  // Slack has no nested threads — if this mention is itself a reply inside an
  // existing thread, event.thread_ts is that thread's true root, and posting
  // with thread_ts: event.ts (a non-root message) gets silently re-rooted
  // there anyway. Using the real root up front keeps order.slackRootTs (and
  // therefore the confirmed-order lookup key) consistent with what Slack
  // actually reports on every later click in that thread.
  const threadRoot = event.thread_ts || event.ts;
  await parseAndPostOrderReply(client, channelId, rawText, threadRoot, event.user);
}

// ── Message edited: if the edited text still mentions the bot, reparse ───────
// CSRs often paste the order, tag the bot, then fix a typo in that same
// message rather than resend it. Slack delivers edits as a `message` event
// with subtype `message_changed`; the updated text lives at event.message.text
// (not event.text), and the edited message's own ts is event.message.ts.

async function handleMessageChanged({ event, client, context }) {
  const edited = event.message;
  if (!edited || edited.bot_id || edited.subtype) return;

  // Skip no-op "edits" Slack fires for things like link-unfurl attachments,
  // where the visible text didn't actually change.
  if (event.previous_message && event.previous_message.text === edited.text) return;

  const botUserId = context && context.botUserId;
  if (!botUserId || !(edited.text || "").includes(`<@${botUserId}>`)) return;

  const threadRoot = edited.thread_ts || edited.ts;

  // Once an order's been confirmed/pushed, further edits should go through
  // the thread-reply modification flow (handleThreadMessage), not spawn a
  // brand-new order from an old message.
  if (getConfirmedOrder(event.channel, threadRoot)) return;

  const rawText = edited.text.replace(/<@[A-Z0-9]+>/g, "").trim();
  await parseAndPostOrderReply(client, event.channel, rawText, threadRoot, edited.user);
}

// ── Product picker: dropdown selection ───────────────────────────────────────

async function handleProductPick({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  if (!order) return;

  // action_id format: product_pick_${itemIndex}
  const itemIndex = parseInt(action.action_id.replace("product_pick_", ""), 10);
  const selectedSizeId = action.selected_option.value;

  // Find the selected SKU in our product index
  let found = null;
  for (const product of getProductIndex()) {
    const size = product.sizes.find((s) => s.id === selectedSizeId);
    if (size) {
      found = { product, size };
      break;
    }
  }
  if (!found) return;

  const item = order.items.find((i) => i.index === itemIndex);
  if (!item) return;

  item.productName = found.product.name;
  item.sizeName = found.size.name;
  item.sizeId = found.size.id;
  item.unitPrice = found.size.price;
  item.lineTotal = found.size.price * item.qty;
  item.confidence = "high";
  item.match = "staff_confirmed";
  item.issue = null;

  await reReconcile(order);
  saveOrder(channelId, ts, order);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });
}

// ── Edit item: expand a matched item for re-selection ────────────────────────

async function handleEditItem({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  if (!order) return;

  const itemIndex = parseInt(action.value, 10);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order, itemIndex),
  });
}

// ── Done editing item: collapse back to matched state ─────────────────────────

async function handleDoneEditItem({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  if (!order) return;

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order, null),
  });
}

// ── Search product: open search modal ────────────────────────────────────────

async function handleSearchProduct({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const itemIndex = parseInt(action.value, 10);

  const privateMetadata = JSON.stringify({ channelId, ts, threadTs: body.container.thread_ts || null });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildProductSearchModal(itemIndex, privateMetadata),
  });
}

// ── External select options: called by Slack as user types ───────────────────

async function handleProductSearchOptions({ options, ack }) {
  const query = (options.value || "").trim();

  let candidates;
  if (query.length < 1) {
    // Empty query — return a broad alphabetical sample as a browsable fallback.
    // In practice min_query_length:1 on the modal means this branch is rarely hit.
    candidates = getProductIndex()
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((p) =>
        p.sizes.map((s) => ({
          productName: p.name,
          sizeName: s.name,
          sizeId: s.id,
          price: s.price,
        })),
      )
      .slice(0, 100);
  } else {
    // Any typed character triggers the real scorer — covers the full catalogue
    // including products near end of alphabet (e.g. "z" finds "Zayith Yoghurt").
    candidates = matchProduct(query, null, null, null, 100);
  }

  await ack({
    options: candidates.map((c) => ({
      text: {
        type: "plain_text",
        text: trunc(`${c.productName} · ${c.sizeName} — ${fmt(c.price)}`, 75),
      },
      value: c.sizeId,
    })),
  });
}

// ── External select options: zone search ─────────────────────────────────────

async function handleZoneSearchOptions({ options, body, ack }) {
  const userBranches = getUserBranches(body?.user?.id);
  const query = normalize(options.value || "").trim();
  let nonSurge = (store.getCities().namedZones || []).filter((z) => !z.isSurge);
  if (userBranches.length) {
    const allowed = new Set(userBranches.map((b) => b.toLowerCase()));
    nonSurge = nonSurge.filter((z) => allowed.has((z.branch || "").toLowerCase()));
  }

  let results;
  if (query.length < 2) {
    results = [...nonSurge]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 100);
  } else {
    const qTokens = query.split(" ").filter((t) => t.length >= 2);
    results = nonSurge
      .map((z) => {
        const zn = z.normalized;
        let score = 0;
        if (zn === query) score = 1;
        else if (zn.startsWith(query)) score = 0.95;
        else if (zn.includes(query)) score = 0.85;
        else if (query.includes(zn)) score = 0.8;
        else {
          let matches = 0;
          for (const t of qTokens) {
            if (zn.includes(t) || zn.split(" ").some((zt) => zt.startsWith(t)))
              matches++;
          }
          score = qTokens.length > 0 ? matches / qTokens.length : 0;
        }
        return { zone: z, score };
      })
      .filter((r) => r.score > 0)
      .sort(
        (a, b) => b.score - a.score || a.zone.name.localeCompare(b.zone.name),
      )
      .slice(0, 100)
      .map((r) => r.zone);
  }

  await ack({
    options: results.map((z) => ({
      text: {
        type: "plain_text",
        text: trunc(`${z.name} — ${fmt(z.price)}`, 75),
      },
      value: z.id,
    })),
  });
}

// ── Product search submitted → update item ───────────────────────────────────

async function handleProductSearchSubmit({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, ts, itemIndex, threadTs = null } = meta;
  const selectedSizeId =
    view.state.values.product_select.product_search_select.selected_option
      ?.value;
  if (!selectedSizeId) return;

  const order = getOrder(channelId, ts);
  if (!order) {
    console.error("[product-search-submit] order not found in state", {
      channelId,
      ts,
    });
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ Order state was lost (the bot may have restarted). Please re-paste the order message to start again." });
    return;
  }

  let found = null;
  for (const product of getProductIndex()) {
    const size = product.sizes.find((s) => s.id === selectedSizeId);
    if (size) {
      found = { product, size };
      break;
    }
  }
  if (!found) {
    console.error("[product-search-submit] sizeId not found in product index", {
      selectedSizeId,
    });
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ That product could not be matched in the current catalogue (the list may have just refreshed). Please open the search again and re-select." });
    return;
  }

  const item = order.items.find((i) => i.index === itemIndex);
  if (!item) {
    console.error("[product-search-submit] item index not found in order", {
      itemIndex,
      items: order.items.map((i) => i.index),
    });
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ Could not locate that item in the order. Please try again." });
    return;
  }

  item.productName = found.product.name;
  item.sizeName = found.size.name;
  item.sizeId = found.size.id;
  item.unitPrice = found.size.price;
  item.lineTotal = found.size.price * item.qty;
  item.confidence = "high";
  item.match = "staff_confirmed";
  item.issue = null;

  await reReconcile(order);
  saveOrder(channelId, ts, order);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });
}

// ── Change zone: open zone picker modal ──────────────────────────────────────

async function handleChangeZone({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  const currentAddress = order
    ? order.fulfillment.address || order.fulfillment.zoneName || ""
    : "";

  const privateMetadata = JSON.stringify({ channelId, ts, threadTs: body.container.thread_ts || null });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildZonePickerModal(currentAddress, privateMetadata),
  });
}

// ── Zone picker submitted ─────────────────────────────────────────────────────

async function handleZonePickerSubmit({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, ts } = meta;
  const order = getOrder(channelId, ts);
  if (!order) return;

  const namedZoneId =
    view.state.values.named_zone_select?.zone_search_select?.selected_option
      ?.value;
  const rideHailId =
    view.state.values.ride_hail_select?.ride_hail_input?.selected_option?.value;
  const pickupId =
    view.state.values.pickup_select?.pickup_input?.selected_option?.value;
  const addressText = (
    view.state.values.address_input?.address_text?.value || ""
  ).trim();

  if (namedZoneId) {
    const zone = getZoneById(namedZoneId);
    if (zone) {
      order.fulfillment.type = "delivery";
      order.fulfillment.zoneId = zone.id;
      order.fulfillment.zoneName = zone.name;
      order.fulfillment.branch = zone.branch;
      order.fulfillment.fee = zone.price;
      order.fulfillment.resolved = true;
    }
  } else if (rideHailId) {
    const tier = (store.getCities().rideHailTiers || []).find((t) => t.id === rideHailId);
    if (tier) {
      order.fulfillment.type = "delivery";
      order.fulfillment.zoneId = tier.id;
      order.fulfillment.zoneName = tier.name;
      order.fulfillment.fee = tier.price;
      order.fulfillment.branch = tier.branch;
      order.fulfillment.resolved = true;
    }
  } else if (pickupId) {
    const row = (store.getCities().pickupRows || []).find((r) => r.id === pickupId);
    if (row) {
      order.fulfillment.type = "pickup";
      order.fulfillment.zoneId = row.id;
      order.fulfillment.zoneName = row.name;
      order.fulfillment.branch = pickupBranch(row);
      order.fulfillment.fee = 0;
      order.fulfillment.resolved = true;
    }
  }

  // Zone/city changes almost always mean the address changes too —
  // apply whatever the CSR typed (or cleared) in the address field.
  order.fulfillment.address = addressText || null;

  await reReconcile(order);
  saveOrder(channelId, ts, order);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });
}

// ── Date picker: open modal to set/change delivery date ──────────────────────

async function handleChangeDateBtn({ ack, body, client }) {
  await ack();
  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildDatePickerModal(
      JSON.stringify({ channelId, ts }),
      order?.scheduledDate || null,
    ),
  });
}

// ── Date picker submitted → update order.scheduledDate ────────────────────────

async function handleDatePickerSubmit({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, ts } = meta;
  const selectedDate =
    view.state.values.delivery_date_block?.date_pick?.selected_date || null;

  const order = getOrder(channelId, ts);
  if (!order) return;

  order.scheduledDate = selectedDate;
  saveOrder(channelId, ts, order);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });
}

// ── Shared: push a confirmed order to Zupa and update the message ────────────

// Fire-and-forget: run payment verification in background, then re-render the review
function verifyPaymentBackground(client, order, channelId, ts) {
  // receiptName: name as it appears on the bank transfer — takes priority for payment matching.
  // Zupa payload is unaffected; this is lookup-only.
  const customerName = order.receiptName || order.customer?.name || "";
  const recipientName = order.receiptName
    ? (order.recipient?.name || order.customer?.name || customerName)
    : (order.recipient?.name || customerName);

  verifyPayment(
    customerName,
    recipientName,
    order.resolvedPricing ? order.resolvedPricing.grandTotal : order.orderTotal,
    {
      deliveryPrice: order.fulfillment?.fee,
      ...(order.resolvedPricing
        ? { priceResolved: true }
        : { couponCode: order.couponCode, priceType: order.priceType }),
      branch: order.fulfillment?.branch,
    },
  )
    .then((match) => {
      const current = getOrder(channelId, ts);
      if (!current) return; // order was confirmed/rejected before we finished
      if (match) {
        current.paymentStatus = "verified";
        current.paymentData = match;
        clearSharedPaymentFlag(current, channelId, ts);
      } else {
        current.paymentStatus = "not_found";
      }
      saveOrder(channelId, ts, current);
      return client.chat.update({
        channel: channelId,
        ts,
        text: "Review Order",
        blocks: buildReviewOrderBlocks(current),
      });
    })
    .catch((err) => {
      const current = getOrder(channelId, ts);
      if (!current) return;
      current.paymentStatus = "error";
      current.paymentError = err.message;
      saveOrder(channelId, ts, current);
      return client.chat
        .update({
          channel: channelId,
          ts,
          text: "Review Order",
          blocks: buildReviewOrderBlocks(current),
        })
        .catch(() => {});
    });
}

async function executePush(order, confirmedBy, channelId, ts, client, threadTs = null) {
  await client.chat.update({
    channel: channelId,
    ts,
    text: "Submitting order to Zupa…",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: *Submitting order to Zupa…*",
        },
      },
    ],
  });

  // IOU orders: generate a receipt-like reference up front and send it as
  // the order's own paymentReference, so Zupa sees it as matched/paid — the
  // actual debt (has it been repaid via payroll) is tracked only here, in
  // `ious`, keyed by this same id.
  let iouPending = null;
  if (order.isIou) {
    const phone = formatPhone(order.customer?.phone);
    const { name: employeeName } = getOrCreateIouUser(phone, order.customer?.name);
    const iouId = `IOU-${crypto.randomBytes(4).toString("hex")}`;
    order.paymentData = { ...(order.paymentData || {}), transactionRef: iouId };
    iouPending = { id: iouId, phone, employeeName };
  }

  let pushResult;
  try {
    pushResult = await pushToZupa(order, confirmedBy);
  } catch (err) {
    await client.chat.update({
      channel: channelId,
      ts,
      text: "Review Order",
      blocks: buildReviewOrderBlocks(order),
    });
    await ephem(client, { channel: channelId, user: confirmedBy, threadTs, text: `❌ Zupa push failed: ${err.message}` });
    return;
  }

  order.orderNumber = pushResult.orderNumber;
  recordOrder(
    order.rawMessage || "",
    pushResult.orderNumber,
    order.customer?.name,
  );

  if (iouPending) {
    recordIou({
      id: iouPending.id,
      phone: iouPending.phone,
      employeeName: iouPending.employeeName,
      channelId,
      ts: order.slackRootTs || ts,
      orderNumber: pushResult.orderNumber,
      clientReference: order.clientReference,
      amount: order.orderTotal,
    });
    order.iou = { id: iouPending.id, phone: iouPending.phone, employeeName: iouPending.employeeName };
  }
  // For mention-based orders, save under the thread root ts (the @mention ts)
  // so that thread replies can look it up via event.thread_ts.
  // For /parse-order, ts IS the root message, so slackRootTs is not set.
  saveConfirmedOrder(channelId, order.slackRootTs || ts, order, confirmedBy, {
    otpOverride: order.otpOverride || false,
    otpAuthorizedBy: order.otpAuthorizedBy || null,
  });
  deleteOrder(channelId, ts);

  await client.chat.update({
    channel: channelId,
    ts,
    text: `✅ Order confirmed${pushResult.orderNumber ? " · Zupa: " + pushResult.orderNumber : ""}${order.clientReference ? " · Ref: " + order.clientReference : ""}`,
    blocks: buildConfirmationBlocks(order, pushResult.orderNumber, confirmedBy),
  });

  // Update all managers' OTP Slack messages to show receipt is still pending.
  if (order.otpOverride && order.otpSlackMessages?.length > 0) {
    const newBlocks = await _updateOtpMessageStatus(client, order, "⏳  *Receipt not yet linked*");
    if (newBlocks) {
      order.otpSlackBlocks = newBlocks;
      updateConfirmedOrder(channelId, order.slackRootTs || ts, order);
    }
  }
}

// Same readiness gate handleConfirmOrder applies before pushing — used by the
// newer auto-push paths (remote OTP authorization, sibling cascade below) so
// they never push an order that still needs a CSR's attention.
function isOrderReadyToPush(order) {
  const hasUnresolvedItems = order.items.some((i) => i.issue !== null);
  const zoneUnresolved = !order.fulfillment.resolved || !order.fulfillment.zoneId;
  const iouPhoneMissing = order.isIou && !formatPhone(order.customer?.phone);
  return !hasUnresolvedItems && !zoneUnresolved && !iouPhoneMissing;
}

// Pushes `order`, then auto-pushes every other order linked to it via a
// matched combined/sibling payment (see handleLinkSiblingPaymentSubmit) —
// once one member of a combined-payment group is confirmed, the rest no
// longer need their own separate Confirm click. Only ever called for the
// order a human action actually triggered (manual confirm, OTP entry, remote
// OTP authorization); each linked sibling is pushed with plain executePush
// so this never recurses.
async function executePushCascade(order, confirmedBy, channelId, ts, client, threadTs = null) {
  const linked = (order.linkedSiblingOrders || []).slice();
  await executePush(order, confirmedBy, channelId, ts, client, threadTs);

  for (const sib of linked) {
    const sibOrder = getOrder(sib.channelId, sib.ts);
    if (!sibOrder) continue; // already pushed elsewhere, or draft lost (e.g. restart)
    if (!isOrderReadyToPush(sibOrder)) continue; // left for the CSR to resolve and confirm manually
    // Defensive: linkedSiblingOrders is only ever set alongside
    // paymentStatus = "verified" (handleLinkSiblingPaymentSubmit), but if the
    // CSR reopened Adjust Amount/Try Different Name on this sibling since
    // then and it hasn't re-matched, don't push it on someone else's say-so.
    if (sibOrder.paymentStatus !== "verified" && !sibOrder.paymentExempt && !sibOrder.otpOverride) continue;
    await executePush(sibOrder, confirmedBy, sib.channelId, sib.ts, client, null);
  }
}

// ── Confirm order ────────────────────────────────────────────────────────────

async function handleConfirmOrder({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const order = getOrder(channelId, ts);
  if (!order) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ Order state not found. The bot may have restarted. Please re-parse the order." });
    return;
  }

  const unresolvedItems = order.items.filter((i) => i.issue !== null);
  const zoneUnresolved =
    !order.fulfillment.resolved || !order.fulfillment.zoneId;

  if (unresolvedItems.length > 0 || zoneUnresolved) {
    const reasons = [];
    if (unresolvedItems.length > 0)
      reasons.push(`${unresolvedItems.length} unresolved item(s)`);
    if (zoneUnresolved) reasons.push("delivery zone not set");
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Cannot confirm yet: ${reasons.join(", ")}. Please resolve these first.` });
    return;
  }

  if (order.isIou && !formatPhone(order.customer?.phone)) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ This is an IOU order but no phone number was found — add the customer's phone number before confirming so the debt is attributed to the right person." });
    return;
  }

  // ── Payment gate ────────────────────────────────────────────────────────────
  // OTP override set remotely (manager clicked Authorize in the Slack OTP notification),
  // or the order was parsed in an IOU channel (scripts/seed-iou-channel.js),
  // both bypass all payment checks.
  if (order.otpOverride || order.paymentExempt) {
    await executePushCascade(order, body.user.id, channelId, ts, client, threadTs);
    return;
  }

  // paymentStatus is set by the background check that runs right after parsing.
  // If somehow the check is still running (very fast click) or errored, fall back
  // to a synchronous call so we never block the confirm flow.
  const paymentStatus = order.paymentStatus;

  if (paymentStatus === "verified") {
    await executePushCascade(order, body.user.id, channelId, ts, client, threadTs);
  } else if (paymentStatus === "not_found") {
    await client.chat.update({
      channel: channelId,
      ts,
      text: "No matching payment found — override required",
      blocks: buildPaymentNotFoundBlocks(order),
    });
  } else {
    // 'verifying', 'error', or undefined — run synchronously as fallback
    let paymentMatch;
    try {
      const customerName = order.customer?.name || "";
      const recipientName = order.recipient?.name || customerName;
      paymentMatch = await verifyPayment(
        customerName,
        recipientName,
        order.resolvedPricing ? order.resolvedPricing.grandTotal : order.orderTotal,
        {
          deliveryPrice: order.fulfillment?.fee,
          ...(order.resolvedPricing
            ? { priceResolved: true }
            : { couponCode: order.couponCode, priceType: order.priceType }),
          branch: order.fulfillment?.branch,
          slackUserId: body.user.id,
        },
      );
    } catch (err) {
      console.log(`error verifying payment ${err}`);
      await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Payment verification error: ${err.message}` });
      return;
    }

    if (paymentMatch) {
      await executePushCascade(order, body.user.id, channelId, ts, client, threadTs);
    } else {
      await client.chat.update({
        channel: channelId,
        ts,
        text: "No matching payment found — override required",
        blocks: buildPaymentNotFoundBlocks(order),
      });
    }
  }
}

// ── Parse anyway: proceed after duplicate warning ─────────────────────────────

async function handleParseAnyway({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const warningTs = body.container.message_ts;
  const pending = pendingParseMap.get(stateKey(channelId, warningTs));
  if (!pending) return;
  pendingParseMap.delete(stateKey(channelId, warningTs));

  await client.chat.update({
    channel: channelId,
    ts: warningTs,
    text: "Parsing order…",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: *Parsing order…*",
        },
      },
    ],
  });

  const order = await parse(pending.rawText, getUserBranches(pending.userId));
  initPaymentStatus(order, channelId);
  await resolvePricingForReview(order, { slackUserId: pending.userId });
  order.parsedByInitial = extractInitial(pending.rawText);
  order.parsedBy = resolveParsedBy(order.parsedByInitial, pending.userId);
  const blocks = buildReviewOrderBlocks(order);

  await client.chat.update({
    channel: channelId,
    ts: warningTs,
    text: "Review Order",
    blocks,
  });
  saveOrder(channelId, warningTs, order);
  if (!order.paymentExempt) verifyPaymentBackground(client, order, channelId, warningTs);
}

// ── Cancel parse: dismiss duplicate warning ───────────────────────────────────

async function handleCancelParse({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const warningTs = body.container.message_ts;
  pendingParseMap.delete(stateKey(channelId, warningTs));

  await client.chat.update({
    channel: channelId,
    ts: warningTs,
    text: "Duplicate dismissed",
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: "✕ Duplicate order dismissed." },
      },
    ],
  });
}

// ── Reject order ─────────────────────────────────────────────────────────────

async function handleRejectOrder({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;

  deleteOrder(channelId, ts);

  await client.chat.update({
    channel: channelId,
    ts,
    text: `❌  Order rejected by <@${body.user.id}>`,
    blocks: [],
  });
}

// ── Thread reply: parse modification intent ───────────────────────────────────

async function handleThreadMessage({ event, client }) {
  // Skip bot messages, edited/deleted subtypes, and non-thread messages
  if (event.subtype || event.bot_id) return;
  if (!event.thread_ts || event.thread_ts === event.ts) return;

  const channelId = event.channel;
  const threadTs = event.thread_ts;

  const confirmedOrder = getConfirmedOrder(channelId, threadTs);
  if (!confirmedOrder) return;

  const rawText = (event.text || "").trim();
  if (!rawText || rawText === "--version") return;

  const loading = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "Parsing modification…",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: *Parsing modification…*",
        },
      },
    ],
  });
  if (!loading.ts) return;

  let mod;
  try {
    mod = await parseModification(rawText, confirmedOrder, getUserBranches(event.user));
  } catch (err) {
    await client.chat.update({
      channel: channelId,
      ts: loading.ts,
      text: "❌ Failed to parse modification",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `❌ Could not parse modification: ${err.message}`,
          },
        },
      ],
    });
    return;
  }

  modStateMap.set(stateKey(channelId, loading.ts), {
    threadTs,
    confirmedOrder,
    mod,
  });

  await client.chat.update({
    channel: channelId,
    ts: loading.ts,
    text: "Order Modification",
    blocks: buildModReviewBlocks(mod, confirmedOrder),
  });
}

// ── Mod confirm: apply the modification ──────────────────────────────────────

// ── Shared: push a confirmed-order modification to Zupa and update message ────

async function applyModification(client, channelId, modMessageTs, modifiedBy) {
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const { threadTs, confirmedOrder, mod } = modState;

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Applying modification…",
    blocks: [{ type: "section", text: { type: "mrkdwn", text: ":hourglass_flowing_sand: *Applying modification…*" } }],
  });

  try {
    await pushModification(confirmedOrder, mod, modifiedBy);
  } catch (err) {
    await client.chat.update({
      channel: channelId,
      ts: modMessageTs,
      text: "Modification failed",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `❌ *Modification failed:* ${err.message}` } },
        { type: "section", text: { type: "mrkdwn", text: "_Reply in this thread again to retry._" } },
      ],
    });
    return;
  }

  modStateMap.delete(stateKey(channelId, modMessageTs));

  // Apply changes to stored order so future mods have accurate state
  if (mod.newName) confirmedOrder.customer.name = mod.newName;
  if (mod.newPhone) confirmedOrder.customer.phone = mod.newPhone;
  if (mod.addItems.length > 0) confirmedOrder.items.push(...mod.addItems);
  if (mod.removeItems.length > 0) {
    const removedIds = new Set(mod.removeItems.map((i) => i.sizeId));
    confirmedOrder.items = confirmedOrder.items.filter((i) => !removedIds.has(i.sizeId));
  }
  if (mod.newZoneId) {
    confirmedOrder.fulfillment.zoneId = mod.newZoneId;
    confirmedOrder.fulfillment.zoneName = mod.newZoneName;
    confirmedOrder.fulfillment.branch = mod.newBranch;
    confirmedOrder.fulfillment.fee = mod.newFee;
    confirmedOrder.fulfillment.address = mod.newAddress;
  }
  if (mod.newScheduledDate) confirmedOrder.scheduledDate = mod.newScheduledDate;
  if (mod.newRecipient && (mod.newRecipient.name || mod.newRecipient.phone)) {
    confirmedOrder.recipient = mod.newRecipient;
  }
  updateConfirmedOrder(channelId, threadTs, confirmedOrder);

  const nameLine = mod.newName ? `  👤  Name: ${mod.newName}` : null;
  const phoneLine = mod.newPhone ? `  📱  Phone: ${mod.newPhone}` : null;
  const addedLines = mod.addItems.map((i) => `  ➕  ${i.productName} · ${i.sizeName} ×${i.qty} — ${fmt(i.lineTotal)}`);
  const removedLines = mod.removeItems.map((i) => `  ➖  ${i.productName} · ${i.sizeName} ×${i.qty}`);
  const addressLine = mod.newZoneId
    ? `  📍  ${confirmedOrder.fulfillment.address}  ·  ${confirmedOrder.fulfillment.zoneName}  (${fmt(confirmedOrder.fulfillment.fee)})`
    : null;
  const dateLine = mod.newScheduledDate ? `  📅  Delivery date: ${mod.newScheduledDate}` : null;
  const recipientLine = mod.newRecipient && (mod.newRecipient.name || mod.newRecipient.phone)
    ? `  📦  Recipient: ${[mod.newRecipient.name, mod.newRecipient.phone].filter(Boolean).join("  ·  ")}`
    : null;
  const paymentLine = mod.otpOverride
    ? `  🔐  Payment override (OTP)`
    : mod.paymentData?.transactionRef
      ? `  ✅  Payment verified — Ref: \`${mod.paymentData.transactionRef}\``
      : null;
  const summary = [nameLine, phoneLine, recipientLine, ...addedLines, ...removedLines, addressLine, dateLine, paymentLine]
    .filter(Boolean)
    .join("\n");

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Modification applied",
    blocks: [{
      type: "section",
      text: { type: "mrkdwn", text: `✅ *Modification applied by <@${modifiedBy}>*\nOrder \`${confirmedOrder.orderNumber}\`\n${summary}` },
    }],
  });
}

// Items subtotal a modification would leave in place (current confirmed
// items, plus this mod's adds/removes) — used to compute the payment increase.
function computeModItemsSubtotal(mod, confirmedOrder) {
  // Current confirmed items total (reflects all previous mods applied to items).
  const currentItemsTotal = (confirmedOrder.items || []).reduce((s, i) => s + (i.lineTotal || 0), 0);

  // Items being removed in this mod — use confirmed order's lineTotal for accuracy.
  const removedSizeIds = new Set(mod.removeItems.map((i) => i.sizeId));
  const removedTotal = (confirmedOrder.items || [])
    .filter((i) => removedSizeIds.has(i.sizeId))
    .reduce((s, i) => s + (i.lineTotal || 0), 0);

  const addedTotal = mod.addItems.reduce((s, i) => s + (i.lineTotal || 0), 0);

  return currentItemsTotal - removedTotal + addedTotal;
}

// ── Compute net amount increase for a modification ────────────────────────────

function computeModIncrease(mod, confirmedOrder) {
  // Baseline: what the customer has already paid (never updated after mods).
  const originalPayment = confirmedOrder.orderTotal || 0;

  const itemsSubtotal = computeModItemsSubtotal(mod, confirmedOrder);
  const newFee = mod.newZoneId ? (mod.newFee || 0) : (confirmedOrder.fulfillment?.fee || 0);

  const proposedTotal = itemsSubtotal + newFee;

  // Only require payment for the amount above what was originally paid.
  return Math.max(0, proposedTotal - originalPayment);
}

async function handleModConfirm({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const { confirmedOrder, mod } = modState;
  const modifiedBy = body.user.id;

  const modIncrease = computeModIncrease(mod, confirmedOrder);

  if (modIncrease > 0 && !confirmedOrder.paymentExempt) {
    const customerName = confirmedOrder.receiptName || confirmedOrder.customer?.name || "";
    const recipientName = confirmedOrder.receiptName
      ? (confirmedOrder.recipient?.name || confirmedOrder.customer?.name || customerName)
      : (confirmedOrder.recipient?.name || customerName);

    let paymentMatch;
    try {
      paymentMatch = await verifyPayment(customerName, recipientName, modIncrease, {
        branch: confirmedOrder.fulfillment?.branch,
        slackUserId: modifiedBy,
      });
    } catch (err) {
      await ephem(client, { channel: channelId, user: modifiedBy, threadTs, text: `⚠️ Payment verification error: ${err.message}` });
      return;
    }

    if (!paymentMatch) {
      mod.paymentStatus = "not_found";
      mod.modIncrease = modIncrease;
      await client.chat.update({
        channel: channelId,
        ts: modMessageTs,
        text: "Order Modification — Payment Required",
        blocks: buildModReviewBlocks(mod, confirmedOrder),
      });
      return;
    }

    mod.paymentData = paymentMatch;
  }

  await applyModification(client, channelId, modMessageTs, modifiedBy);
}

// ── Mod reject: cancel the pending modification ───────────────────────────────

async function handleModReject({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;

  modStateMap.delete(stateKey(channelId, modMessageTs));

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Modification cancelled",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `✕ Modification cancelled by <@${body.user.id}>`,
        },
      },
    ],
  });
}

// ── Mod: pick a different product for a resolved addition ─────────────────────

async function handleModAddPick({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const sizeId = action.selected_option.value;
  const idx = parseInt((action.block_id || "").split("_").pop(), 10);

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const item = modState.mod.addItems[idx];
  if (!item) return;
  const picked = (item.candidates || []).find((c) => c.sizeId === sizeId);
  if (!picked) return;

  modState.mod.addItems[idx] = {
    ...item,
    productName: picked.productName,
    sizeName: picked.sizeName,
    sizeId: picked.sizeId,
    unitPrice: picked.price,
    lineTotal: picked.price * item.qty,
  };

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: pick a product for an unresolved addition (external_select) ──────────

async function handleModAddSearch({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const sizeId = action.selected_option.value;
  const idx = parseInt((action.block_id || "").split("_").pop(), 10);

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  // Find the product in the index
  let found = null;
  for (const p of getProductIndex()) {
    const s = (p.sizes || []).find((sz) => sz && sz.id === sizeId);
    if (s) {
      found = {
        productName: p.name,
        sizeName: s.name,
        sizeId: s.id,
        unitPrice: s.price,
      };
      break;
    }
  }
  if (!found) return;

  // Move from unresolved to addItems
  modState.mod.unresolvedAdditions.splice(idx, 1);
  modState.mod.addItems.push({
    ...found,
    qty: 1,
    lineTotal: found.unitPrice,
    candidates: [],
  });

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: pick which order item to remove (when multiple candidates match) ─────

async function handleModRemovePick({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const sizeId = action.selected_option.value;
  const idx = parseInt((action.block_id || "").split("_").pop(), 10);

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const item = modState.mod.removeItems[idx];
  if (!item) return;

  const orderItem = (modState.confirmedOrder.items || []).find(
    (oi) => oi.sizeId === sizeId,
  );
  if (!orderItem) return;

  modState.mod.removeItems[idx] = {
    productName: orderItem.productName,
    sizeName: orderItem.sizeName,
    sizeId: orderItem.sizeId,
    qty: orderItem.qty,
    unitPrice: orderItem.unitPrice,
    lineTotal: orderItem.lineTotal,
    candidates: item.candidates || [],
  };

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: open full catalog search modal for an add item ──────────────────────

async function handleModAddSearchBtn({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const value = action.value || "";

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;

  const isUnresolved = value.startsWith("u_");
  const idx = parseInt(isUnresolved ? value.slice(2) : value, 10);

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildModAddSearchModal({
      channelId,
      modMessageTs,
      idx,
      isUnresolved,
      threadTs: body.container.thread_ts || null,
    }),
  });
}

// ── Mod: full catalog search modal submitted → update add item ────────────────

async function handleModAddSearchModalSubmit({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, modMessageTs, idx, isUnresolved, threadTs = null } = meta;
  const selectedSizeId =
    view.state.values.product_select.product_search_select.selected_option
      ?.value;
  if (!selectedSizeId) return;

  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ Modification state was lost (the bot may have restarted). Please re-send the modification request." });
    return;
  }

  let found = null;
  for (const product of getProductIndex()) {
    const size = (product.sizes || []).find(
      (s) => s && s.id === selectedSizeId,
    );
    if (size) {
      found = { product, size };
      break;
    }
  }
  if (!found) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: "⚠️ That product could not be matched in the current catalogue. Please try searching again." });
    return;
  }

  const newItem = {
    productName: found.product.name,
    sizeName: found.size.name,
    sizeId: found.size.id,
    qty: 1,
    unitPrice: found.size.price,
    lineTotal: found.size.price,
    candidates: [],
  };

  if (isUnresolved) {
    modState.mod.unresolvedAdditions.splice(idx, 1);
    modState.mod.addItems.push(newItem);
  } else {
    const existing = modState.mod.addItems[idx];
    if (existing) {
      newItem.qty = existing.qty;
      newItem.lineTotal = found.size.price * existing.qty;
    }
    modState.mod.addItems[idx] = newItem;
  }

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: pick order item to remove for unresolved removal ────────────────────

async function handleModRemoveUnresolvedPick({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const sizeId = action.selected_option.value;
  const idx = parseInt((action.block_id || "").split("_").pop(), 10);

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const orderItem = (modState.confirmedOrder.items || []).find(
    (oi) => oi.sizeId === sizeId,
  );
  if (!orderItem) return;

  modState.mod.unresolvedRemovals.splice(idx, 1);
  modState.mod.removeItems.push({
    productName: orderItem.productName,
    sizeName: orderItem.sizeName,
    sizeId: orderItem.sizeId,
    qty: orderItem.qty,
    unitPrice: orderItem.unitPrice,
    lineTotal: orderItem.lineTotal,
    candidates: [],
  });

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: select delivery zone from external_select ───────────────────────────

async function handleModZoneSelect({ ack, body, client }) {
  await ack();
  const action = body.actions[0];
  const zoneId = action.selected_option.value;

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const zone = getZoneById(zoneId);
  if (!zone) return;

  modState.mod.newZoneId = zone.id;
  modState.mod.newZoneName = zone.name;
  modState.mod.newBranch = zone.branch;
  modState.mod.newFee = zone.price;

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: open city picker modal ───────────────────────────────────────────────

async function handleModCityPickerBtn({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  const currentAddress = modState
    ? modState.mod.newAddress ||
      modState.confirmedOrder.fulfillment?.address ||
      modState.confirmedOrder.fulfillment?.zoneName ||
      ""
    : "";

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildModCityPickerModal(
      JSON.stringify({ channelId, modMessageTs, threadTs: body.container.thread_ts || null }),
      currentAddress,
    ),
  });
}

// ── Mod: city picker submitted ────────────────────────────────────────────────

async function handleModCityPickerSubmit({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, modMessageTs } = meta;
  const modState = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const namedZoneId = view.state.values.mod_named_zone_select?.mod_zone_search_select?.selected_option?.value;
  const rideHailId  = view.state.values.mod_ride_hail_select?.mod_ride_hail_input?.selected_option?.value;
  const pickupId    = view.state.values.mod_pickup_select?.mod_pickup_input?.selected_option?.value;
  const addressText = (
    view.state.values.mod_address_input?.mod_address_text?.value || ""
  ).trim();

  const cities = store.getCities();

  if (namedZoneId) {
    const zone = getZoneById(namedZoneId);
    if (zone) {
      modState.mod.newZoneId   = zone.id;
      modState.mod.newZoneName = zone.name;
      modState.mod.newBranch   = zone.branch;
      modState.mod.newFee      = zone.price;
      modState.mod.newAddress  = addressText || zone.name;
    }
  } else if (rideHailId) {
    const tier = (cities.rideHailTiers || []).find((t) => t.id === rideHailId);
    if (tier) {
      modState.mod.newZoneId   = tier.id;
      modState.mod.newZoneName = tier.name;
      modState.mod.newBranch   = tier.branch;
      modState.mod.newFee      = tier.price;
      modState.mod.newAddress  = addressText || tier.name;
    }
  } else if (pickupId) {
    const row = (cities.pickupRows || []).find((r) => r.id === pickupId);
    if (row) {
      modState.mod.newZoneId   = row.id;
      modState.mod.newZoneName = row.name;
      modState.mod.newBranch   = pickupBranch(row);
      modState.mod.newFee      = 0;
      modState.mod.newAddress  = addressText || row.name;
    }
  } else {
    return; // nothing selected
  }

  // Reset payment gate if fee changed — user must re-confirm
  delete modState.mod.paymentStatus;
  delete modState.mod.modIncrease;
  delete modState.mod.stagedPayment;

  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification",
    blocks: buildModReviewBlocks(modState.mod, modState.confirmedOrder),
  });
}

// ── Mod: payment gate — Try Different Name ────────────────────────────────────

async function handleModTryPaymentName({ ack, body, client }) {
  await ack();

  const channelId   = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const threadTs     = body.container.thread_ts || null;
  const modState     = modStateMap.get(stateKey(channelId, modMessageTs));
  const mod          = modState?.mod;

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildPaymentNameModal(
      JSON.stringify({ context: "mod", channelId, modMessageTs, confirmedBy: body.user.id, threadTs }),
      {
        stagedAmountDiff: mod?.stagedPayment?.amountDiff ?? null,
        baseAmount: mod?.modIncrease ?? null,
        initialPayerName: mod?.stagedPayment?.payerName || null,
      },
    ),
  });
}

// ── Mod: payment gate — Request / Resend OTP ──────────────────────────────────

async function handleModRequestOtp({ ack, body, client }) {
  await ack();

  const channelId    = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const threadTs     = body.container.thread_ts || null;
  const modState     = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;

  const { confirmedOrder, mod } = modState;

  // Pass a synthetic order so the WhatsApp message shows the top-up amount and added items
  const otpOrder = {
    customer:    confirmedOrder.customer,
    recipient:   confirmedOrder.recipient,
    orderTotal:  mod.modIncrease,
    items:       mod.addItems,
  };

  let slackThreadLink = null;
  try {
    const pl = await client.chat.getPermalink({ channel: channelId, message_ts: modMessageTs });
    if (pl.ok) slackThreadLink = pl.permalink;
  } catch (_) {}

  try {
    await requestOverrideOtp(confirmedOrder.clientReference, otpOrder, slackThreadLink, {
      branch: confirmedOrder.fulfillment?.branch,
      slackUserId: body.user.id,
    });
  } catch (err) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Could not send OTP: ${err.message}` });
    return;
  }

  mod.paymentStatus = "otp_pending";
  await client.chat.update({
    channel: channelId,
    ts: modMessageTs,
    text: "Order Modification — OTP Pending",
    blocks: buildModReviewBlocks(mod, confirmedOrder),
  });

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildOtpModal(
      JSON.stringify({ context: "mod", channelId, modMessageTs, confirmedBy: body.user.id, threadTs, slackThreadLink }),
    ),
  });
}

// ── Mod: Enter OTP — reopen modal without resending (mobile fix) ──────────────

async function handleModEnterOtp({ ack, body, client }) {
  await ack();

  const channelId    = body.container.channel_id;
  const modMessageTs = body.container.message_ts;

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildOtpModal(
      JSON.stringify({ context: "mod", channelId, modMessageTs, confirmedBy: body.user.id, threadTs: body.container.thread_ts || null }),
    ),
  });
}

// ── /menu command ─────────────────────────────────────────────────────────────

async function handleMenuCommand({ command, ack, client }) {
  console.log(" =========== \n\n", command, `\n\n`);

  await ack();
  await client.views.open({
    trigger_id: command.trigger_id,
    view: buildMenuModal(),
  });
}

async function handleMenuSearchOptions({ options, ack }) {
  const query = (options.value || "").trim();
  let candidates;
  if (query.length < 2) {
    candidates = getProductIndex()
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((p) =>
        p.sizes.map((s) => ({
          productName: p.name,
          sizeName: s.name,
          sizeId: s.id,
          price: s.price,
        })),
      )
      .slice(0, 100);
  } else {
    candidates = matchProduct(query, null, null, null, 100);
  }
  await ack({
    options: candidates.map((c) => ({
      text: {
        type: "plain_text",
        text: trunc(`${c.productName} · ${c.sizeName} — ${fmt(c.price)}`, 75),
      },
      value: c.sizeId,
    })),
  });
}

async function handleMenuSelect({ ack }) {
  await ack();
}

async function handleMenuSearch({ ack, body, action, client }) {
  await ack();
  const query = action.value || "";
  try {
    await client.views.update({
      view_id: body.view.id,
      view: buildMenuModal(query),
    });
  } catch (err) {
    console.error("[menu] views.update failed:", err.message);
  }
}

// ── /cities command ───────────────────────────────────────────────────────────

async function handleCitiesCommand({ command, ack, client }) {
  await ack();
  await client.views.open({
    trigger_id: command.trigger_id,
    view: buildCitiesModal(),
  });
}

async function handleCitiesSearchOptions({ options, body, ack }) {
  const userBranches = getUserBranches(body?.user?.id);
  const query = normalize(options.value || "").trim();
  const cities = store.getCities();
  let zones = (cities.namedZones || []).filter((z) => !z.isSurge);
  let rideHailTiers = cities.rideHailTiers || [];
  if (userBranches.length) {
    const allowed = new Set(userBranches.map((b) => b.toLowerCase()));
    const matchesBranch = (z) => allowed.has((z.branch || "").toLowerCase());
    zones = zones.filter(matchesBranch);
    rideHailTiers = rideHailTiers.filter(matchesBranch);
  }
  const allOptions = [...zones, ...rideHailTiers];

  let results;
  if (query.length < 2) {
    results = [...zones]
      .sort((a, b) => a.name.localeCompare(b.name))
      .concat(rideHailTiers)
      .slice(0, 100);
  } else {
    const qTokens = query.split(" ").filter((t) => t.length >= 2);
    results = allOptions
      .map((z) => {
        const zn = z.normalized;
        let score = 0;
        if (zn === query) score = 1;
        else if (zn.startsWith(query)) score = 0.95;
        else if (zn.includes(query)) score = 0.85;
        else if (query.includes(zn)) score = 0.8;
        else {
          let matches = 0;
          for (const t of qTokens) {
            if (zn.includes(t) || zn.split(" ").some((zt) => zt.startsWith(t)))
              matches++;
          }
          score = qTokens.length > 0 ? matches / qTokens.length : 0;
        }
        return { zone: z, score };
      })
      .filter((r) => r.score > 0)
      .sort(
        (a, b) => b.score - a.score || a.zone.name.localeCompare(b.zone.name),
      )
      .slice(0, 100)
      .map((r) => r.zone);
  }

  await ack({
    options: results.map((z) => ({
      text: {
        type: "plain_text",
        text: zoneOptionText(z),
      },
      value: z.id,
    })),
  });
}

async function handleCitiesSelect({ ack, body, client }) {
  await ack();
  try {
    const zoneId = body.actions?.[0]?.selected_option?.value;
    const zone = zoneId ? getZoneById(zoneId) : null;
    await client.views.update({
      view_id: body.view.id,
      view: buildCitiesModal(zone),
    });
  } catch (err) {
    console.error("[handleCitiesSelect]", err.message);
  }
}

// ── Version command ───────────────────────────────────────────────────────────

async function handleVersionCommand({ message, say }) {
  const { version } = require("../../package.json");
  await say({
    text: `Zupa Order Bot v${version}`,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Zupa Order Bot*  \`v${version}\`` },
      },
    ],
    thread_ts: message.thread_ts || message.ts,
  });
}

// ── /summary command ──────────────────────────────────────────────────────────

async function handleSummaryCommand({ command, ack, client }) {
  console.log(" =========== \n\n", command, `\n\n`);
  await ack();

  const userId = command.user_id;
  const channelId = command.channel_id;

  try {
    const arg = (command.text || "").trim();
    const offsetDays = /^-?\d+$/.test(arg) ? parseInt(arg, 10) : 0;

    const orders = getDailySummary(userId, offsetDays);

    const dateLabel = new Date(
      Date.now() + 3600_000 * (1 + offsetDays),
    ).toLocaleDateString("en-NG", {
      timeZone: "Africa/Lagos",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });

    await client.views.open({
      trigger_id: command.trigger_id,
      view: buildSummaryModal(orders, dateLabel, channelId, userId, offsetDays),
    });
  } catch (err) {
    console.error("[handleSummaryCommand] Error:", err);
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: userId,
        text: `❌ Could not open summary: ${err.message}`,
      })
      .catch(() => {});
  }
}

// ── /daily-summary command ────────────────────────────────────────────────────

// Usage: /daily-summary [main|restaurant|terminal] [offsetDays]  (either order, both optional — defaults to main, today)
async function handleDailySummaryCommand({ command, ack, client }) {
  await ack();

  const channelId = command.channel_id;
  const userId = command.user_id;

  try {
    const tokens = (command.text || "").trim().split(/\s+/).filter(Boolean);
    let source = "main";
    let offsetDays = 0;
    for (const token of tokens) {
      if (/^main$/i.test(token)) source = "main";
      else if (/^(restaurant|terminal)$/i.test(token)) source = "restaurant";
      else if (/^-?\d+$/.test(token)) offsetDays = parseInt(token, 10);
    }

    const lagosDate = (off) =>
      new Date(Date.now() + off * 86_400_000).toLocaleDateString("en-CA", {
        timeZone: "Africa/Lagos",
      });

    const dateLabel = new Date(
      Date.now() + offsetDays * 86_400_000,
    ).toLocaleDateString("en-NG", {
      timeZone: "Africa/Lagos",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });

    if (source === "restaurant") {
      const [terminalData, yesterdayTerminalData] = await Promise.all([
        fetchTerminalDailySummary(
          lagosDate(offsetDays),
          lagosDate(offsetDays),
          { slackUserId: userId },
        ).catch((err) => {
          console.error("[daily-summary] Terminal API:", err.message);
          return null;
        }),
        fetchTerminalDailySummary(
          lagosDate(offsetDays - 1),
          lagosDate(offsetDays - 1),
          { slackUserId: userId },
        ).catch(() => null),
      ]);

      if (!terminalData || (terminalData.orders?.total || 0) === 0) {
        await client.chat.postEphemeral({
          channel: channelId,
          user: userId,
          text: `📊 No restaurant (terminal) order data available for ${dateLabel}.`,
        });
        return;
      }

      await client.chat.postMessage({
        channel: channelId,
        text: `🏬 Restaurant Order Daily Summary — ${dateLabel}`,
        blocks: buildTerminalDailySummaryBlocks(terminalData, dateLabel, yesterdayTerminalData),
      });
      return;
    }

    // Fetch kitchen data and CSR orders in parallel
    const [kitchenData, yesterdayData, allOrders] = await Promise.all([
      fetchKitchenSummary(lagosDate(offsetDays), lagosDate(offsetDays), {
        slackUserId: userId,
      }).catch((err) => {
        console.error("[daily-summary] Kitchen API:", err.message);
        return null;
      }),
      fetchKitchenSummary(
        lagosDate(offsetDays - 1),
        lagosDate(offsetDays - 1),
        { slackUserId: userId },
      ).catch(() => null),
      Promise.resolve(getAllOrdersToday(offsetDays)),
    ]);

    const channelOrders = allOrders.filter((o) => o._channelId === channelId);

    if (!kitchenData && channelOrders.length === 0) {
      await client.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: `📊 No data available for ${dateLabel}.`,
      });
      return;
    }

    await client.chat.postMessage({
      channel: channelId,
      text: `📊 Daily Operations Report — ${dateLabel}`,
      blocks: buildDailyReportBlocks(
        kitchenData,
        yesterdayData,
        channelOrders,
        dateLabel,
        lagosDate(offsetDays),
      ),
    });
  } catch (err) {
    console.error("[handleDailySummaryCommand]", err);
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: userId,
        text: `❌ Could not generate summary: ${err.message}`,
      })
      .catch(() => {});
  }
}

// ── Daily report: view orders with unconfirmed payment ────────────────────────

// Re-fetches the kitchen summary + our own CSR/OTP records for a given Lagos date and
// returns the enriched unconfirmed-orders list. Stateless by design — refetched fresh on
// every click instead of relying on an in-memory cache from when the report was posted,
// so it survives bot restarts between "posted the report" and "clicked the button".
async function _loadUnconfirmedOrders(reportDate, slackUserId) {
  const kitchenData = await fetchKitchenSummary(reportDate, reportDate, { slackUserId });
  const unconfirmed = kitchenData?.unconfirmed || { total: 0, totalAmount: 0, orders: [] };
  const { startMs, endMs } = lagosDateBoundsForDate(reportDate);
  const lookup = _buildClientRefLookup(getOrdersForPeriod(startMs, endMs));
  const enriched = _enrichUnconfirmedOrders(unconfirmed.orders, lookup);
  return { unconfirmed, enriched };
}

async function handleShowUnconfirmedOrders({ ack, body, action, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const reportDate = action.value;

  let unconfirmed, enriched;
  try {
    ({ unconfirmed, enriched } = await _loadUnconfirmedOrders(reportDate, body.user.id));
  } catch (err) {
    await ephem(client, {
      channel: channelId,
      user: body.user.id,
      text: `⚠️ Could not load unconfirmed orders: ${err.message}`,
    });
    return;
  }

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildUnconfirmedOrdersModal(
      JSON.stringify({ channelId, reportTs: ts, reportDate }),
      unconfirmed,
      enriched,
      _humanDateLabel(reportDate),
    ),
  });
}

async function handleUnconfirmedOrdersPost({ ack, body, view, client }) {
  await ack({ response_action: "clear" });

  const { channelId, reportTs, reportDate } = JSON.parse(view.private_metadata || "{}");

  let unconfirmed, enriched;
  try {
    ({ unconfirmed, enriched } = await _loadUnconfirmedOrders(reportDate, body.user.id));
  } catch (err) {
    await ephem(client, {
      channel: channelId,
      user: body.user.id,
      text: `⚠️ Could not load unconfirmed orders: ${err.message}`,
    });
    return;
  }

  // Resolve each order's main Slack thread link so the posted list can jump straight to it.
  await Promise.all(
    enriched.map(async (o) => {
      if (!o.channelId || !o.ts) return;
      try {
        const pl = await client.chat.getPermalink({ channel: o.channelId, message_ts: o.ts });
        if (pl.ok) o.threadLink = pl.permalink;
      } catch (_) {
        // No permalink available (e.g. bot no longer in that channel) — omit the link.
      }
    }),
  );

  const dateLabel = _humanDateLabel(reportDate);
  await client.chat.postMessage({
    channel: channelId,
    thread_ts: reportTs,
    text: `📋 Orders with Unconfirmed Payment — ${dateLabel}`,
    blocks: buildUnconfirmedOrdersBlocks(unconfirmed, enriched, dateLabel),
  });
}

// ── /weekly-summary ───────────────────────────────────────────────────────────

async function handleWeeklySummaryCommand({ command, ack, client }) {
  await ack();
  const channelId = command.channel_id;
  const userId = command.user_id;
  try {
    const lagosDate = (off) =>
      new Date(Date.now() + off * 86_400_000).toLocaleDateString("en-CA", {
        timeZone: "Africa/Lagos",
      });

    const [y, m, d] = lagosDate(0).split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const daysFromMonday = dow === 0 ? 6 : dow - 1;

    const thisStart = lagosDate(-daysFromMonday);
    const thisEnd = lagosDate(0);
    const prevStart = lagosDate(-daysFromMonday - 7);
    const prevEnd = lagosDate(-7);

    const { startMs, endMs } = lagosWeekBounds();
    const allOrders = getOrdersForPeriod(startMs, endMs);
    const otpOrders = getOtpOverridesForPeriod(startMs, endMs);
    const channelOrders = allOrders.filter((o) => o._channelId === channelId);

    const mondayUtc = new Date(Date.UTC(y, m - 1, d - daysFromMonday));
    const thursday = new Date(mondayUtc.getTime() + 3 * 86_400_000);
    const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
    const weekNum = Math.ceil(((thursday - yearStart) / 86_400_000 + 1) / 7);
    const endStr = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-NG", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const periodLabel = `Week ${weekNum}  ·  Ending ${endStr}`;

    const [kitchenData, prevData] = await Promise.all([
      fetchKitchenSummary(thisStart, thisEnd, { slackUserId: userId }).catch((err) => {
        console.error("[weekly-summary] Kitchen API:", err.message);
        return null;
      }),
      fetchKitchenSummary(prevStart, prevEnd, { slackUserId: userId }).catch(() => null),
    ]);

    if (!kitchenData && channelOrders.length === 0) {
      await client.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: `📊 No data available for ${periodLabel}.`,
      });
      return;
    }

    await client.chat.postMessage({
      channel: channelId,
      text: `📊 Weekly Operations Report — ${periodLabel}`,
      blocks: buildWeeklyReportBlocks(
        kitchenData,
        prevData,
        channelOrders,
        otpOrders,
        periodLabel,
      ),
    });
  } catch (err) {
    console.error("[handleWeeklySummaryCommand]", err);
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: userId,
        text: `❌ Could not generate report: ${err.message}`,
      })
      .catch(() => {});
  }
}

// ── /monthly-summary ──────────────────────────────────────────────────────────

async function handleMonthlySummaryCommand({ command, ack, client }) {
  await ack();
  const channelId = command.channel_id;
  const userId = command.user_id;
  try {
    const lagosDate = (off) =>
      new Date(Date.now() + off * 86_400_000).toLocaleDateString("en-CA", {
        timeZone: "Africa/Lagos",
      });

    const [year, month] = lagosDate(0).split("-").map(Number);
    const thisStart = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const thisEnd = lagosDate(0);

    const lastMonthDate = new Date(Date.UTC(year, month - 2, 1));
    const lmy = lastMonthDate.getUTCFullYear();
    const lmm = lastMonthDate.getUTCMonth() + 1;
    const prevStart = `${String(lmy).padStart(4, "0")}-${String(lmm).padStart(2, "0")}-01`;
    const lastDay = new Date(Date.UTC(year, month - 1, 0));
    const prevEnd = lastDay.toLocaleDateString("en-CA", { timeZone: "UTC" });

    const { startMs, endMs } = lagosMonthBounds();
    const allOrders = getOrdersForPeriod(startMs, endMs);
    const channelOrders = allOrders.filter((o) => o._channelId === channelId);

    const monthLabel = new Date(
      Date.UTC(year, month - 1, 1),
    ).toLocaleDateString("en-NG", { month: "long", year: "numeric" });
    const dateLabel = new Date().toLocaleDateString("en-NG", {
      timeZone: "Africa/Lagos",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const periodLabel = `${monthLabel}  ·  ${dateLabel}`;

    const [kitchenData, prevData] = await Promise.all([
      fetchKitchenSummary(thisStart, thisEnd, { slackUserId: userId }).catch((err) => {
        console.error("[monthly-summary] Kitchen API:", err.message);
        return null;
      }),
      fetchKitchenSummary(prevStart, prevEnd, { slackUserId: userId }).catch(() => null),
    ]);

    if (!kitchenData && channelOrders.length === 0) {
      await client.chat.postEphemeral({
        channel: channelId,
        user: userId,
        text: `📊 No data available for ${periodLabel}.`,
      });
      return;
    }

    await client.chat.postMessage({
      channel: channelId,
      text: `📊 Monthly Operations Report — ${monthLabel}`,
      blocks: buildMonthlyReportBlocks(
        kitchenData,
        prevData,
        channelOrders,
        periodLabel,
      ),
    });
  } catch (err) {
    console.error("[handleMonthlySummaryCommand]", err);
    await client.chat
      .postEphemeral({
        channel: channelId,
        user: userId,
        text: `❌ Could not generate report: ${err.message}`,
      })
      .catch(() => {});
  }
}

// ── /refresh-products ────────────────────────────────────────────────────────

// ── /availability command ─────────────────────────────────────────────────────

function _formatProductForCopy(product) {
  const lines = (product.sizes || [])
    .filter(Boolean)
    .map((s) => {
      const branches = Object.values(s.availableQuantity || {});
      const qty =
        branches.length === 0
          ? "—"
          : branches.map((b) => `${b.branchName}: ${b.quantity}`).join(" · ");
      return `• ${s.name} (${fmt(s.price)}): ${qty}`;
    })
    .join("\n");
  return `*${product.name}*\n${lines}`;
}

// Splits a long string into chunks of maxLen at natural newline boundaries.
function _splitIntoSections(text, maxLen = 2900) {
  const lines = text.split("\n");
  const sections = [];
  let current = "";
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length > maxLen) {
      if (current) sections.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current) sections.push(current);
  return sections;
}

// Posts a dismissible ephemeral — user clicks "✕ Dismiss" and it deletes itself
// via the response_url that Slack injects into the action payload.
async function _postDismissibleEphemeral(client, channelId, userId, sections) {
  const contentBlocks = sections.map((text) => ({
    type: "section",
    text: { type: "mrkdwn", text },
  }));
  contentBlocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "✕  Dismiss" },
        action_id: "avail_dismiss_copy",
        style: "danger",
      },
    ],
  });
  await client.chat.postEphemeral({
    channel: channelId,
    user: userId,
    text: "Availability data",
    blocks: contentBlocks,
  }).catch(() => {});
}

async function handleAvailabilityCommand({ command, ack, client }) {
  await ack();
  try {
    const products = await _fetchAvailability();
    const meta = JSON.stringify({
      channelId: command.channel_id,
      userId: command.user_id,
      query: "",
    });
    await client.views.open({
      trigger_id: command.trigger_id,
      view: buildAvailabilityModal(products, "", meta),
    });
  } catch (err) {
    console.error("[availability] Failed to fetch:", err.message);
    await client.chat.postEphemeral({
      channel: command.channel_id,
      user: command.user_id,
      text: "⚠️ Failed to load availability data. Please try again shortly.",
    });
  }
}

async function handleAvailabilitySearch({ ack, body, action, client }) {
  await ack();
  const query = action.value || "";
  let meta;
  try {
    meta = JSON.parse(body.view?.private_metadata || "{}");
  } catch {
    meta = {};
  }
  meta.query = query;
  try {
    const products = await _fetchAvailability();
    await client.views.update({
      view_id: body.view.id,
      view: buildAvailabilityModal(products, query, JSON.stringify(meta)),
    });
  } catch (err) {
    console.error("[availability] Search update failed:", err.message);
  }
}

async function handleAvailabilityCopyProduct({ ack, body, client }) {
  await ack();
  const productName = body.actions?.[0]?.value;
  let meta;
  try {
    meta = JSON.parse(body.view?.private_metadata || "{}");
  } catch {
    meta = {};
  }
  const { channelId, userId } = meta;
  if (!channelId || !userId || !productName) return;

  const products = await _fetchAvailability().catch(() => null);
  if (!products) return;
  const product = products.find((p) => p.name === productName);
  if (!product) return;

  const text = _formatProductForCopy(product);
  await _postDismissibleEphemeral(client, channelId, userId, [text]);
}

async function handleAvailabilityCopyAll({ ack, body, client }) {
  await ack();
  let meta;
  try {
    meta = JSON.parse(body.view?.private_metadata || "{}");
  } catch {
    meta = {};
  }
  const { channelId, userId, query } = meta;
  if (!channelId || !userId) return;

  const rawProducts = await _fetchAvailability().catch(() => null);
  if (!rawProducts) return;

  const filtered = applyAvailabilityFilter(rawProducts, query || "");
  if (filtered.length === 0) {
    await client.chat.postEphemeral({
      channel: channelId,
      user: userId,
      text: "_No available products to copy._",
    }).catch(() => {});
    return;
  }

  // Group by category, format as plain text
  const byCategory = new Map();
  for (const p of filtered) {
    const cat = p.category || "Products";
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(p);
  }

  let fullText = "";
  for (const [cat, prods] of byCategory) {
    fullText += `*── ${cat} ──*\n`;
    for (const p of prods) {
      fullText += `${_formatProductForCopy(p)}\n\n`;
    }
  }

  const sections = _splitIntoSections(fullText.trim());
  // Stay under 50-block message limit: max 47 content sections + 1 actions block
  const capped = sections.slice(0, 47);
  if (sections.length > 47) {
    capped[capped.length - 1] += "\n\n_…list truncated_";
  }

  await _postDismissibleEphemeral(client, channelId, userId, capped);
}

async function handleAvailabilityDismiss({ ack, body }) {
  await ack();
  const responseUrl = body.response_url;
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delete_original: true }),
  }).catch(() => {});
}

// ── Amount adjustment ─────────────────────────────────────────────────────────

async function handleAmountAdjust({ ack, body, client }) {
  await ack();
  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const order = getOrder(channelId, ts);
  if (!order) return;

  const meta = JSON.stringify({ channelId, ts, threadTs, confirmedBy: body.user.id });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildAmountAdjustModal(meta, order.orderTotal, PAYMENT_ADJUSTMENT_LIMIT, {
      stagedPayerName: order.stagedPayment?.payerName || null,
      initialAmountDiff: order.stagedPayment?.amountDiff ?? null,
    }),
  });
}

// ── Mod: payment gate — Adjust Amount ─────────────────────────────────────────

async function handleModAmountAdjust({ ack, body, client }) {
  await ack();
  const channelId    = body.container.channel_id;
  const modMessageTs = body.container.message_ts;
  const threadTs     = body.container.thread_ts || null;
  const modState      = modStateMap.get(stateKey(channelId, modMessageTs));
  if (!modState) return;
  const { mod } = modState;

  const meta = JSON.stringify({ context: "mod", channelId, modMessageTs, confirmedBy: body.user.id, threadTs });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildAmountAdjustModal(meta, mod.modIncrease, PAYMENT_ADJUSTMENT_LIMIT, {
      baseLabel: "Additional payment due",
      stagedPayerName: mod.stagedPayment?.payerName || null,
      initialAmountDiff: mod.stagedPayment?.amountDiff ?? null,
    }),
  });
}

async function handleAmountAdjustSubmit({ ack, body, view, client }) {
  const rawInput = (
    view.state.values?.adjust_amount_block?.adjust_amount_input?.value || ""
  ).trim();
  const diff = parseFloat(rawInput.replace(/,/g, ""));
  const saveOnly = (
    view.state.values?.adjust_amount_save_block?.adjust_amount_save_checkbox?.selected_options || []
  ).length > 0;

  if (isNaN(diff)) {
    await ack({
      response_action: "errors",
      errors: { adjust_amount_block: "Enter a valid number, e.g. -500 or 300" },
    });
    return;
  }
  // A negative diff raises the search amount above the base total (customer
  // paid more) — unlimited, since there's no risk in searching for a larger,
  // real payment. A positive diff lowers it below the base total (customer
  // paid less) — capped, since that's the direction that could be abused to
  // match a smaller, unrelated payment against an order it doesn't cover.
  if (diff > PAYMENT_ADJUSTMENT_LIMIT) {
    await ack({
      response_action: "errors",
      errors: { adjust_amount_block: `Maximum allowed reduction is ${fmt(PAYMENT_ADJUSTMENT_LIMIT)} — use a negative value for no limit if the customer paid more` },
    });
    return;
  }

  const { context, channelId, ts, modMessageTs, threadTs = null, confirmedBy } = JSON.parse(
    view.private_metadata || "{}",
  );

  // ── Mod context (top-up payment on an order modification) ──────────────────
  if (context === "mod") {
    const modState = modStateMap.get(stateKey(channelId, modMessageTs));
    if (!modState) {
      await ack({
        response_action: "errors",
        errors: { adjust_amount_block: "Modification state not found — please retry." },
      });
      return;
    }
    await ack();
    const { confirmedOrder, mod } = modState;

    if (saveOnly) {
      mod.stagedPayment = { ...mod.stagedPayment, amountDiff: diff };
      await client.chat.update({
        channel: channelId, ts: modMessageTs, text: "Order Modification",
        blocks: buildModReviewBlocks(mod, confirmedOrder),
      }).catch(() => {});
      return;
    }

    const stagedName = mod.stagedPayment?.payerName;
    const adjustedAmount = mod.modIncrease - diff;
    const customerName = stagedName || confirmedOrder.receiptName || confirmedOrder.customer?.name || "";
    const recipientName = stagedName || (confirmedOrder.receiptName
      ? confirmedOrder.recipient?.name || confirmedOrder.customer?.name || customerName
      : confirmedOrder.recipient?.name || customerName);

    let match;
    try {
      match = await verifyPayment(customerName, recipientName, adjustedAmount, {
        branch: confirmedOrder.fulfillment?.branch,
        slackUserId: confirmedBy || body.user.id,
      });
    } catch (err) {
      await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Payment verification error: ${err.message}` });
      return;
    }

    if (match) {
      mod.paymentData = match;
      delete mod.paymentStatus;
      delete mod.stagedPayment;
      await applyModification(client, channelId, modMessageTs, confirmedBy || body.user.id);
    } else {
      await ephem(client, {
        channel: channelId, user: body.user.id, threadTs,
        text: `⚠️ No payment found for adjusted amount *${fmt(adjustedAmount)}*. Try a different value or request an OTP.`,
      });
    }
    return;
  }

  // ── Order context (pre-confirmation payment match) ──────────────────────────
  await ack();

  const order = getOrder(channelId, ts);
  if (!order) return;

  if (saveOnly) {
    order.stagedPayment = { ...order.stagedPayment, amountDiff: diff };
    saveOrder(channelId, ts, order);
    await client.chat.update({
      channel: channelId, ts, text: "Review Order", blocks: buildReviewOrderBlocks(order),
    }).catch(() => {});
    return;
  }

  // formula: adjustedAmount = orderTotal - diff
  // e.g. orderTotal=10000, diff=-500 → sends 10500 (customer paid more)
  const stagedName = order.stagedPayment?.payerName;
  const adjustedAmount = order.orderTotal - diff;
  const customerName = stagedName || order.receiptName || order.customer?.name || "";
  const recipientName = stagedName || (order.receiptName
    ? order.recipient?.name || order.customer?.name || customerName
    : order.recipient?.name || customerName);

  let match;
  try {
    match = await verifyPayment(customerName, recipientName, adjustedAmount, {
      branch: order.fulfillment?.branch,
      slackUserId: confirmedBy,
    });
  } catch (err) {
    await ephem(client, {
      channel: channelId, user: confirmedBy, threadTs,
      text: `⚠️ Payment verification error: ${err.message}`,
    });
    return;
  }

  if (match) {
    order.paymentStatus = "verified";
    order.paymentData = match;
    delete order.stagedPayment;
    clearSharedPaymentFlag(order, channelId, ts);
  } else {
    order.paymentStatus = "not_found";
    await ephem(client, {
      channel: channelId, user: confirmedBy, threadTs,
      text: `⚠️ No payment found for adjusted amount *${fmt(adjustedAmount)}*. Try a different value or request an OTP.`,
    });
  }

  saveOrder(channelId, ts, order);
  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  }).catch(() => {});
}

// ── /set-initial command ──────────────────────────────────────────────────────

async function handleSetInitialCommand({ command, ack, respond }) {
  await ack();
  const text = (command.text || "").trim();

  if (!text) {
    const all = getAllCsrInitials();
    if (all.length === 0) {
      await respond({ response_type: "ephemeral", text: "_No initials registered yet._\nUsage: `/set-initial BB Bimbo`" });
      return;
    }
    const lines = all.map((r) => `*#${r.initial}* → ${r.name}`).join("\n");
    await respond({ response_type: "ephemeral", text: `*Registered CSR Initials:*\n${lines}` });
    return;
  }

  const [initialRaw, ...nameParts] = text.split(/\s+/);
  const initial = initialRaw.toUpperCase();
  const name = nameParts.join(" ").trim();

  if (!/^[A-Z]{1,4}$/.test(initial)) {
    await respond({ response_type: "ephemeral", text: "⚠️ Invalid initial — use 1–4 letters only, e.g. `/set-initial BB Bimbo`" });
    return;
  }
  if (!name) {
    await respond({ response_type: "ephemeral", text: "⚠️ Please provide a name. Usage: `/set-initial BB Bimbo`" });
    return;
  }

  setCsrInitial(initial, name, command.user_id);
  await respond({
    response_type: "in_channel",
    text: `✅ *#${initial}* → *${name}* registered.`,
  });
}

// ── /set-branch command (developer-only: assign a Slack user to a branch) ────

function validBranchList() {
  const cities = store.getCities();
  return [
    ...new Set(
      [
        ...(cities.namedZones || []),
        ...(cities.pickupRows || []),
        ...(cities.rideHailTiers || []),
      ]
        .map((z) => z.branch)
        .filter(Boolean),
    ),
  ];
}

function parseTargetUserId(rawUser) {
  const mentionMatch = rawUser.match(/^<@([A-Z0-9]+)(?:\|[^>]*)?>$/i);
  const targetUserId = mentionMatch ? mentionMatch[1] : rawUser.toUpperCase();
  return /^[UW][A-Z0-9]+$/.test(targetUserId) ? targetUserId : null;
}

// Usage:
//   /set-branch                          → list all assignments
//   /set-branch @user lekki              → add a branch (additive)
//   /set-branch @user lekki,opebi        → add several at once
//   /set-branch remove @user lekki       → remove one branch
//   /set-branch remove @user             → remove all branches (full unassign)
async function handleSetBranchCommand({ command, ack, respond }) {
  await ack();

  if (!APP_MANAGER_USER_IDS.has(command.user_id)) {
    await respond({
      response_type: "ephemeral",
      text: "⚠️ Only app managers can manage branch assignments.",
    });
    return;
  }

  const USAGE =
    "Usage: `/set-branch @user lekki` (add), `/set-branch @user lekki,opebi` (add several), " +
    "`/set-branch remove @user lekki` (remove one), `/set-branch remove @user` (remove all)";

  const text = (command.text || "").trim();

  if (!text) {
    const all = getAllUserBranches();
    if (all.length === 0) {
      await respond({ response_type: "ephemeral", text: `_No branch assignments yet._\n${USAGE}` });
      return;
    }
    const byUser = new Map();
    for (const r of all) {
      if (!byUser.has(r.slack_user_id)) byUser.set(r.slack_user_id, []);
      byUser.get(r.slack_user_id).push(r.branch);
    }
    const lines = [...byUser.entries()]
      .map(([userId, branches]) => `<@${userId}> → *${branches.join(", ")}*`)
      .join("\n");
    await respond({ response_type: "ephemeral", text: `*Branch assignments:*\n${lines}` });
    return;
  }

  const parts = text.split(/\s+/);
  const isRemove = parts[0].toLowerCase() === "remove";
  if (isRemove) parts.shift();

  const rawUser = parts[0];
  const rawBranchArg = parts.slice(1).join(" ");

  if (!rawUser) {
    await respond({ response_type: "ephemeral", text: `⚠️ Please mention a user.\n${USAGE}` });
    return;
  }

  const targetUserId = parseTargetUserId(rawUser);
  if (!targetUserId) {
    await respond({
      response_type: "ephemeral",
      text: `⚠️ Please mention a user or give a raw Slack user ID.\n${USAGE}`,
    });
    return;
  }

  const validBranches = validBranchList();

  if (isRemove) {
    if (!rawBranchArg) {
      const removed = removeUserBranch(targetUserId);
      if (!removed) {
        await respond({ response_type: "ephemeral", text: `⚠️ <@${targetUserId}> has no branch assignment.` });
        return;
      }
      await respond({
        response_type: "in_channel",
        text: `✅ Removed all branch assignments for <@${targetUserId}> — they'll see all branches again.`,
      });
      return;
    }

    const matchedBranch = validBranches.find((b) => b.toLowerCase() === rawBranchArg.toLowerCase());
    if (!matchedBranch) {
      await respond({
        response_type: "ephemeral",
        text: `⚠️ Unknown branch "${rawBranchArg}". Valid branches: ${validBranches.join(", ") || "(none loaded yet)"}`,
      });
      return;
    }

    const removed = removeUserBranch(targetUserId, matchedBranch);
    if (!removed) {
      await respond({ response_type: "ephemeral", text: `⚠️ <@${targetUserId}> isn't assigned to *${matchedBranch}*.` });
      return;
    }

    const remaining = getUserBranches(targetUserId);
    await respond({
      response_type: "in_channel",
      text: remaining.length
        ? `✅ Removed *${matchedBranch}* from <@${targetUserId}>. Remaining: *${remaining.join(", ")}*.`
        : `✅ Removed *${matchedBranch}* from <@${targetUserId}> — they'll see all branches again.`,
    });
    return;
  }

  if (!rawBranchArg) {
    await respond({ response_type: "ephemeral", text: `⚠️ Please specify at least one branch.\n${USAGE}` });
    return;
  }

  const requestedBranches = rawBranchArg.split(",").map((b) => b.trim()).filter(Boolean);
  const resolved = [];
  const unknown = [];
  for (const rb of requestedBranches) {
    const matched = validBranches.find((b) => b.toLowerCase() === rb.toLowerCase());
    if (matched) resolved.push(matched);
    else unknown.push(rb);
  }

  if (unknown.length) {
    await respond({
      response_type: "ephemeral",
      text: `⚠️ Unknown branch(es): ${unknown.join(", ")}. Valid branches: ${validBranches.join(", ") || "(none loaded yet)"}`,
    });
    return;
  }

  for (const b of resolved) addUserBranch(targetUserId, b, command.user_id);
  const all = getUserBranches(targetUserId);
  await respond({
    response_type: "in_channel",
    text: `✅ <@${targetUserId}> now assigned to: *${all.join(", ")}* — their order parsing and \`/cities\` search are scoped to ${all.length > 1 ? "these branches" : "this branch"}.`,
  });
}

// ── /loyalty-balance command (check a customer's loyalty points by phone) ───

async function handleLoyaltyBalanceCommand({ command, ack, respond }) {
  await ack();
  const rawPhone = (command.text || "").trim();

  if (!rawPhone) {
    await respond({
      response_type: "ephemeral",
      text: "Usage: `/loyalty-balance 09028920538`",
    });
    return;
  }

  const phone = formatPhone(rawPhone);

  try {
    const data = await fetchLoyaltyBalance(phone);

    if (!data || !data.found) {
      await respond({
        response_type: "ephemeral",
        text: `⚠️ No customer found for phone number *${phone}*.`,
      });
      return;
    }

    const value = data.available * (data.discountPerPoint || 0);
    await respond({
      response_type: "ephemeral",
      text:
        `*Loyalty balance for ${phone}:*\n` +
        `• Points available: *${data.available}*\n` +
        `• Discount per point: ₦${data.discountPerPoint}\n` +
        `• Redeemable value: ₦${value.toLocaleString()}`,
    });
  } catch (err) {
    console.error("[handleLoyaltyBalanceCommand]", err.message);
    await respond({
      response_type: "ephemeral",
      text: "⚠️ Failed to look up loyalty balance. Please try again shortly.",
    });
  }
}

// ── /coupon-info command (check a coupon code's validity/discount) ─────────

function formatCouponDiscount(discountType, discountValue) {
  if (discountType === "percent") return `${discountValue}% off`;
  if (discountType === "delivery-fee-off") return "Delivery fee waived";
  return `₦${discountValue.toLocaleString()} off`;
}

async function handleCouponInfoCommand({ command, ack, respond }) {
  await ack();
  const code = (command.text || "").trim();

  if (!code) {
    await respond({
      response_type: "ephemeral",
      text: "Usage: `/coupon-info WELCOME10`",
    });
    return;
  }

  try {
    const data = await fetchCouponInfo(code);

    if (!data || !data.valid) {
      await respond({
        response_type: "ephemeral",
        text: `⚠️ *${code}* — ${data?.reason || "Invalid coupon code"}.`,
      });
      return;
    }

    await respond({
      response_type: "ephemeral",
      text:
        `*Coupon ${code}:*\n` +
        `• Status: ✅ Valid\n` +
        `• Discount: ${formatCouponDiscount(data.discountType, data.discountValue)}`,
    });
  } catch (err) {
    console.error("[handleCouponInfoCommand]", err.message);
    await respond({
      response_type: "ephemeral",
      text: "⚠️ Failed to look up coupon. Please try again shortly.",
    });
  }
}

// ── /promo-info command (check the currently active promotion) ─────────────
// Optional text argument names a branch (e.g. `/promo-info abuja`) — same
// free-text branch matching store.getBranchId() already does elsewhere;
// with no argument, falls back to the CSR's own assigned branch (same
// resolveBranchId() convention as verifyPayment/requestOverrideOtp).
async function handlePromoInfoCommand({ command, ack, respond }) {
  await ack();
  const branchText = (command.text || "").trim();

  try {
    const data = await fetchActivePromotion({
      branch: branchText || undefined,
      slackUserId: command.user_id,
    });

    if (!data || !data.active) {
      await respond({
        response_type: "ephemeral",
        text: branchText
          ? `No active promotion for *${branchText}* right now.`
          : "No active promotion right now.",
      });
      return;
    }

    await respond({
      response_type: "ephemeral",
      text: `*${data.name}:*\n${data.description}`,
    });
  } catch (err) {
    console.error("[handlePromoInfoCommand]", err.message);
    await respond({
      response_type: "ephemeral",
      text: "⚠️ Failed to look up the active promotion. Please try again shortly.",
    });
  }
}

async function handleRefreshProductsCommand({ command, ack, respond }) {
  await ack();
  try {
    const { productCount, zoneCount } = await forceRefresh();
    await respond({
      response_type: "in_channel",
      text: `✅ Product catalogue refreshed by <@${command.user_id}> — *${productCount} products* and *${zoneCount} delivery zones* loaded.`,
    });
  } catch (err) {
    console.error("[handleRefreshProductsCommand]", err);
    await respond({
      response_type: "ephemeral",
      text: `❌ Refresh failed: ${err.message}`,
    });
  }
}

// ── /summary modal submit → paste to channel ──────────────────────────────────

async function handleSummarySubmit({ ack, body, view, client }) {
  await ack();

  const meta = JSON.parse(view.private_metadata || "{}");
  const { channelId, userId, offsetDays, dateLabel } = meta;
  if (!channelId || !userId) return;

  const orders = getDailySummary(userId, offsetDays || 0);

  await client.chat.postMessage({
    channel: channelId,
    text: `Daily summary from <@${userId}> — ${dateLabel}`,
    blocks: buildSummaryChannelBlocks(orders, dateLabel, userId),
  });
}

// ── Payment / OTP flow handlers ───────────────────────────────────────────────

async function handleRequestOtp({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const order = getOrder(channelId, ts);
  if (!order) return;

  // Fetch the Slack permalink so Zupa can add a "Go to thread" button in its OTP notification
  let slackThreadLink = null;
  try {
    const pl = await client.chat.getPermalink({ channel: channelId, message_ts: ts });
    if (pl.ok) slackThreadLink = pl.permalink;
  } catch (_) {}

  // Record who requested the OTP so the confirmation card shows the correct CSR
  // when the manager authorizes remotely instead of entering the code in the thread.
  order.otpRequestedBy = body.user.id;
  saveOrder(channelId, ts, order);

  let slackMessages = [];
  try {
    slackMessages = await requestOverrideOtp(order.clientReference, order, slackThreadLink, {
      slackUserId: body.user.id,
    });
  } catch (err) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Could not send OTP: ${err.message}` });
    return;
  }

  order.otpSlackMessages = slackMessages;
  saveOrder(channelId, ts, order);

  // Update message to OTP-pending state so mobile users can re-open the modal
  // without resending (Enter OTP button re-opens; Resend OTP button explicitly resends)
  await client.chat.update({
    channel: channelId,
    ts,
    text: "OTP sent — awaiting entry",
    blocks: buildOtpPendingBlocks(order),
  }).catch(() => {});

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildOtpModal(
      JSON.stringify({ channelId, ts, confirmedBy: body.user.id, threadTs, slackThreadLink }),
    ),
  });
}

async function handleResendOtpModal({ ack, body, view, client }) {
  await ack();

  const meta = JSON.parse(view.private_metadata || "{}");
  const order = getOrder(meta.channelId, meta.ts);

  let notice;
  if (!order) {
    notice = "⚠️  Order not found — close this modal and re-parse the order.";
  } else {
    try {
      await requestOverrideOtp(order.clientReference, order, meta.slackThreadLink || null, {
        slackUserId: meta.confirmedBy || body.user.id,
      });
      notice =
        "✅  *OTP resent.* Enter the new 6-digit code sent to the operator.";
    } catch (err) {
      notice = `⚠️  *Could not resend OTP:* ${err.message}`;
    }
  }

  await client.views
    .update({
      view_id: view.id,
      view: buildOtpModal(view.private_metadata, { notice }),
    })
    .catch(() => {});
}

async function handleRefetchPayment({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  if (!order) return;

  order.paymentStatus = "verifying";
  delete order.paymentData;
  saveOrder(channelId, ts, order);

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });

  verifyPaymentBackground(client, order, channelId, ts);
}

async function handleTryPaymentName({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildPaymentNameModal(
      JSON.stringify({ channelId, ts, threadTs: body.container.thread_ts || null }),
      {
        stagedAmountDiff: order?.stagedPayment?.amountDiff ?? null,
        baseAmount: order?.orderTotal ?? null,
        initialPayerName: order?.stagedPayment?.payerName || null,
      },
    ),
  });
}

async function handlePaymentNameSubmit({ ack, body, view, client }) {
  const meta = JSON.parse(view.private_metadata || "{}");
  const { context, channelId, ts, modMessageTs, confirmedBy, threadTs = null } = meta;
  const paymentName = (
    view.state.values?.payment_name_block?.payment_name_input?.value || ""
  ).trim();
  const saveOnly = (
    view.state.values?.payment_name_save_block?.payment_name_save_checkbox?.selected_options || []
  ).length > 0;

  // ── Mod context ──────────────────────────────────────────────────────────────
  if (context === "mod") {
    const modState = modStateMap.get(stateKey(channelId, modMessageTs));
    if (!modState) {
      await ack({ response_action: "errors", errors: { payment_name_block: "Modification state not found — please retry." } });
      return;
    }
    await ack();

    const { confirmedOrder, mod } = modState;

    if (saveOnly) {
      mod.stagedPayment = { ...mod.stagedPayment, payerName: paymentName };
      await client.chat.update({
        channel: channelId, ts: modMessageTs, text: "Order Modification",
        blocks: buildModReviewBlocks(mod, confirmedOrder),
      }).catch(() => {});
      return;
    }

    const stagedDiff = mod.stagedPayment?.amountDiff;
    const amount = stagedDiff != null ? mod.modIncrease - stagedDiff : mod.modIncrease;

    let match;
    try {
      match = await verifyPayment(paymentName, paymentName, amount, {
        branch: confirmedOrder.fulfillment?.branch,
        slackUserId: confirmedBy || body.user.id,
      });
    } catch (err) {
      await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Payment check failed: ${err.message}` });
      return;
    }

    if (match) {
      mod.paymentData = match;
      delete mod.paymentStatus;
      delete mod.stagedPayment;
      await applyModification(client, channelId, modMessageTs, confirmedBy || body.user.id);
    } else {
      await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ No payment found for *"${paymentName}"* either. Try another name or request an OTP.` });
    }
    return;
  }

  // ── Order context ─────────────────────────────────────────────────────────────
  const order = getOrder(channelId, ts);
  if (!order) {
    await ack({
      response_action: "errors",
      errors: {
        payment_name_block: "Order not found — please re-parse the order.",
      },
    });
    return;
  }

  await ack(); // close modal

  if (saveOnly) {
    order.stagedPayment = { ...order.stagedPayment, payerName: paymentName };
    saveOrder(channelId, ts, order);
    await client.chat.update({
      channel: channelId, ts, text: "Review Order", blocks: buildReviewOrderBlocks(order),
    }).catch(() => {});
    return;
  }

  const baseTotal = order.resolvedPricing ? order.resolvedPricing.grandTotal : order.orderTotal;
  const stagedDiff = order.stagedPayment?.amountDiff;
  const amount = stagedDiff != null ? baseTotal - stagedDiff : baseTotal;

  let match;
  try {
    match = await verifyPayment(paymentName, paymentName, amount, {
      deliveryPrice: order.fulfillment?.fee,
      ...(order.resolvedPricing
        ? { priceResolved: true }
        : { couponCode: order.couponCode, priceType: order.priceType }),
      branch: order.fulfillment?.branch,
      slackUserId: body.user.id,
    });
  } catch (err) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Payment check failed: ${err.message}` });
    return;
  }

  if (match) {
    order.paymentStatus = "verified";
    order.paymentData = match;
    delete order.stagedPayment;
    clearSharedPaymentFlag(order, channelId, ts);
  } else {
    order.paymentStatus = "not_found";
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ No payment found for *"${paymentName}"* either. Try another name or request an OTP.` });
  }

  saveOrder(channelId, ts, order);
  await client.chat
    .update({
      channel: channelId,
      ts,
      text: "Review Order",
      blocks: buildReviewOrderBlocks(order),
    })
    .catch(() => {});
}

// ── Shared-payment flagging: "two orders, one transfer" ──────────────────────
// CSR-facing (not manager-gated) — see src/data/db.js shared_payment_candidates
// and zupa.js verifySiblingPayment. Only ever acts on orders stuck with no
// payment resolved ("not_found" or "error"): once a payment is actually
// matched there's nothing left to resolve, so neither action is offered at
// that point (gated in buildReviewOrderBlocks).

function clearSharedPaymentFlag(order, channelId, ts) {
  if (order.sharedPaymentCandidate) {
    delete order.sharedPaymentCandidate;
    removeSharedPaymentCandidate(channelId, ts);
  }
}

function toPaymentSearchNames(order) {
  const customerName = order.receiptName || order.customer?.name || "";
  const recipientName = order.receiptName
    ? order.recipient?.name || order.customer?.name || customerName
    : order.recipient?.name || customerName;
  return { customerName, recipientName };
}

async function handleMarkSharedPayment({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const order = getOrder(channelId, ts);
  if (!order || (order.paymentStatus !== "not_found" && order.paymentStatus !== "error")) return;

  order.sharedPaymentCandidate = true;
  saveOrder(channelId, ts, order);
  const { customerName, recipientName } = toPaymentSearchNames(order);
  addSharedPaymentCandidate({
    channelId,
    ts,
    threadTs,
    customerName,
    recipientName,
    orderTotal: order.orderTotal,
    clientReference: order.clientReference,
    markedBy: body.user.id,
  });

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  }).catch(() => {});
}

async function handleLinkSiblingPayment({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const order = getOrder(channelId, ts);
  if (!order) return;

  const candidates = getAllSharedPaymentCandidates()
    .filter((c) => !(c.channel_id === channelId && c.ts === ts));

  const meta = JSON.stringify({ channelId, ts, threadTs });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildSiblingPickerModal(candidates, meta, { stagedPayment: order.stagedPayment || null }),
  });
}

async function handleLinkSiblingPaymentSubmit({ ack, body, view, client }) {
  const { channelId, ts, threadTs = null } = JSON.parse(view.private_metadata || "{}");
  const selected = (
    view.state.values?.sibling_candidates_block?.sibling_candidates_checkboxes?.selected_options || []
  ).map((o) => o.value);
  const saveOnly = (
    view.state.values?.sibling_save_block?.sibling_save_checkbox?.selected_options || []
  ).length > 0;

  if (!selected.length) {
    await ack({
      response_action: "errors",
      errors: { sibling_candidates_block: "Select at least one order" },
    });
    return;
  }
  await ack();

  const order = getOrder(channelId, ts);
  if (!order) return;

  // "Save only" — stage which order(s) to combine with, same as Adjust
  // Amount / Try Different Name stage their own field, so a CSR can set this
  // now and go adjust the name/amount (or vice versa) before finally
  // searching from whichever modal they reach last.
  if (saveOnly) {
    order.stagedPayment = { ...order.stagedPayment, siblingRefs: selected };
    saveOrder(channelId, ts, order);
    await client.chat.update({
      channel: channelId, ts, text: "Review Order", blocks: buildReviewOrderBlocks(order),
    }).catch(() => {});
    return;
  }

  // Resolve each selected candidate to its live draft (falling back to the
  // snapshot taken when it was marked, if the in-memory draft is gone —
  // e.g. after a restart before pending orders finish restoring).
  const siblings = selected.map((v) => {
    const sep = v.indexOf(":");
    const cChannelId = v.slice(0, sep);
    const cTs = v.slice(sep + 1);
    return {
      channelId: cChannelId,
      ts: cTs,
      order: getOrder(cChannelId, cTs),
      candidate: getSharedPaymentCandidate(cChannelId, cTs),
    };
  }).filter((s) => s.order || s.candidate);

  const group = [
    { ...toPaymentSearchNames(order), grandTotal: order.orderTotal },
    ...siblings.map((s) => s.order
      ? { ...toPaymentSearchNames(s.order), grandTotal: s.order.orderTotal }
      : { customerName: s.candidate.customer_name, recipientName: s.candidate.recipient_name, grandTotal: s.candidate.order_total }),
  ];
  // A name/amount correction already staged on the current order (via Adjust
  // Amount / Try Different Name's own "Save only") is applied automatically —
  // this modal doesn't collect them again. The transfer may have been sent
  // by someone (a friend, a relative) not named on any of the orders, same
  // idea as "Try Different Name" on a single order.
  const effectivePayerName = order.stagedPayment?.payerName || null;
  if (effectivePayerName) {
    for (const o of group) o.payerName = effectivePayerName;
  }
  const effectiveAmountDiff = order.stagedPayment?.amountDiff ?? null;

  let match;
  try {
    match = await verifySiblingPayment(
      group,
      { branch: order.fulfillment?.branch, slackUserId: body.user.id },
      { amountDiff: effectiveAmountDiff },
    );
  } catch (err) {
    await ephem(client, { channel: channelId, user: body.user.id, threadTs, text: `⚠️ Sibling payment search failed: ${err.message}` });
    return;
  }

  if (!match) {
    await ephem(client, {
      channel: channelId, user: body.user.id, threadTs,
      text: "⚠️ No single payment found covering this group's combined total. Double-check the amounts, or try again once the transfer shows up.",
    });
    return;
  }

  // Every member that still has a live draft gets the full list of the
  // *other* members it's linked to — so whichever one gets pushed first
  // (manual confirm or OTP) can cascade the push to the rest (see
  // executePushCascade). Siblings with no live draft (candidate-only
  // snapshot, e.g. after a restart) have nothing to push later, so they're
  // left out of the link list entirely.
  const liveMembers = [
    { channelId, ts },
    ...siblings.filter((s) => s.order).map((s) => ({ channelId: s.channelId, ts: s.ts })),
  ];
  const linksFor = (self) => liveMembers.filter((m) => !(m.channelId === self.channelId && m.ts === self.ts));

  order.paymentStatus = "verified";
  order.paymentData = match;
  order.linkedSiblingOrders = linksFor({ channelId, ts });
  delete order.sharedPaymentCandidate;
  delete order.stagedPayment;
  saveOrder(channelId, ts, order);
  removeSharedPaymentCandidate(channelId, ts);
  await client.chat.update({
    channel: channelId, ts, text: "Review Order", blocks: buildReviewOrderBlocks(order),
  }).catch(() => {});

  for (const s of siblings) {
    removeSharedPaymentCandidate(s.channelId, s.ts);
    if (!s.order) continue; // draft gone — nothing left to re-render, candidate row is cleared above
    s.order.paymentStatus = "verified";
    s.order.paymentData = match;
    s.order.linkedSiblingOrders = linksFor({ channelId: s.channelId, ts: s.ts });
    delete s.order.sharedPaymentCandidate;
    delete s.order.stagedPayment;
    saveOrder(s.channelId, s.ts, s.order);
    await client.chat.update({
      channel: s.channelId, ts: s.ts, text: "Review Order", blocks: buildReviewOrderBlocks(s.order),
    }).catch(() => {});
  }
}

async function handleEnterOtp({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const confirmedBy = body.user.id;

  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildOtpModal(JSON.stringify({ channelId, ts, confirmedBy, threadTs: body.container.thread_ts || null })),
  });
}

async function handleOtpVerifySubmit({ ack, body, view, client }) {
  const meta = JSON.parse(view.private_metadata || "{}");
  const { context, channelId, ts, modMessageTs, confirmedBy, threadTs = null } = meta;
  const otp = view.state.values?.otp_block?.otp_input?.value?.trim() || "";

  // ── Mod context ──────────────────────────────────────────────────────────────
  if (context === "mod") {
    const modState = modStateMap.get(stateKey(channelId, modMessageTs));
    if (!modState) {
      await ack({ response_action: "errors", errors: { otp_block: "Modification state not found — please retry." } });
      return;
    }

    try {
      await verifyOverrideOtp(modState.confirmedOrder.clientReference, otp, {
        branch: modState.confirmedOrder.fulfillment?.branch,
        slackUserId: confirmedBy || body.user.id,
      });
    } catch (err) {
      const msg = err.message.includes("expired")
        ? "OTP has expired. Close this modal and request a new one."
        : err.message.includes("No OTP requested")
          ? 'No OTP was requested. Use the "Request Override OTP" button first.'
          : `Invalid OTP — ${err.message}`;
      await ack({ response_action: "errors", errors: { otp_block: msg } });
      return;
    }

    await ack();
    modState.mod.otpOverride = true;
    delete modState.mod.paymentStatus;
    await applyModification(client, channelId, modMessageTs, confirmedBy || body.user.id);
    return;
  }

  // ── Order context ─────────────────────────────────────────────────────────────
  const order = getOrder(channelId, ts);

  if (!order) {
    await ack({
      response_action: "errors",
      errors: {
        otp_block: "Order state not found — please re-parse the order.",
      },
    });
    return;
  }

  try {
    await verifyOverrideOtp(order.clientReference, otp, {
      branch: order.fulfillment?.branch,
      slackUserId: confirmedBy,
    });
  } catch (err) {
    const msg = err.message.includes("expired")
      ? "OTP has expired. Close this modal and request a new one."
      : err.message.includes("No OTP requested")
        ? 'No OTP was requested for this order. Use the "Request Override OTP" button first.'
        : `Invalid OTP — ${err.message}`;
    await ack({ response_action: "errors", errors: { otp_block: msg } });
    return;
  }

  await ack();
  order.otpOverride = true;
  order.otpAuthorizedBy = confirmedBy;
  clearSharedPaymentFlag(order, channelId, ts);
  await executePushCascade(order, confirmedBy, channelId, ts, client, threadTs);
}

async function handleBackToReview({ ack, body, client }) {
  await ack();

  const channelId = body.container.channel_id;
  const ts = body.container.message_ts;
  const order = getOrder(channelId, ts);
  if (!order) return;

  await client.chat.update({
    channel: channelId,
    ts,
    text: "Review Order",
    blocks: buildReviewOrderBlocks(order),
  });
}

// ── OTP remote authorization ──────────────────────────────────────────────────

function findOrderByClientRef(clientReference) {
  for (const [key, order] of orderStateMap.entries()) {
    if (order.clientReference === clientReference) {
      const colonIdx = key.indexOf(':');
      return { channelId: key.slice(0, colonIdx), ts: key.slice(colonIdx + 1), order };
    }
  }
  return null;
}

async function handleOtpAuthorize({ ack, body, client }) {
  await ack();

  const clientReference = body.actions?.[0]?.value;
  const authorizerId = body.user.id;
  const otpChannelId = body.channel?.id;
  const otpMessageTs = body.message?.ts;

  if (!clientReference) return;

  // Validate with Zupa that an OTP was issued for this reference and hasn't expired.
  try {
    await authorizeOtpOverride(clientReference, { slackUserId: authorizerId });
  } catch (err) {
    if (otpChannelId) {
      await client.chat.postEphemeral({
        channel: otpChannelId,
        user: authorizerId,
        text: `⚠️ Authorization failed: ${err.message}`,
      });
    }
    return;
  }

  // Build the authorised blocks from the clicking manager's message as the template.
  // All managers received the same OTP message content, so this works for all.
  const originalBlocks = body.message?.blocks || [];
  const authorisedBlocks = [
    ...originalBlocks.filter((b) => b.type !== "actions"),
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `✅  *Authorised by <@${authorizerId}>*` }],
    },
  ];

  // Find the pending order to get all managers' message coordinates.
  const found = findOrderByClientRef(clientReference);

  // Update every manager's OTP DM. Fall back to just the clicking manager's message
  // if the order isn't in memory (e.g. after a bot restart).
  const messagesToUpdate =
    found?.order?.otpSlackMessages?.length > 0
      ? found.order.otpSlackMessages
      : otpChannelId && otpMessageTs
        ? [{ channelId: otpChannelId, messageTs: otpMessageTs }]
        : [];

  for (const msg of messagesToUpdate) {
    await client.chat
      .update({
        channel: msg.channelId,
        ts: msg.messageTs,
        blocks: authorisedBlocks,
        text: "Payment Override OTP Request — Authorised",
      })
      .catch((err) => console.error(`[handleOtpAuthorize] update channel=${msg.channelId}`, err.message));
  }

  if (!found) {
    if (otpChannelId) {
      await client.chat.postEphemeral({
        channel: otpChannelId,
        user: authorizerId,
        text: `✅ Authorised — but the order isn't in memory (bot may have restarted). The CSR can enter the OTP manually in the order thread to confirm.`,
      });
    }
    return;
  }

  const { channelId, ts, order } = found;
  order.otpOverride = true;
  order.otpAuthorizedBy = authorizerId;
  order.otpSlackBlocks = authorisedBlocks;
  clearSharedPaymentFlag(order, channelId, ts);
  saveOrder(channelId, ts, order);

  if (!isOrderReadyToPush(order)) {
    // Authorised, but the order still needs a CSR's attention (unresolved
    // items/zone, or a missing IOU phone) — leave it for them to resolve and
    // confirm manually, same as before this auto-push existed.
    await client.chat.update({
      channel: channelId,
      ts,
      text: "Review Order — OTP authorised",
      blocks: buildReviewOrderBlocks(order),
    }).catch(() => {});
    if (otpChannelId) {
      await client.chat.postEphemeral({
        channel: otpChannelId,
        user: authorizerId,
        text: "✅ Authorised — but the order still needs attention (unresolved items/zone, or a missing IOU phone) before it can be pushed. The CSR will need to confirm it manually once that's resolved.",
      }).catch(() => {});
    }
    return;
  }

  // Ready — push immediately instead of waiting for the CSR to click Confirm.
  // confirmedBy is whoever requested the OTP (the CSR), not the authorising
  // manager, so the confirmation card attributes the order correctly.
  await executePushCascade(order, order.otpRequestedBy || authorizerId, channelId, ts, client, null);
}

// Updates all managers' OTP Slack messages with a new status line.
// Uses the blocks stored on the order (otpSlackBlocks) as the base template to avoid
// a conversations.history API call. Returns the new blocks so callers can persist them.
async function _updateOtpMessageStatus(client, order, statusText) {
  if (!order.otpSlackMessages || order.otpSlackMessages.length === 0) return null;
  const base = order.otpSlackBlocks || [];
  const cleanedBlocks = base.filter((b) => {
    if (b.type !== "context") return true;
    const text = b.elements?.[0]?.text || "";
    return !text.startsWith("⏳") && !text.startsWith("🧾") && !text.startsWith("✅  *Payment complete");
  });
  const newBlocks = [
    ...cleanedBlocks,
    { type: "context", elements: [{ type: "mrkdwn", text: statusText }] },
  ];
  for (const msg of order.otpSlackMessages) {
    await client.chat
      .update({
        channel: msg.channelId,
        ts: msg.messageTs,
        blocks: newBlocks,
        text: "Payment Override OTP Request",
      })
      .catch((err) => console.error(`[_updateOtpMessageStatus] channel=${msg.channelId}`, err.message));
  }
  return newBlocks;
}

// ── OTP receipt linking ───────────────────────────────────────────────────────

// Pulls the Zupa order number back out of a confirmation card's own rendered
// text (buildConfirmationBlocks always includes "Zupa: `<orderNumber>`").
function extractOrderNumberFromMessage(message) {
  const text = message?.blocks?.[0]?.text?.text || message?.text || "";
  const m = text.match(/Zupa:\s*`([^`]+)`/);
  return m ? m[1] : null;
}

// The thread_ts a button click reports doesn't always match the key the
// order was actually saved under — e.g. an order confirmed from an @mention
// that was itself posted as a reply inside an existing (often long-running)
// thread: Slack has no nested threads, so it silently re-roots such replies
// to that thread's true root, which can differ from the mention's own ts
// that got recorded as slackRootTs at confirm time (see handleMentionOrder).
// Falls back to looking the order up by its Zupa order number, parsed from
// the clicked message's own content, when the direct keyed lookup misses.
// Returns { channelId, ts, order, confirmedBy } (ts is the row's REAL key —
// callers must use it for any follow-up update, not the originally-guessed
// lookupTs) or null if neither lookup finds anything.
function resolveConfirmedOrder(channelId, threadTs, messageTs, message) {
  const lookupTs = threadTs || messageTs;
  const direct = getConfirmedOrderRow(channelId, lookupTs);
  if (direct) return { channelId, ts: lookupTs, ...direct };

  const orderNumber = extractOrderNumberFromMessage(message);
  return getConfirmedOrderRowByOrderNumber(orderNumber);
}

async function handleLinkReceiptBtn({ ack, body, client }) {
  await ack();

  if (!MANAGER_USER_IDS.has(body.user.id)) {
    await client.chat.postEphemeral({
      channel: body.container.channel_id,
      user: body.user.id,
      text: "⚠️ Only managers can link payment receipts.",
    });
    return;
  }

  const messageTs = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const resolved = resolveConfirmedOrder(body.container.channel_id, threadTs, messageTs, body.message);
  if (!resolved) {
    await client.chat.postEphemeral({
      channel: body.container.channel_id,
      user: body.user.id,
      text: "⚠️ Could not find the confirmed order — please try again.",
    });
    return;
  }
  const { channelId, ts: lookupTs, order, confirmedBy } = resolved;

  const meta = JSON.stringify({
    channelId,
    messageTs,
    lookupTs,
    confirmedBy,
  });
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildReceiptLookupModal(meta, order),
  });
}

async function handleReceiptLookupSubmit({ ack, body, view }) {
  const vals = view.state.values;
  const transactionRef = vals.ref_block?.ref_input?.value?.trim() || null;
  const payerName = vals.name_block?.name_input?.value?.trim() || null;
  const amountRaw = vals.amount_block?.amount_input?.value?.trim() || null;
  const amount = amountRaw && !Number.isNaN(Number(amountRaw)) ? Number(amountRaw) : null;
  const isManualMatch = (vals.manual_block?.manual_input?.selected_options || []).some(
    (o) => o.value === "manual",
  );

  if (isManualMatch) {
    if (!payerName || amount === null) {
      await ack({
        response_action: "errors",
        errors: { name_block: "Payer Name and Amount are both required for a manual match." },
      });
      return;
    }
    const meta = JSON.parse(view.private_metadata || "{}");
    const updatedMeta = JSON.stringify({ ...meta, manualMatch: { payerName, amount } });
    await ack({
      response_action: "update",
      view: buildManualMatchConfirmModal(updatedMeta, { payerName, amount }),
    });
    return;
  }

  if (!transactionRef && !payerName && amount === null) {
    await ack({
      response_action: "errors",
      errors: { ref_block: "Enter a transaction reference, or payer name/amount to search." },
    });
    return;
  }

  const query = transactionRef
    ? { transactionRef }
    : { ...(payerName ? { payerName } : {}), ...(amount !== null ? { amount } : {}) };

  let receipt;
  try {
    receipt = await lookupReceipt(query, { slackUserId: body.user.id });
  } catch (err) {
    console.error("[handleReceiptLookupSubmit]", err);
    await ack({
      response_action: "errors",
      errors: { ref_block: `Lookup failed: ${err.message}` },
    });
    return;
  }

  if (!receipt) {
    await ack({
      response_action: "errors",
      errors: { ref_block: "No matching receipt found. Try a different reference or name." },
    });
    return;
  }

  const meta = JSON.parse(view.private_metadata || "{}");
  const updatedMeta = JSON.stringify({ ...meta, foundReceipt: receipt });
  await ack({ response_action: "update", view: buildReceiptFoundModal(updatedMeta, receipt) });
}

// Standalone admin tool — "is this receipt already used, and for what order?"
// Unlike Link Receipt above, not scoped to any order; manager-gated same way.
async function handleReceiptDetailsCommand({ command, ack, respond, client }) {
  await ack();

  if (!MANAGER_USER_IDS.has(command.user_id)) {
    await respond({
      response_type: "ephemeral",
      text: "⚠️ Only managers can look up receipt details.",
    });
    return;
  }

  await client.views.open({
    trigger_id: command.trigger_id,
    view: buildReceiptDetailsLookupModal({ channelId: command.channel_id }),
  });
}

async function handleReceiptDetailsSubmit({ ack, body, view, client }) {
  const vals = view.state.values;
  const transactionRef = vals.ref_block?.ref_input?.value?.trim() || null;
  const payerName = vals.name_block?.name_input?.value?.trim() || null;
  const amountRaw = vals.amount_block?.amount_input?.value?.trim() || null;
  const amount = amountRaw && !Number.isNaN(Number(amountRaw)) ? Number(amountRaw) : null;

  const errorBlockId = transactionRef ? "ref_block" : payerName ? "name_block" : amount !== null ? "amount_block" : "ref_block";

  if (!transactionRef && !payerName && amount === null) {
    await ack({
      response_action: "errors",
      errors: { ref_block: "Enter at least one of: transaction reference, payer name, amount." },
    });
    return;
  }

  const query = {
    ...(transactionRef ? { transactionRef } : {}),
    ...(payerName ? { payerName } : {}),
    ...(amount !== null ? { amount } : {}),
  };

  let result;
  try {
    result = await lookupReceiptDetails(
      { ...query, page: 1, pageSize: RECEIPT_TABLE_PAGE_SIZE },
      { slackUserId: body.user.id },
    );
  } catch (err) {
    console.error("[handleReceiptDetailsSubmit] lookup error:", err);
    await ack({
      response_action: "errors",
      errors: { [errorBlockId]: `Lookup failed: ${err.message}` },
    });
    return;
  }

  if (!result) {
    await ack({
      response_action: "errors",
      errors: { [errorBlockId]: "No matching receipts found. Try different search criteria." },
    });
    return;
  }

  await ack();

  const meta = JSON.parse(view.private_metadata || "{}");
  try {
    await client.chat.postEphemeral({
      channel: meta.channelId || body.user.id,
      user: body.user.id,
      text: `Receipt search — ${result.receipts.length} of ${result.pagination.total} match(es)`,
      blocks: buildReceiptDetailsTableBlocks(result.receipts, result.pagination, query),
    });
  } catch (err) {
    console.error("[handleReceiptDetailsSubmit] postEphemeral error:", err.data || err.message);
    await client.chat.postEphemeral({
      channel: meta.channelId || body.user.id,
      user: body.user.id,
      text: `Found ${result.receipts.length} of ${result.pagination.total} match(es), but couldn't render the results table: ${err.message}`,
    }).catch(() => {});
  }
}

// Prev/Next on a receipt search results message — re-queries the requested
// page and replaces the message in place via response_url (works for
// ephemeral messages, unlike chat.update).
async function handleReceiptDetailsPage({ ack, body, respond }) {
  await ack();

  let query;
  try {
    query = JSON.parse(body.actions[0].value);
  } catch (err) {
    console.error("[handleReceiptDetailsPage] bad button value:", err);
    return;
  }

  const { page, ...searchFields } = query;

  let result;
  try {
    result = await lookupReceiptDetails(
      { ...searchFields, page, pageSize: RECEIPT_TABLE_PAGE_SIZE },
      { slackUserId: body.user.id },
    );
  } catch (err) {
    console.error("[handleReceiptDetailsPage] lookup error:", err);
    await respond({ replace_original: true, text: `Lookup failed: ${err.message}` });
    return;
  }

  if (!result) {
    await respond({ replace_original: true, text: "No matching receipts found for this page." });
    return;
  }

  await respond({
    replace_original: true,
    text: `Receipt search — ${result.receipts.length} of ${result.pagination.total} match(es)`,
    blocks: buildReceiptDetailsTableBlocks(result.receipts, result.pagination, searchFields),
  });
}

async function handleConfirmReceiptLink({ ack, body, client }) {
  await ack();
  const viewId = body.view?.id;
  const meta = JSON.parse(body.view?.private_metadata || "{}");
  const { channelId, messageTs, lookupTs, confirmedBy, foundReceipt } = meta;

  if (!foundReceipt || !channelId) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Error" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "⚠️ Session data missing — please try again from the confirmation card." } }],
      },
    });
    return;
  }

  const row = getConfirmedOrderRow(channelId, lookupTs);
  if (!row) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Error" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "⚠️ Order not found in database — please try again." } }],
      },
    });
    return;
  }

  const order = row.order;

  try {
    await confirmReceiptMatch(foundReceipt.transactionRef, order.orderNumber || null, {
      branch: order.fulfillment?.branch,
      slackUserId: confirmedBy,
    });
  } catch (err) {
    // err.message already carries the backend's actual reason for a 409 —
    // "already matched" and "would exceed this payment's amount" (a split
    // match over budget) are both real, distinct cases now, so show it as-is
    // rather than collapsing both under one generic "already linked" text.
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Link Receipt" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: `⚠️ Could not link receipt: ${err.message}` } }],
      },
    });
    return;
  }

  // Append to linked receipts on the order and persist
  order.linkedReceipts = [
    ...(order.linkedReceipts || []),
    {
      transactionRef: foundReceipt.transactionRef,
      amount: foundReceipt.amount,
      payerName: foundReceipt.payerName,
      paidAt: foundReceipt.paidAt,
      linkedBy: body.user.id,
    },
  ];
  updateConfirmedOrder(channelId, lookupTs, order);

  // Rebuild the confirmation card in-place
  const resolvedBy = confirmedBy || row.confirmedBy;
  await client.chat.update({
    channel: channelId,
    ts: messageTs,
    text: `✅ Order confirmed${order.orderNumber ? " · Zupa: " + order.orderNumber : ""}${order.clientReference ? " · Ref: " + order.clientReference : ""}`,
    blocks: buildConfirmationBlocks(order, order.orderNumber, resolvedBy),
  });

  // Update all managers' OTP Slack messages to reflect receipt link status.
  if (order.otpSlackMessages?.length > 0) {
    const count = order.linkedReceipts.length;
    const linker = `<@${body.user.id}>`;
    const statusText =
      count === 1
        ? `🧾  *Receipt linked by ${linker}*`
        : `🧾  *${count} receipts linked — last by ${linker}*`;
    const newBlocks = await _updateOtpMessageStatus(client, order, statusText);
    if (newBlocks) order.otpSlackBlocks = newBlocks;
  }

  // Update the modal to a success state (closes interaction)
  await client.views.update({
    view_id: viewId,
    view: {
      type: "modal",
      title: { type: "plain_text", text: "Receipt Linked" },
      close: { type: "plain_text", text: "Close" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `✅ Receipt \`${foundReceipt.transactionRef}\` linked successfully to order *${order.orderNumber || order.clientReference}*.`,
          },
        },
      ],
    },
  });
}

// ── Manual match (no receipt — half/partial payment) ──────────────────────────

async function handleConfirmManualMatch({ ack, body, client }) {
  await ack();
  const viewId = body.view?.id;
  const meta = JSON.parse(body.view?.private_metadata || "{}");
  const { channelId, messageTs, lookupTs, confirmedBy, manualMatch } = meta;

  if (!manualMatch || !channelId) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Error" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "⚠️ Session data missing — please try again from the confirmation card." } }],
      },
    });
    return;
  }

  const row = getConfirmedOrderRow(channelId, lookupTs);
  if (!row) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Error" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "⚠️ Order not found in database — please try again." } }],
      },
    });
    return;
  }

  const order = row.order;

  try {
    await confirmManualMatch(
      order.orderNumber || null,
      { ...manualMatch, isHalfPayment: true, confirmedBy: body.user.id },
      { branch: order.fulfillment?.branch, slackUserId: confirmedBy },
    );
  } catch (err) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Link Receipt" },
        close: { type: "plain_text", text: "Close" },
        blocks: [{ type: "section", text: { type: "mrkdwn", text: `⚠️ Could not record manual match: ${err.message}` } }],
      },
    });
    return;
  }

  // Append to linked receipts on the order and persist — flagged so the
  // confirmation card can show it was a manual/half-payment entry, not a
  // real receipt lookup.
  order.linkedReceipts = [
    ...(order.linkedReceipts || []),
    {
      transactionRef: null,
      amount: manualMatch.amount,
      payerName: manualMatch.payerName,
      isHalfPayment: true,
      manual: true,
      linkedBy: body.user.id,
    },
  ];
  updateConfirmedOrder(channelId, lookupTs, order);

  const resolvedBy = confirmedBy || row.confirmedBy;
  await client.chat.update({
    channel: channelId,
    ts: messageTs,
    text: `✅ Order confirmed${order.orderNumber ? " · Zupa: " + order.orderNumber : ""}${order.clientReference ? " · Ref: " + order.clientReference : ""}`,
    blocks: buildConfirmationBlocks(order, order.orderNumber, resolvedBy),
  });

  if (order.otpSlackMessages?.length > 0) {
    const count = order.linkedReceipts.length;
    const linker = `<@${body.user.id}>`;
    const statusText =
      count === 1
        ? `🧾  *Manual payment match recorded by ${linker}*`
        : `🧾  *${count} receipts linked — last by ${linker} (manual)*`;
    const newBlocks = await _updateOtpMessageStatus(client, order, statusText);
    if (newBlocks) order.otpSlackBlocks = newBlocks;
  }

  await client.views.update({
    view_id: viewId,
    view: {
      type: "modal",
      title: { type: "plain_text", text: "Manual Match Recorded" },
      close: { type: "plain_text", text: "Close" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `✅ Manual payment match recorded for order *${order.orderNumber || order.clientReference}* — payer "${manualMatch.payerName}", ₦${manualMatch.amount}.`,
          },
        },
      ],
    },
  });
}

async function handleMarkPaymentComplete({ ack, body, client }) {
  await ack();

  if (!MANAGER_USER_IDS.has(body.user.id)) {
    await client.chat.postEphemeral({
      channel: body.container.channel_id,
      user: body.user.id,
      text: "⚠️ Only managers can mark payment as complete.",
    });
    return;
  }

  const messageTs = body.container.message_ts;
  const threadTs = body.container.thread_ts || null;
  const resolved = resolveConfirmedOrder(body.container.channel_id, threadTs, messageTs, body.message);
  if (!resolved) {
    await client.chat.postEphemeral({
      channel: body.container.channel_id,
      user: body.user.id,
      text: "⚠️ Order not found — please try again.",
    });
    return;
  }
  const { channelId, ts: lookupTs, order, confirmedBy: resolvedBy } = resolved;
  order.paymentComplete = true;
  order.paymentCompletedBy = body.user.id;

  // Update all managers' OTP Slack messages before persisting so otpSlackBlocks stays in sync.
  if (order.otpSlackMessages?.length > 0) {
    const newBlocks = await _updateOtpMessageStatus(
      client,
      order,
      `✅  *Payment complete — <@${body.user.id}>*`,
    );
    if (newBlocks) order.otpSlackBlocks = newBlocks;
  }

  updateConfirmedOrder(channelId, lookupTs, order);

  await client.chat.update({
    channel: channelId,
    ts: messageTs,
    text: `✅ Order confirmed${order.orderNumber ? " · Zupa: " + order.orderNumber : ""}${order.clientReference ? " · Ref: " + order.clientReference : ""}`,
    blocks: buildConfirmationBlocks(order, order.orderNumber, resolvedBy),
  });
}

// ── Startup: restore pending orders from SQLite ───────────────────────────────

async function restorePendingOrders(client) {
  const rows = getAllPendingOrders();
  if (rows.length === 0) return { restored: 0, failed: 0 };

  let restored = 0;
  let failed = 0;

  for (const { channelId, ts, order } of rows) {
    try {
      const blocks = buildReviewOrderBlocks(order);
      await client.chat.update({
        channel: channelId,
        ts,
        text: "Review Order",
        blocks,
      });
      orderStateMap.set(stateKey(channelId, ts), order);
      restored++;
      console.log(`[restore] ✓ ${channelId}:${ts}`);
    } catch (err) {
      // Message deleted or bot removed — discard from DB so it doesn't reappear
      deletePendingOrder(channelId, ts);
      failed++;
      console.error(`[restore] ✗ ${channelId}:${ts} — ${err.message || err}`);
    }
  }

  console.log(`[restore] Done — ${restored} restored, ${failed} failed.`);
  return { restored, failed };
}

// ── EOD: expire unsubmitted pending orders ────────────────────────────────────

async function clearExpiredPendingOrders(client) {
  const rows = getAllPendingOrders();
  if (rows.length === 0) return 0;

  // Update each message in Slack so CSRs can see it was auto-expired
  await Promise.allSettled(
    rows.map(({ channelId, ts }) =>
      client.chat.update({
        channel: channelId,
        ts,
        text: '⏰ Order expired — not submitted by end of day.',
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: '⏰  *Order expired* — not submitted by end of day. Re-parse the original message if still needed.',
            },
          },
        ],
      }).catch(() => {}) // ignore deleted/inaccessible messages
    )
  );

  orderStateMap.clear();
  clearAllPendingOrders();

  console.log(`[eod] Cleared ${rows.length} expired pending order(s).`);
  return rows.length;
}

module.exports = {
  handleParseOrderCommand,
  handleParseOrderSubmit,
  handleMentionOrder,
  handleMessageChanged,
  handleProductPick,
  handleEditItem,
  handleDoneEditItem,
  handleSearchProduct,
  handleProductSearchOptions,
  handleZoneSearchOptions,
  handleProductSearchSubmit,
  handleChangeZone,
  handleZonePickerSubmit,
  handleChangeDateBtn,
  handleDatePickerSubmit,
  handleConfirmOrder,
  handleParseAnyway,
  handleCancelParse,
  handleRejectOrder,
  handleThreadMessage,
  handleModConfirm,
  handleModReject,
  handleModAddPick,
  handleModAddSearch,
  handleModAddSearchBtn,
  handleModAddSearchModalSubmit,
  handleModRemovePick,
  handleModRemoveUnresolvedPick,
  handleModZoneSelect,
  handleModCityPickerBtn,
  handleModCityPickerSubmit,
  handleModTryPaymentName,
  handleModAmountAdjust,
  handleModRequestOtp,
  handleModEnterOtp,
  handleVersionCommand,
  handleMenuCommand,
  handleMenuSearchOptions,
  handleMenuSelect,
  handleMenuSearch,
  handleCitiesCommand,
  handleCitiesSearchOptions,
  handleCitiesSelect,
  handleSummaryCommand,
  handleSummarySubmit,
  handleDailySummaryCommand,
  handleShowUnconfirmedOrders,
  handleUnconfirmedOrdersPost,
  handleWeeklySummaryCommand,
  handleMonthlySummaryCommand,
  handleAmountAdjust,
  handleAmountAdjustSubmit,
  handleSetInitialCommand,
  handleSetBranchCommand,
  handleLoyaltyBalanceCommand,
  handleCouponInfoCommand,
  handlePromoInfoCommand,
  handleAvailabilityCommand,
  handleAvailabilitySearch,
  handleAvailabilityCopyProduct,
  handleAvailabilityCopyAll,
  handleAvailabilityDismiss,
  handleRefreshProductsCommand,
  restorePendingOrders,
  handleRequestOtp,
  handleResendOtpModal,
  handleRefetchPayment,
  handleTryPaymentName,
  handlePaymentNameSubmit,
  handleMarkSharedPayment,
  handleLinkSiblingPayment,
  handleLinkSiblingPaymentSubmit,
  handleEnterOtp,
  handleOtpVerifySubmit,
  handleBackToReview,
  handleOtpAuthorize,
  handleLinkReceiptBtn,
  handleReceiptLookupSubmit,
  handleReceiptDetailsCommand,
  handleReceiptDetailsSubmit,
  handleReceiptDetailsPage,
  handleConfirmReceiptLink,
  handleConfirmManualMatch,
  handleMarkPaymentComplete,
  clearExpiredPendingOrders,
};
