"use strict";

const store = require("../data/store");

function fmt(n) {
  if (n == null) return "—";
  return "₦" + Number(n).toLocaleString("en-NG");
}

function trunc(s, max) {
  if (!s) return "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// Shared Items/Delivery/Coupon/Promo/TOTAL lines for the review and
// confirmation cards — order.resolvedPricing (set by resolvePricingForReview
// in handlers.js, via the backend's /slack-bot/order/resolve endpoint) is
// the same resolveOrderPricing() call /order/verify-payment and
// createBotOrder use server-side, so what the CSR sees here is exactly
// what gets billed and collected, not a separate client-side estimate.
function formatTotalsLines(order) {
  const p = order.resolvedPricing;
  const itemsSubtotal = p ? p.itemsSubtotal : order.itemsSubtotal;
  const deliveryAmount = p ? p.deliveryAmount : order.fulfillment?.fee || 0;
  const total = p ? p.total : order.orderTotal;
  const grandTotal = p ? p.grandTotal : order.orderTotal;

  const lines = [
    `Items:  *${fmt(itemsSubtotal)}*`,
    `Delivery:  *${fmt(deliveryAmount)}*`,
    ...(order.priceType === "staff" ? [`🏷️  *STAFF PRICE* — discount applied`] : []),
    ...(p && p.discountGcCode ? [`Coupon:  *${p.discountGcCode}*`] : (!p && order.couponCode ? [`Coupon:  *${order.couponCode}*`] : [])),
    ...(p && p.promotion ? [`Promo:  *${p.promotion.name}*`] : []),
    ...(order.pricingError ? [`⚠️ *Price check failed:* ${order.pricingError}`] : []),
    `─────────────────`,
  ];
  if (grandTotal < total) {
    lines.push(`TOTAL:  ~${fmt(total)}~  *${fmt(grandTotal)}*`);
  } else {
    lines.push(`TOTAL:  *${fmt(grandTotal)}*`);
  }
  return lines;
}

// Shown on the review/mod card when a payer name and/or amount diff has been
// "Saved" from one of the two payment-matching modals, awaiting the other
// correction before the combined search is run.
function stagedPaymentNote(staged) {
  if (!staged || (!staged.payerName && staged.amountDiff == null)) return null;
  const parts = [];
  if (staged.payerName) parts.push(`name: *${staged.payerName}*`);
  if (staged.amountDiff != null) {
    parts.push(`amount diff: *${staged.amountDiff > 0 ? "+" : ""}${staged.amountDiff}*`);
  }
  return `📌 *Staged for next search —* ${parts.join("  ·  ")}`;
}

// ── Line item blocks ──────────────────────────────────────────────────────────

function matchedItemBlock(item) {
  const label = `✅  *${item.productName} · ${item.sizeName}*  ×${item.qty}  —  ${fmt(item.lineTotal)}`;
  return {
    type: "section",
    text: { type: "mrkdwn", text: label },
    accessory: {
      type: "button",
      text: { type: "plain_text", text: "Edit" },
      action_id: `edit_item_${item.index}`,
      value: String(item.index),
    },
  };
}

function ambiguousItemBlock(item) {
  const blocks = [];

  const headerText =
    item.issue === "unmatched"
      ? `❌  *"${trunc(item.raw, 60)}"* — no match found`
      : item.issue === "price_mismatch"
        ? `⚠️  *"${trunc(item.raw, 60)}"* — price mismatch (stated ${fmt(item.statedPrice)}, catalogue ${fmt(item.candidates[0]?.price)})`
        : `⚠️  *"${trunc(item.raw, 60)}"* — select the correct product:`;

  blocks.push({ type: "section", text: { type: "mrkdwn", text: headerText } });

  // Candidate picker (up to 5, plus a placeholder "none of these")
  const candidateOptions = item.candidates.slice(0, 5).map((c) => ({
    text: {
      type: "plain_text",
      text: trunc(
        `${c.productName} · ${c.sizeName} — ${fmt(c.price)}${c.priceMatch ? " ✓" : ""}`,
        75,
      ),
    },
    value: c.sizeId,
  }));

  if (candidateOptions.length > 0) {
    blocks.push({
      type: "actions",
      block_id: `item_actions_${item.index}`,
      elements: [
        {
          type: "static_select",
          action_id: `product_pick_${item.index}`,
          placeholder: { type: "plain_text", text: "Pick product…" },
          options: candidateOptions,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Search all" },
          action_id: `search_product_${item.index}`,
          value: String(item.index),
        },
      ],
    });
  } else {
    blocks.push({
      type: "actions",
      block_id: `item_actions_${item.index}`,
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "🔍 Search all products" },
          action_id: `search_product_${item.index}`,
          value: String(item.index),
        },
      ],
    });
  }

  return blocks;
}

function editableItemBlock(item) {
  // Same as ambiguous but pre-selected on the current match (for "Edit" flow)
  const currentOption = item.sizeId
    ? {
        text: {
          type: "plain_text",
          text: trunc(
            `${item.productName} · ${item.sizeName} — ${fmt(item.unitPrice)}`,
            75,
          ),
        },
        value: item.sizeId,
      }
    : null;

  const options = [];
  if (currentOption) options.push(currentOption);
  item.candidates
    .slice(0, 4)
    .filter((c) => c.sizeId !== item.sizeId)
    .forEach((c) => {
      options.push({
        text: {
          type: "plain_text",
          text: trunc(`${c.productName} · ${c.sizeName} — ${fmt(c.price)}`, 75),
        },
        value: c.sizeId,
      });
    });

  if (options.length === 0) {
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `✏️  *"${item.raw}"* — search to replace:`,
        },
      },
      {
        type: "actions",
        block_id: `item_actions_${item.index}`,
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "🔍 Search all products" },
            action_id: `search_product_${item.index}`,
            value: String(item.index),
          },
        ],
      },
    ];
  }

  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `✏️  *"${item.raw}"* — change product:` },
    },
    {
      type: "actions",
      block_id: `item_actions_${item.index}`,
      elements: [
        {
          type: "static_select",
          action_id: `product_pick_${item.index}`,
          initial_option: currentOption,
          placeholder: { type: "plain_text", text: "Select product…" },
          options: options.slice(0, 5),
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Search all" },
          action_id: `search_product_${item.index}`,
          value: String(item.index),
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Done" },
          action_id: `done_edit_item_${item.index}`,
          value: String(item.index),
        },
      ],
    },
  ];
}

// ── Main block builder ────────────────────────────────────────────────────────

function buildReviewOrderBlocks(order, editingItemIndex = null) {
  const blocks = [];
  const unresolvedItems = order.items.filter((i) => i.issue !== null);
  const zoneUnresolved =
    !order.fulfillment.resolved || !order.fulfillment.zoneId;

  // Header
  const needsReviewCount = unresolvedItems.length + (zoneUnresolved ? 1 : 0);
  const hasMismatch =
    needsReviewCount === 0 && order.reconciliation.status === "mismatch";
  const statusText =
    needsReviewCount > 0
      ? `⚠️  *Needs review* — ${needsReviewCount} unresolved`
      : hasMismatch
        ? `⚠️  *Price mismatch* — all items resolved but total is off by ${fmt(Math.abs(order.reconciliation.gap))}`
        : order.status === "auto_accepted"
          ? "✅  *Auto-accepted* — verify and confirm"
          : "✅  *All items resolved* — ready to confirm";

  const refLine = order.clientReference
    ? `Ref: \`${order.clientReference}\``
    : "";
  const parsedByLine = order.parsedBy ? `\n_Posted by: ${order.parsedBy}_` : "";
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*REVIEW ORDER*${refLine ? "  ·  " + refLine : ""}\n${statusText}${parsedByLine}`,
    },
  });
  blocks.push({ type: "divider" });

  // Customer
  const { customer, fulfillment } = order;
  const customerParts = [
    customer.name,
    customer.instagram,
    customer.phone,
  ].filter(Boolean);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*CUSTOMER*\n${customerParts.join("  ·  ") || "—"}`,
    },
  });

  if (order.recipient && (order.recipient.name || order.recipient.phone)) {
    const recipientParts = [order.recipient.name, order.recipient.phone].filter(
      Boolean,
    );
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `📦  *Recipient:*  ${recipientParts.join("  ·  ")}`,
        },
      ],
    });
  }

  // Fulfillment
  const fulfillmentDesc =
    fulfillment.type === "pickup"
      ? `◉ *Pickup* — ${fulfillment.branch || "Lekki"}  (₦0)`
      : fulfillment.zoneName
        ? `◉ *Delivery* — ${fulfillment.zoneName}  ${fmt(fulfillment.fee)}${fulfillment.branch ? "  (" + fulfillment.branch + ")" : ""}`
        : `⚠️  *Delivery zone not resolved* — "${fulfillment.address || "?"}"`;

  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: fulfillmentDesc },
    accessory: {
      type: "button",
      text: { type: "plain_text", text: "Change zone" },
      action_id: "change_zone",
      value: "change",
    },
  });

  {
    const humanDate = order.scheduledDate
      ? new Date(order.scheduledDate + "T12:00:00").toLocaleDateString(
          "en-NG",
          {
            timeZone: "Africa/Lagos",
            weekday: "long",
            day: "numeric",
            month: "long",
            year: "numeric",
          },
        )
      : null;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: humanDate
          ? `📅  *Delivery date:*  ${humanDate}`
          : `📅  _No delivery date set_`,
      },
      accessory: {
        type: "button",
        text: {
          type: "plain_text",
          text: order.scheduledDate ? "Change date" : "Set date",
        },
        action_id: "change_date",
        value: "change_date",
      },
    });
  }

  blocks.push({ type: "divider" });

  // Items
  blocks.push({ type: "section", text: { type: "mrkdwn", text: "*ITEMS*" } });

  for (const item of order.items) {
    if (editingItemIndex === item.index) {
      editableItemBlock(item).forEach((b) => blocks.push(b));
    } else if (item.issue !== null) {
      ambiguousItemBlock(item).forEach((b) => blocks.push(b));
    } else {
      blocks.push(matchedItemBlock(item));
    }
  }

  blocks.push({ type: "divider" });

  // Totals
  const reconcText =
    order.reconciliation.status === "matched"
      ? "✅  Matches customer's stated total"
      : order.reconciliation.status === "unknown"
        ? "—  No stated total to verify"
        : `⚠️  Off by ${fmt(Math.abs(order.reconciliation.gap))}${order.reconciliation.hypothesis ? " — " + order.reconciliation.hypothesis : ""}`;

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        ...formatTotalsLines(order),
        reconcText,
      ].join("\n"),
    },
  });

  // Notes
  if (order.notes && order.notes.length > 0) {
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `📌 *Note:* ${order.notes.join(" · ")}` },
      ],
    });
  }

  // Payment verification status (populated asynchronously after parse)
  {
    const ps = order.paymentStatus;
    const receiptNameNote = order.receiptName
      ? `  _(receipt name: *${order.receiptName}*)_`
      : "";
    let paymentText;
    if (order.isIou) {
      paymentText = `🧾  *IOU* — settled via payroll, no payment needed now`;
    } else if (order.paymentExempt) {
      paymentText = `🏷️  *No payment required* — exempt channel`;
    } else if (order.otpOverride) {
      const auth = order.otpAuthorizedBy ? `<@${order.otpAuthorizedBy}>` : "operator";
      paymentText = `🔐  *Payment override (OTP)* — authorised by ${auth}`;
    } else if (ps === "verifying") {
      paymentText = `🔍  _Verifying payment…_${receiptNameNote}`;
    } else if (ps === "verified") {
      const p = order.paymentData || {};
      if (p.combined) {
        const count = (p.payments || []).length;
        const payer = p.payments?.[0]?.payerName ? `Payer: *${p.payments[0].payerName}*  ·  ` : "";
        const refs = (p.payments || []).map((pay) => `\`${pay.transactionRef}\``).join(", ");
        paymentText = `✅  *Payment verified* (${count} combined, ${p.timeDiffMinutes}min apart) — ${payer}Total: *${fmt(p.totalAmount)}*  ·  Refs: ${refs}`;
      } else {
        const paid = p.amount ? fmt(p.amount) + "  ·  " : "";
        const payer = p.payerName ? `Payer: *${p.payerName}*  ·  ` : "";
        paymentText = `✅  *Payment verified* — ${paid}${payer}Ref: \`${p.transactionRef || "—"}\``;
      }
    } else if (ps === "not_found") {
      paymentText =
        `⚠️  *No matching payment found* — use Refetch Payment or Request OTP below${receiptNameNote}`;
    } else if (ps === "error") {
      paymentText = `⚠️  *Payment check failed* — ${order.paymentError || "unknown error"}`;
    }
    if (paymentText) {
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: paymentText }],
      });
    }
    const stagedNote = stagedPaymentNote(order.stagedPayment);
    if (stagedNote) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: stagedNote }] });
    }
  }

  blocks.push({ type: "divider" });

  // Action buttons
  const canConfirm = unresolvedItems.length === 0 && !zoneUnresolved;

  const rejectButton = {
    type: "button",
    text: { type: "plain_text", text: "Reject" },
    style: "danger",
    action_id: "reject_order",
    value: "reject",
    confirm: {
      title: { type: "plain_text", text: "Reject this order?" },
      text: {
        type: "mrkdwn",
        text: "The order will be discarded and not pushed to Zupa.",
      },
      confirm: { type: "plain_text", text: "Yes, reject" },
      deny: { type: "plain_text", text: "Cancel" },
    },
  };

  // When payment isn't resolved and the order is otherwise ready: replace Confirm
  // with inline options to avoid an extra navigation step. "error" (the background
  // check itself failed/threw) is included alongside "not_found" — without it, a
  // failed check left the default Confirm & Push button showing as if nothing were
  // wrong, and none of Refetch/Adjust/Try Name/Request OTP were offered, so a check
  // that kept failing (e.g. the payment API down) left the only way forward as
  // Reject, even though Confirm would silently re-run the same failing check.
  // Skip this gate when OTP override is already authorised, or the channel is payment-exempt.
  const paymentUnresolved =
    order.paymentStatus === "not_found" || order.paymentStatus === "error";
  if (paymentUnresolved && canConfirm && !order.otpOverride && !order.paymentExempt) {
    blocks.push({
      type: "actions",
      elements: [
        rejectButton,
        {
          type: "button",
          text: { type: "plain_text", text: "🔄  Refetch Payment" },
          action_id: "refetch_payment",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "💱  Adjust Amount" },
          action_id: "amount_adjust",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "👤  Try Different Name" },
          action_id: "try_payment_name",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "📲  Request OTP" },
          action_id: "request_otp",
          style: "primary",
        },
      ],
    });

    // A separate, unrelated order's payment may actually be the same
    // transfer as this one (two orders, one transfer) — these two actions
    // only ever apply while payment search has already failed above, since
    // once a payment is actually matched there's nothing left to resolve.
    const sharedNote = order.sharedPaymentCandidate
      ? `📎 *Marked as possibly shared* — ref \`${order.clientReference || "—"}\``
      : null;
    if (sharedNote) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: sharedNote }] });
    }
    blocks.push({
      type: "actions",
      elements: [
        ...(order.sharedPaymentCandidate
          ? []
          : [{
              type: "button",
              text: { type: "plain_text", text: "📎  Mark as Possibly Shared Payment" },
              action_id: "mark_shared_payment",
            }]),
        {
          type: "button",
          text: { type: "plain_text", text: "🔗  Link Payment From Another Order" },
          action_id: "link_sibling_payment",
        },
      ],
    });
    return blocks;
  }

  const confirmButton = {
    type: "button",
    text: {
      type: "plain_text",
      text: canConfirm ? "Confirm & Push to Zupa" : "🔒 Resolve issues first",
    },
    style: canConfirm ? "primary" : undefined,
    action_id: "confirm_order",
    value: "confirm",
  };

  if (hasMismatch) {
    const gapText = fmt(Math.abs(order.reconciliation.gap));
    confirmButton.confirm = {
      title: { type: "plain_text", text: "Price mismatch — confirm anyway?" },
      text: {
        type: "mrkdwn",
        text: `Total is off by *${gapText}*${order.reconciliation.hypothesis ? " — " + order.reconciliation.hypothesis : ""}. Submit to Zupa anyway?`,
      },
      confirm: { type: "plain_text", text: "Yes, submit anyway" },
      deny: { type: "plain_text", text: "Cancel" },
    };
  }

  blocks.push({
    type: "actions",
    elements: [rejectButton, confirmButton],
  });

  return blocks;
}

// ── Confirmed order receipt ───────────────────────────────────────────────────

function buildConfirmationBlocks(order, orderNumber, confirmedBy) {
  const blocks = [];

  // ── Header ────────────────────────────────────────────────────────────────
  const refPart = order.clientReference
    ? `  ·  Ref: \`${order.clientReference}\``
    : "";
  const numPart = orderNumber ? `  ·  Zupa: \`${orderNumber}\`` : "";
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `✅  *ORDER CONFIRMED*${refPart}${numPart}\nConfirmed by <@${confirmedBy}>${order.parsedBy ? "  ·  Posted by: " + order.parsedBy : ""}`,
    },
  });
  blocks.push({ type: "divider" });

  // ── Customer ──────────────────────────────────────────────────────────────
  const customerParts = [
    order.customer?.name,
    order.customer?.instagram
      ? `@${order.customer.instagram.replace(/^@/, "")}`
      : null,
    order.customer?.phone,
  ].filter(Boolean);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*CUSTOMER*\n${customerParts.join("  ·  ") || "—"}`,
    },
  });

  if (order.recipient && (order.recipient.name || order.recipient.phone)) {
    const rParts = [order.recipient.name, order.recipient.phone].filter(
      Boolean,
    );
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `📦  *Recipient:*  ${rParts.join("  ·  ")}` },
      ],
    });
  }

  // ── Fulfillment ───────────────────────────────────────────────────────────
  const isPickup = order.fulfillment?.type === "pickup";
  const fulfillmentText = isPickup
    ? `◉  *Pickup* — ${order.fulfillment?.branch || "Lekki"}  _(₦0)_`
    : `🚚  *Delivery* — ${order.fulfillment?.zoneName || order.fulfillment?.address || "—"}${order.fulfillment?.branch ? "  (" + order.fulfillment.branch + ")" : ""}  —  ${fmt(order.fulfillment?.fee || 0)}`;
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: fulfillmentText },
  });

  if (order.scheduledDate) {
    const humanDate = new Date(
      order.scheduledDate + "T12:00:00",
    ).toLocaleDateString("en-NG", {
      timeZone: "Africa/Lagos",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `📅  *Delivery date:*  ${humanDate}` },
      ],
    });
  }

  blocks.push({ type: "divider" });

  // ── Items ─────────────────────────────────────────────────────────────────
  blocks.push({ type: "section", text: { type: "mrkdwn", text: "*ITEMS*" } });

  for (const item of order.items || []) {
    const unitNote = item.qty > 1 ? `  _(${fmt(item.unitPrice)} each)_` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `×${item.qty}  *${item.productName}*  ·  _${item.sizeName}_  —  ${fmt(item.lineTotal)}${unitNote}`,
      },
    });
  }

  blocks.push({ type: "divider" });

  // ── Totals ────────────────────────────────────────────────────────────────
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: formatTotalsLines(order).join("\n"),
    },
  });

  if (order.notes && order.notes.length > 0) {
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `📌  _${order.notes.join("  ·  ")}_` },
      ],
    });
  }

  // ── Payment verification line ─────────────────────────────────────────────
  let paymentLine = null;
  if (order.isIou && order.iou) {
    paymentLine = `🧾  *IOU* — ${order.iou.employeeName}  ·  Ref: \`${order.iou.id}\`  ·  settles via payroll`;
  } else if (order.paymentExempt) {
    paymentLine = `🏷️  *No payment required* — exempt channel`;
  } else if (order.otpOverride) {
    const auth = order.otpAuthorizedBy ? `<@${order.otpAuthorizedBy}>` : "operator";
    paymentLine = `🔐  *Payment override (OTP)* — authorised by ${auth}`;
  } else if (order.paymentStatus === "verified" && order.paymentData) {
    const p = order.paymentData;
    if (p.combined) {
      const count = (p.payments || []).length;
      const payer = p.payments?.[0]?.payerName ? `Payer: *${p.payments[0].payerName}*  ·  ` : "";
      const refs = (p.payments || []).map((pay) => `\`${pay.transactionRef}\``).join(", ");
      paymentLine = `✅  *Payment verified* (${count} combined, ${p.timeDiffMinutes}min apart) — ${payer}${fmt(p.totalAmount)}  ·  Refs: ${refs}`;
    } else {
      const parts = [];
      if (p.payerName) parts.push(`Payer: *${p.payerName}*`);
      if (p.transactionRef) parts.push(`Ref: \`${p.transactionRef}\``);
      if (p.amount) parts.push(fmt(p.amount));
      paymentLine = `✅  *Payment verified* — ${parts.join("  ·  ")}`;
    }
  }

  if (paymentLine) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: paymentLine }],
    });
  }

  // ── Linked receipts + Link / Complete buttons (OTP orders only) ──────────
  if (order.otpOverride) {
    for (const r of order.linkedReceipts || []) {
      const parts = [];
      if (r.payerName) parts.push(`Payer: *${r.payerName}*`);
      if (r.transactionRef) parts.push(`Ref: \`${r.transactionRef}\``);
      if (r.amount) parts.push(fmt(r.amount));
      if (r.linkedBy) parts.push(`Linked by <@${r.linkedBy}>`);
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `🧾  *Receipt linked* — ${parts.join("  ·  ")}` }],
      });
    }

    if (order.paymentComplete) {
      const completedBy = order.paymentCompletedBy
        ? `  ·  <@${order.paymentCompletedBy}>`
        : "";
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `✅  *Payment complete*${completedBy}` }],
      });
    } else {
      const btnLabel =
        order.linkedReceipts && order.linkedReceipts.length > 0
          ? "🧾 Link Another Receipt"
          : "🧾 Link Payment Receipt";
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: btnLabel },
            action_id: "link_receipt_btn",
          },
          {
            type: "button",
            text: { type: "plain_text", text: "✅ Mark as Complete" },
            style: "primary",
            action_id: "mark_payment_complete",
            confirm: {
              title: { type: "plain_text", text: "Mark payment as complete?" },
              text: {
                type: "mrkdwn",
                text: "This will close the receipt linking flow. Use this when all receipts are linked or payment was made outside the system (e.g. cash).",
              },
              confirm: { type: "plain_text", text: "Yes, mark complete" },
              deny: { type: "plain_text", text: "Cancel" },
            },
          },
        ],
      });
    }
  }

  return blocks;
}

// ── External order notification (storefront / WhatsApp) ──────────────────────
// `order` is the raw shape returned by zupa-api's GET /kitchen-api/orders
// (see src/slack/external-orders.js) — not a Slack-bot DraftOrder.

function platformLabel(platform) {
  if (!platform) return "🛒 Storefront";
  if (platform === "WhatsApp-AI") return "💬 WhatsApp";
  return `📥 ${platform}`;
}

function buildExternalOrderBlocks(order) {
  const blocks = [];
  const amounts = order.amounts || {};

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `📥  *NEW ORDER*  ·  ${platformLabel(order.platform)}  ·  Zupa: \`${order.orderNumber}\``,
    },
  });
  blocks.push({ type: "divider" });

  const customerParts = [order.customer?.name, order.customer?.phoneNumber].filter(
    Boolean,
  );
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*CUSTOMER*\n${customerParts.join("  ·  ") || "—"}`,
    },
  });

  if (order.recipient && (order.recipient.name || order.recipient.phoneNumber)) {
    const rParts = [order.recipient.name, order.recipient.phoneNumber].filter(
      Boolean,
    );
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `📦  *Recipient:*  ${rParts.join("  ·  ")}` },
      ],
    });
  }

  const isPickup = !order.deliveryLocation?.address;
  const fulfillmentText = isPickup
    ? `◉  *Pickup*${order.deliveryType?.name ? "  —  " + order.deliveryType.name : ""}  _(₦0)_`
    : `🚚  *Delivery* — ${order.deliveryLocation.address}${order.deliveryType?.name ? "  (" + order.deliveryType.name + ")" : ""}  —  ${fmt(amounts.deliveryAmount || order.deliveryType?.price || 0)}`;
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: fulfillmentText },
  });

  const lagosDateStr = (d) =>
    new Date(d).toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" }); // YYYY-MM-DD
  const isForToday =
    !order.deliveryDate || lagosDateStr(order.deliveryDate) === lagosDateStr(new Date());
  const deliveryDateText = isForToday
    ? "📅  *For today*"
    : `⏳  *Scheduled* — ${new Date(order.deliveryDate).toLocaleDateString("en-NG", {
        timeZone: "Africa/Lagos",
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      })}`;
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: deliveryDateText }],
  });

  blocks.push({ type: "divider" });
  blocks.push({ type: "section", text: { type: "mrkdwn", text: "*ITEMS*" } });

  for (const item of order.orderItems || []) {
    const qty = item.quantity || 1;
    const unitPrice = item.product?.unitPrice || 0;
    const unitNote = qty > 1 ? `  _(${fmt(unitPrice)} each)_` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `×${qty}  *${item.product?.name || "Unknown item"}*  —  ${fmt(unitPrice * qty)}${unitNote}`,
      },
    });
  }

  blocks.push({ type: "divider" });

  const totalsLines = [
    `Items:  *${fmt(amounts.itemsTotal || 0)}*`,
    `Delivery:  *${fmt(amounts.deliveryAmount || 0)}*`,
  ];
  let discountAmount = 0;
  if (amounts.discountType === "percent") {
    discountAmount = ((amounts.discountValue || 0) / 100) * (amounts.itemsTotal || 0);
  } else if (amounts.discountType === "amount") {
    discountAmount = amounts.discountValue || 0;
  }
  if (discountAmount) {
    const pctNote = amounts.discountType === "percent" ? `  _(${amounts.discountValue}% off)_` : "";
    totalsLines.push(`Discount:  *-${fmt(discountAmount)}*${pctNote}`);
  }
  totalsLines.push(`─────────────────`);
  totalsLines.push(`TOTAL:  *${fmt(amounts.grandTotal ?? amounts.total ?? 0)}*`);
  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: totalsLines.join("\n") },
  });

  if (order.specialNote) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `📌  _${order.specialNote}_` }],
    });
  }

  const createdAt = order.createdAt
    ? new Date(order.createdAt).toLocaleString("en-NG", {
        timeZone: "Africa/Lagos",
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  if (createdAt) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `🕐  ${createdAt}` }],
    });
  }

  return blocks;
}

// ── Pre-parse duplicate warning ───────────────────────────────────────────────

function buildDuplicateWarningBlocks(duplicate) {
  const when = new Date(duplicate.confirmed_at).toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
  });
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⚠️ *Duplicate order detected*\nThis exact message was already submitted as order \`${duplicate.order_number || "—"}\` for *${duplicate.customer_name || "—"}* on ${when}.\n\nWould you like to parse it anyway?`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Cancel" },
          action_id: "cancel_parse",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Parse anyway" },
          style: "danger",
          action_id: "parse_anyway",
        },
      ],
    },
  ];
}

// ── Zone change modal ─────────────────────────────────────────────────────────

function buildZonePickerModal(currentAddress, privateMetadata) {
  const cities = store.getCities();
  const rideHailOptions = (cities.rideHailTiers || []).map((t) => ({
    text: {
      type: "plain_text",
      text: trunc(`${t.name} — ${fmt(t.price)}`, 75),
    },
    value: t.id,
  }));

  const pickupOptions = (cities.pickupRows || []).map((r) => ({
    text: { type: "plain_text", text: trunc(r.name, 75) },
    value: r.id,
  }));

  return {
    type: "modal",
    callback_id: "zone_picker_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Change Zone" },
    submit: { type: "plain_text", text: "Apply" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "address_input",
        label: { type: "plain_text", text: "Delivery address" },
        optional: true,
        element: {
          type: "plain_text_input",
          action_id: "address_text",
          placeholder: {
            type: "plain_text",
            text: "Street address / landmark for the new zone",
          },
          ...(currentAddress ? { initial_value: currentAddress } : {}),
        },
        hint: {
          type: "plain_text",
          text: "Changing the zone usually means the address changes too — update it here.",
        },
      },
      { type: "divider" },
      {
        type: "input",
        block_id: "named_zone_select",
        label: { type: "plain_text", text: "Search delivery zone" },
        optional: true,
        element: {
          type: "external_select",
          action_id: "zone_search_select",
          placeholder: {
            type: "plain_text",
            text: 'Type to search all cities… e.g. "Lekki", "VI", "Ikoyi"',
          },
          min_query_length: 0,
        },
      },
      ...(rideHailOptions.length > 0
        ? [
            { type: "divider" },
            {
              type: "input",
              block_id: "ride_hail_select",
              label: {
                type: "plain_text",
                text: "Or select a ride-hail tier (Uber / Bolt)",
              },
              optional: true,
              element: {
                type: "static_select",
                action_id: "ride_hail_input",
                placeholder: { type: "plain_text", text: "Select tier…" },
                options: rideHailOptions,
              },
            },
          ]
        : []),
      ...(pickupOptions.length > 0
        ? [
            { type: "divider" },
            {
              type: "input",
              block_id: "pickup_select",
              label: {
                type: "plain_text",
                text: "Or select a pickup location",
              },
              optional: true,
              element: {
                type: "static_select",
                action_id: "pickup_input",
                placeholder: {
                  type: "plain_text",
                  text: "Select pickup location…",
                },
                options: pickupOptions,
              },
            },
          ]
        : []),
    ],
  };
}

// ── Mod: city picker modal (mirrors zone picker, mod-specific IDs) ────────────

function buildModCityPickerModal(privateMetadata, currentAddress) {
  const cities = store.getCities();
  const rideHailOptions = (cities.rideHailTiers || []).map((t) => ({
    text: { type: "plain_text", text: trunc(`${t.name} — ${fmt(t.price)}`, 75) },
    value: t.id,
  }));
  const pickupOptions = (cities.pickupRows || []).map((r) => ({
    text: { type: "plain_text", text: trunc(r.name, 75) },
    value: r.id,
  }));
  return {
    type: "modal",
    callback_id: "mod_city_picker_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Change Delivery City" },
    submit: { type: "plain_text", text: "Apply" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "mod_address_input",
        label: { type: "plain_text", text: "Delivery address" },
        optional: true,
        element: {
          type: "plain_text_input",
          action_id: "mod_address_text",
          placeholder: {
            type: "plain_text",
            text: "Street address / landmark for the new zone",
          },
          ...(currentAddress ? { initial_value: currentAddress } : {}),
        },
        hint: {
          type: "plain_text",
          text: "Changing the city usually means the address changes too — update it here.",
        },
      },
      { type: "divider" },
      {
        type: "input",
        block_id: "mod_named_zone_select",
        label: { type: "plain_text", text: "Search delivery zone" },
        optional: true,
        element: {
          type: "external_select",
          action_id: "mod_zone_search_select",
          placeholder: { type: "plain_text", text: 'Type to search… e.g. "Lekki", "VI", "Ikoyi"' },
          min_query_length: 0,
        },
      },
      ...(rideHailOptions.length > 0
        ? [
            { type: "divider" },
            {
              type: "input",
              block_id: "mod_ride_hail_select",
              label: { type: "plain_text", text: "Or select a ride-hail tier (Uber / Bolt)" },
              optional: true,
              element: {
                type: "static_select",
                action_id: "mod_ride_hail_input",
                placeholder: { type: "plain_text", text: "Select tier…" },
                options: rideHailOptions,
              },
            },
          ]
        : []),
      ...(pickupOptions.length > 0
        ? [
            { type: "divider" },
            {
              type: "input",
              block_id: "mod_pickup_select",
              label: { type: "plain_text", text: "Or select a pickup location" },
              optional: true,
              element: {
                type: "static_select",
                action_id: "mod_pickup_input",
                placeholder: { type: "plain_text", text: "Select pickup location…" },
                options: pickupOptions,
              },
            },
          ]
        : []),
    ],
  };
}

// ── Product search modal (searchable external_select) ─────────────────────────

function buildProductSearchModal(itemIndex, privateMetadata) {
  return {
    type: "modal",
    callback_id: "product_search_submit",
    private_metadata: JSON.stringify({
      ...JSON.parse(privateMetadata || "{}"),
      itemIndex,
    }),
    title: { type: "plain_text", text: "Search Products" },
    submit: { type: "plain_text", text: "Apply" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "product_select",
        label: { type: "plain_text", text: "Product & size" },
        element: {
          type: "external_select",
          action_id: "product_search_select",
          placeholder: {
            type: "plain_text",
            text: 'Type to search… e.g. "za", "banana 6", "choc"',
          },
          min_query_length: 1,
        },
      },
    ],
  };
}

function buildDatePickerModal(privateMetadata, initialDate) {
  const dateElement = {
    type: "datepicker",
    action_id: "date_pick",
    placeholder: { type: "plain_text", text: "Select delivery date" },
  };
  if (initialDate) dateElement.initial_date = initialDate;

  return {
    type: "modal",
    callback_id: "date_picker_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Set Delivery Date" },
    submit: { type: "plain_text", text: "Apply" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "delivery_date_block",
        label: { type: "plain_text", text: "Delivery date" },
        element: dateElement,
      },
    ],
  };
}

function buildModAddSearchModal(meta) {
  return {
    type: "modal",
    callback_id: "mod_add_search_modal",
    private_metadata: JSON.stringify(meta),
    title: { type: "plain_text", text: "Search Products" },
    submit: { type: "plain_text", text: "Apply" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "product_select",
        label: { type: "plain_text", text: "Product & size" },
        element: {
          type: "external_select",
          action_id: "product_search_select",
          placeholder: {
            type: "plain_text",
            text: 'Type to search… e.g. "za", "banana 6", "choc"',
          },
          min_query_length: 1,
        },
      },
    ],
  };
}

// ── Modification review blocks ────────────────────────────────────────────────

function buildModReviewBlocks(mod, confirmedOrder) {
  const blocks = [];

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `📝 *ORDER MODIFICATION*\nOrder \`${confirmedOrder.orderNumber || "—"}\`  ·  ${confirmedOrder.customer?.name || "—"}`,
    },
  });
  blocks.push({ type: "divider" });

  // ── Customer update ───────────────────────────────────────────────────────
  if (mod.newName || mod.newPhone) {
    const lines = [];
    if (mod.newName) lines.push(`  👤  Name: *${mod.newName}*`);
    if (mod.newPhone) lines.push(`  📱  Phone: *${mod.newPhone}*`);
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*CUSTOMER UPDATE:*\n${lines.join("\n")}` },
    });
  }

  // ── Recipient update ──────────────────────────────────────────────────────
  if (mod.newRecipient && (mod.newRecipient.name || mod.newRecipient.phone)) {
    const lines = [];
    if (mod.newRecipient.name)
      lines.push(`  👤  Name: *${mod.newRecipient.name}*`);
    if (mod.newRecipient.phone)
      lines.push(`  📱  Phone: *${mod.newRecipient.phone}*`);
    const prev = confirmedOrder.recipient
      ? [confirmedOrder.recipient.name, confirmedOrder.recipient.phone]
          .filter(Boolean)
          .join("  ·  ")
      : "none";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*RECIPIENT UPDATE* _(was: ${prev})_\n${lines.join("\n")}`,
      },
    });
  }

  // ── Resolved add items — show match prominently + Search all button ───────
  for (let i = 0; i < mod.addItems.length; i++) {
    const item = mod.addItems[i];
    const candidates = item.candidates || [];
    if (candidates.length > 1) {
      const options = candidates.map((c) => ({
        text: {
          type: "plain_text",
          text: trunc(`${c.productName} · ${c.sizeName} — ${fmt(c.price)}`, 75),
        },
        value: c.sizeId,
      }));
      const initial_option =
        options.find((o) => o.value === item.sizeId) || options[0];
      blocks.push({
        type: "section",
        block_id: `mod_add_pick_${i}`,
        text: {
          type: "mrkdwn",
          text: `➕  *Add ×${item.qty}:*  *${item.productName} · ${item.sizeName}* — ${fmt(item.lineTotal)}\n_${candidates.length} matches — tap to change:_`,
        },
        accessory: {
          type: "static_select",
          action_id: "mod_add_pick",
          initial_option,
          options,
        },
      });
    } else {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `➕  *Add ×${item.qty}:*  *${item.productName} · ${item.sizeName}* — ${fmt(item.lineTotal)}`,
        },
      });
    }
    blocks.push({
      type: "actions",
      block_id: `mod_add_btn_${i}`,
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "🔍 Search all products" },
          action_id: "mod_add_search_btn",
          value: String(i),
        },
      ],
    });
  }

  // ── Unresolved additions — inline search + Search all button ─────────────
  for (let i = 0; i < mod.unresolvedAdditions.length; i++) {
    const ua = mod.unresolvedAdditions[i];
    blocks.push({
      type: "section",
      block_id: `mod_add_search_${i}`,
      text: {
        type: "mrkdwn",
        text: `⚠️  *"${trunc(ua.raw, 60)}"* — not found, search to add:`,
      },
      accessory: {
        type: "external_select",
        action_id: "mod_add_search",
        placeholder: { type: "plain_text", text: "Search products…" },
        min_query_length: 0,
      },
    });
    blocks.push({
      type: "actions",
      block_id: `mod_add_ubtn_${i}`,
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "🔍 Search all products" },
          action_id: "mod_add_search_btn",
          value: `u_${i}`,
        },
      ],
    });
  }

  // ── Remove items — show match prominently + all-order-items dropdown ──────
  const allOrderOptions = (confirmedOrder.items || []).map((oi) => ({
    text: {
      type: "plain_text",
      text: trunc(
        `${oi.productName} · ${oi.sizeName} ×${oi.qty} — ${fmt(oi.unitPrice)}`,
        75,
      ),
    },
    value: oi.sizeId,
  }));

  for (let i = 0; i < mod.removeItems.length; i++) {
    const item = mod.removeItems[i];
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `➖  *Remove:*  *${item.productName} · ${item.sizeName}*  ×${item.qty}`,
      },
    });
    if (allOrderOptions.length > 0) {
      const initial_option =
        allOrderOptions.find((o) => o.value === item.sizeId) ||
        allOrderOptions[0];
      blocks.push({
        type: "section",
        block_id: `mod_remove_pick_${i}`,
        text: { type: "mrkdwn", text: `_Select which order item to remove:_` },
        accessory: {
          type: "static_select",
          action_id: "mod_remove_pick",
          initial_option,
          options: allOrderOptions,
        },
      });
    }
  }

  // ── Unresolved removals — pick from all order items ───────────────────────
  for (let j = 0; j < mod.unresolvedRemovals.length; j++) {
    const ur = mod.unresolvedRemovals[j];
    if (allOrderOptions.length > 0) {
      blocks.push({
        type: "section",
        block_id: `mod_remove_unresolved_${j}`,
        text: {
          type: "mrkdwn",
          text: `⚠️  *"${trunc(ur.raw, 40)}"* — not found in order. Select item to remove:`,
        },
        accessory: {
          type: "static_select",
          action_id: "mod_remove_unresolved_pick",
          placeholder: { type: "plain_text", text: "Select item to remove…" },
          options: allOrderOptions,
        },
      });
    } else {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `⚠️  *"${trunc(ur.raw, 40)}"* — not in this order`,
        },
      });
    }
  }

  // ── Scheduled date change ─────────────────────────────────────────────────
  if (mod.newScheduledDate) {
    const humanDate = new Date(
      mod.newScheduledDate + "T12:00:00",
    ).toLocaleDateString("en-NG", {
      timeZone: "Africa/Lagos",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const prev = confirmedOrder.scheduledDate
      ? new Date(confirmedOrder.scheduledDate + "T12:00:00").toLocaleDateString(
          "en-NG",
          {
            timeZone: "Africa/Lagos",
            day: "numeric",
            month: "short",
            year: "numeric",
          },
        )
      : "same day";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `📅  *DELIVERY DATE*  _(was: ${prev})_\n  →  *${humanDate}*`,
      },
    });
  }

  // ── Zone change — always show picker when an address was detected ─────────
  if (mod.newAddress) {
    const prevAddress =
      confirmedOrder.fulfillment?.address ||
      confirmedOrder.fulfillment?.zoneName ||
      "?";
    const matchText = mod.newZoneId
      ? `✅  City: *${mod.newZoneName}*  ${fmt(mod.newFee)}  (${mod.newBranch || ""})`
      : `⚠️  No city auto-matched — search below`;
    blocks.push({
      type: "section",
      block_id: "mod_zone_search",
      text: {
        type: "mrkdwn",
        text: `*ADDRESS CHANGE* _(was: ${prevAddress})_\n📍  New address: *${mod.newAddress}*\n${matchText}`,
      },
      accessory: {
        type: "external_select",
        action_id: "mod_zone_select",
        placeholder: { type: "plain_text", text: "Confirm or change city…" },
        min_query_length: 0,
      },
    });
  }

  blocks.push({ type: "divider" });

  // ── Payment gate / OTP pending states ─────────────────────────────────────
  if (mod.paymentStatus === "not_found") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `💳  *Additional payment required: ${fmt(mod.modIncrease)}*\nNo matching payment found for this top-up amount. Verify the transfer or request an override.`,
      },
    });
    const stagedNote = stagedPaymentNote(mod.stagedPayment);
    if (stagedNote) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: stagedNote }] });
    }
    blocks.push({
      type: "actions",
      block_id: "mod_actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "💱  Adjust Amount" }, action_id: "mod_amount_adjust" },
        { type: "button", text: { type: "plain_text", text: "🔁  Try Different Name" }, action_id: "mod_try_payment_name" },
        { type: "button", text: { type: "plain_text", text: "🔐  Request Override OTP" }, action_id: "mod_request_otp", style: "primary" },
        { type: "button", text: { type: "plain_text", text: "Cancel" }, action_id: "mod_reject" },
      ],
    });
    return blocks;
  }

  if (mod.paymentStatus === "otp_pending") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `📲  *OTP sent to operator via WhatsApp*\nCollect the 6-digit code and enter it below.\n_Additional amount: ${fmt(mod.modIncrease)}_`,
      },
    });
    blocks.push({
      type: "actions",
      block_id: "mod_actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "🔐  Enter OTP" }, action_id: "mod_enter_otp", style: "primary" },
        { type: "button", text: { type: "plain_text", text: "Resend OTP" }, action_id: "mod_request_otp" },
        { type: "button", text: { type: "plain_text", text: "Cancel" }, action_id: "mod_reject" },
      ],
    });
    return blocks;
  }

  // ── Normal state ──────────────────────────────────────────────────────────
  const canApply =
    mod.addItems.length > 0 ||
    mod.removeItems.length > 0 ||
    mod.newZoneId ||
    mod.newName ||
    mod.newPhone ||
    mod.newScheduledDate ||
    (mod.newRecipient && (mod.newRecipient.name || mod.newRecipient.phone));
  const hasAnyChange =
    canApply ||
    mod.unresolvedAdditions.length > 0 ||
    (mod.newAddress && !mod.newZoneId);

  if (!hasAnyChange) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "_No actionable changes found. Reply again with what you'd like to add, remove, or change._",
      },
    });
  }

  const actionElements = [
    { type: "button", text: { type: "plain_text", text: "Cancel" }, action_id: "mod_reject" },
    { type: "button", text: { type: "plain_text", text: "🗺️ Change City" }, action_id: "mod_city_picker_btn" },
  ];
  if (canApply) {
    actionElements.push({
      type: "button",
      text: { type: "plain_text", text: "Apply Modification" },
      style: "primary",
      action_id: "mod_confirm",
    });
  }
  blocks.push({ type: "actions", block_id: "mod_actions", elements: actionElements });

  return blocks;
}

// ── /menu modal ───────────────────────────────────────────────────────────────

function buildMenuContent(query) {
  const products = store.getProducts();
  const q = (query || "").toLowerCase().trim();

  const filtered = q
    ? products.filter((p) => (p.name || "").toLowerCase().includes(q))
    : products;

  if (filtered.length === 0) {
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `_No products found for "${trunc(query, 40)}"_`,
        },
      },
    ];
  }

  // Group by category, preserving insertion order
  const byCategory = new Map();
  for (const p of filtered) {
    const cat = p.category || "Products";
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(p);
  }

  const blocks = [];

  for (const [category, prods] of byCategory) {
    if (blocks.length >= 93) break; // stay under 100-block modal limit

    blocks.push({
      type: "header",
      text: { type: "plain_text", text: trunc(category, 150) },
    });

    // Pack up to 10 products per section (renders as 5-row × 2-col grid in Slack)
    const CHUNK = 10;
    for (let i = 0; i < prods.length; i += CHUNK) {
      if (blocks.length >= 93) break;
      const fields = prods.slice(i, i + CHUNK).map((p) => {
        const validSizes = (p.sizes || []).filter(Boolean);
        const sizeText =
          validSizes.length > 0
            ? validSizes
                .map((s) => `${s.name}: *${fmt(s.price)}*`)
                .join("  ·  ")
            : "—";
        return { type: "mrkdwn", text: `*${trunc(p.name, 50)}*\n${sizeText}` };
      });
      blocks.push({ type: "section", fields });
    }

    blocks.push({ type: "divider" });
  }

  return blocks;
}

function buildMenuModal(query) {
  const q = query || "";
  return {
    type: "modal",
    callback_id: "menu_modal",
    title: { type: "plain_text", text: "Gourmet Twist Menu" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "input",
        block_id: "menu_search_block",
        dispatch_action: true,
        optional: true,
        label: { type: "plain_text", text: "Search" },
        element: {
          type: "plain_text_input",
          action_id: "menu_search_input",
          placeholder: {
            type: "plain_text",
            text: 'Filter products… e.g. "banana", "cake", "choc"',
          },
          initial_value: q,
          dispatch_action_config: {
            trigger_actions_on: ["on_character_entered"],
          },
        },
      },
      { type: "divider" },
      ...buildMenuContent(q),
    ],
  };
}

// ── /cities modal ─────────────────────────────────────────────────────────────

// Name + price first so they survive the option's 75-char Slack cap even
// when the branch tag doesn't; branch is still shown for ride-hail tiers,
// where the name alone doesn't say which store it serves.
function zoneOptionText(z) {
  return trunc(`${z.name} — ${fmt(z.price)} · ${z.branch || "Ride-hail"}`, 75);
}

// Full-detail blocks shown below the search box once a zone is selected —
// everything a CSR would otherwise have to ask a manager about: the fee,
// which branch fulfills it, whether it's a delivery zone or a ride-hail
// tier, and (for delivery zones) the surge fee that applies in bad
// weather/high demand, if one is configured for this zone.
function buildZoneDetailBlocks(zone) {
  if (!zone) return [];

  const cities = store.getCities();
  const isRideHail = (cities.rideHailTiers || []).some((t) => t.id === zone.id);

  const blocks = [
    { type: "divider" },
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${zone.name}*` },
      fields: [
        { type: "mrkdwn", text: `*Delivery fee*\n${fmt(zone.price)}` },
        { type: "mrkdwn", text: `*Branch*\n${zone.branch || "—"}` },
        { type: "mrkdwn", text: `*Type*\n${isRideHail ? "Ride-hail tier" : "Delivery zone"}` },
      ],
    },
  ];

  if (!isRideHail && zone.surgeTwinIds && zone.surgeTwinIds.length) {
    const surgeZones = zone.surgeTwinIds
      .map((id) => (cities.namedZones || []).find((z2) => z2.id === id))
      .filter(Boolean);
    if (surgeZones.length) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `⚡ Surge fee (bad weather/high demand): ${surgeZones.map((s) => fmt(s.price)).join(", ")}`,
          },
        ],
      });
    }
  }

  return blocks;
}

function buildCitiesModal(selectedZone = null) {
  return {
    type: "modal",
    title: { type: "plain_text", text: "Delivery Zones" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: "Search all delivery zones and fees." },
      },
      {
        type: "actions",
        block_id: "cities_search",
        elements: [
          {
            type: "external_select",
            action_id: "cities_search_select",
            placeholder: {
              type: "plain_text",
              text: 'Type to search… e.g. "Lekki", "VI", "Chevron"',
            },
            min_query_length: 0,
            ...(selectedZone && {
              initial_option: {
                text: { type: "plain_text", text: zoneOptionText(selectedZone) },
                value: selectedZone.id,
              },
            }),
          },
        ],
      },
      ...buildZoneDetailBlocks(selectedZone),
    ],
  };
}

// ── /summary helpers ──────────────────────────────────────────────────────────

function summaryTotals(orders) {
  return {
    grandTotal: orders.reduce((s, o) => s + (o.orderTotal || 0), 0),
    itemsTotal: orders.reduce((s, o) => s + (o.itemsSubtotal || 0), 0),
    deliveryTotal: orders.reduce((s, o) => s + (o.fulfillment?.fee || 0), 0),
  };
}

// Shared per-order section blocks used by both the modal and the channel post.
function buildOrderSections(orders, cap) {
  const blocks = [];
  const shown = orders.slice(0, cap);

  if (orders.length > cap) {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `_Showing most recent ${cap} of ${orders.length} orders._`,
        },
      ],
    });
  }

  for (const order of shown) {
    const time = new Date(order._confirmedAt).toLocaleString("en-NG", {
      timeZone: "Africa/Lagos",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const customerParts = [
      order.customer?.name,
      order.customer?.phone,
      order.customer?.instagram
        ? `@${order.customer.instagram.replace(/^@/, "")}`
        : null,
    ].filter(Boolean);

    const recipientLine =
      order.recipient?.name || order.recipient?.phone
        ? `📦 Recipient: ${[order.recipient.name, order.recipient.phone].filter(Boolean).join("  ·  ")}`
        : null;

    const isPickup = order.fulfillment?.type === "pickup";
    const fulfillmentLine = isPickup
      ? `📦 Pickup — ${order.fulfillment?.branch || "Lekki"}  _(₦0)_`
      : `🚚 ${order.fulfillment?.zoneName || order.fulfillment?.address || "—"}${order.fulfillment?.branch ? "  (" + order.fulfillment.branch + ")" : ""}  —  ${fmt(order.fulfillment?.fee)}`;

    const itemLines = (order.items || []).map(
      (i) =>
        `  ×${i.qty}  ${i.productName}  ·  _${i.sizeName}_  —  ${fmt(i.lineTotal)}`,
    );
    const notesLine =
      order.notes?.length > 0 ? `📌 _${order.notes.join(" · ")}_` : null;
    const orderNum = order.orderNumber
      ? `\`${order.orderNumber}\``
      : "_no order #_";
    const totalLine = `Subtotal: *${fmt(order.itemsSubtotal)}*   Delivery: *${fmt(order.fulfillment?.fee || 0)}*   *Total: ${fmt(order.orderTotal)}*`;

    const scheduledLine = order.scheduledDate
      ? `📅 Scheduled: ${new Date(order.scheduledDate + "T12:00:00").toLocaleDateString("en-NG", { timeZone: "Africa/Lagos", weekday: "short", day: "numeric", month: "short" })}`
      : null;

    const text = [
      `*${orderNum}*  ·  ${time}`,
      `👤 ${customerParts.join("  ·  ") || "—"}`,
      recipientLine,
      fulfillmentLine,
      scheduledLine,
      ...itemLines,
      notesLine,
      totalLine,
    ]
      .filter(Boolean)
      .join("\n");

    blocks.push({ type: "section", text: { type: "mrkdwn", text } });
    blocks.push({ type: "divider" });
  }

  return blocks;
}

// ── /summary modal ────────────────────────────────────────────────────────────

function buildSummaryModal(orders, dateLabel, channelId, userId, offsetDays) {
  const meta = JSON.stringify({
    channelId,
    userId,
    offsetDays: offsetDays || 0,
    dateLabel,
  });

  if (orders.length === 0) {
    return {
      type: "modal",
      callback_id: "summary_modal",
      private_metadata: meta,
      title: { type: "plain_text", text: "Daily Summary" },
      close: { type: "plain_text", text: "Close" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*No orders confirmed by you on ${dateLabel}.*\n_Confirm an order via /parse-order or by mentioning the bot._`,
          },
        },
      ],
    };
  }

  const { grandTotal, itemsTotal, deliveryTotal } = summaryTotals(orders);

  return {
    type: "modal",
    callback_id: "summary_modal",
    private_metadata: meta,
    title: { type: "plain_text", text: "Daily Summary" },
    submit: { type: "plain_text", text: "Paste to channel" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `📊 *${orders.length} order${orders.length !== 1 ? "s" : ""} confirmed — ${dateLabel}*`,
            `Items: *${fmt(itemsTotal)}*   Delivery: *${fmt(deliveryTotal)}*   Grand total: *${fmt(grandTotal)}*`,
          ].join("\n"),
        },
      },
      { type: "divider" },
      ...buildOrderSections(orders, 45),
    ],
  };
}

// ── Channel summary post ──────────────────────────────────────────────────────

function buildSummaryChannelBlocks(orders, dateLabel, userId) {
  const { grandTotal, itemsTotal, deliveryTotal } = summaryTotals(orders);

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          `📊 *Daily Summary — <@${userId}>*`,
          `_${dateLabel}_`,
          `${orders.length} order${orders.length !== 1 ? "s" : ""}   Items: *${fmt(itemsTotal)}*   Delivery: *${fmt(deliveryTotal)}*   Grand total: *${fmt(grandTotal)}*`,
        ].join("\n"),
      },
    },
    { type: "divider" },
    ...buildOrderSections(orders, 20), // messages cap at 50 blocks; 2 + 2×20 = 42
  ];
}

// ── End-of-day channel summary ────────────────────────────────────────────────

// ── Operations reports (daily / weekly / monthly) ─────────────────────────────

const DEPT_DISPLAY = {
  KITCHEN: "Kitchen",
  BAKERY: "Bakery",
  PACKINGBAKERY: "Packing",
  BREAKFAST: "Breakfast",
};

// ── Shared helpers ────────────────────────────────────────────────────────────

function _buildDeptText(k) {
  const depts = Object.entries(k.departments || {}).filter(
    ([, d]) => (d.totalScanned || 0) > 0,
  );
  if (depts.length === 0) return null;

  const deptLines = depts.map(([key, d]) => {
    const name = DEPT_DISPLAY[key] || key;
    return [
      `*${name}*`,
      `• Avg Time: *${Math.round(d.avgTimeMinutes)} mins*`,
      `• Orders On Time: *${d.onTime ?? 0}*`,
      `• Orders Delayed: *${d.delayed ?? 0}*`,
    ].join("\n");
  });

  const sorted = [...depts].sort(
    (a, b) => a[1].avgTimeMinutes - b[1].avgTimeMinutes,
  );
  const fastest = DEPT_DISPLAY[sorted[0][0]] || sorted[0][0];
  const slowest =
    DEPT_DISPLAY[sorted[sorted.length - 1][0]] || sorted[sorted.length - 1][0];

  return {
    text: [
      "*🏭  Department Performance*",
      "",
      deptLines.join("\n\n"),
      "",
      `🏆 *Fastest:* ${fastest}   🐢 *Slowest:* ${slowest}`,
    ].join("\n"),
    sorted,
  };
}

function _buildCsrText(csrOrders) {
  if (csrOrders.length === 0) return null;
  const byUser = {};
  for (const o of csrOrders) {
    // Use parsedBy (name from initial) if available; fall back to Slack mention for old orders
    const u = o.parsedBy || (o._confirmedBy ? `<@${o._confirmedBy}>` : "unknown");
    byUser[u] = (byUser[u] || 0) + 1;
  }
  const sorted = Object.entries(byUser).sort((a, b) => b[1] - a[1]);
  const lines = sorted.map(([name, cnt]) =>
    `${name === "unknown" ? "Unknown" : name} — *${cnt}* orders`,
  );
  const top = sorted[0];
  const bottom = sorted[sorted.length - 1];
  const footer = [
    top ? `🏆 *Top Performer:* ${top[0]} (${top[1]})` : null,
    bottom && bottom[0] !== top[0]
      ? `📉 *Lowest Performer:* ${bottom[0]} (${bottom[1]})`
      : null,
  ].filter(Boolean);
  return ["*👥  CSR Performance*", ...lines, "", ...footer]
    .filter((s) => s !== "")
    .join("\n");
}

function _buildAlertsText(k) {
  const alerts = k.alerts || {};
  const delayed = (k.orders || {}).delayed ?? 0;
  const lines = [];

  if (alerts.primaryDelayOrigin && delayed > 0) {
    const origin =
      DEPT_DISPLAY[alerts.primaryDelayOrigin] || alerts.primaryDelayOrigin;
    lines.push(
      `• *${delayed}* delayed order${delayed !== 1 ? "s" : ""} — primary origin: *${origin}*`,
    );
  }
  if (alerts.longestDelayedOrder) {
    const lo = alerts.longestDelayedOrder;
    const dept = DEPT_DISPLAY[lo.delayOriginDept] || lo.delayOriginDept || "—";
    lines.push(
      `• Longest delay: *${lo.totalMinutes} mins*  (Order \`${lo.orderNumber}\`, origin: ${dept})`,
    );
  }

  return lines.length > 0
    ? ["*⚠️  Operational Alerts*", ...lines].join("\n")
    : null;
}

function _cmpIcon(diff, lowerIsBetter = false) {
  if (diff === 0) return "🟰";
  return (lowerIsBetter ? diff < 0 : diff > 0) ? "✅" : "❌";
}

function _cmpLine(icon, label, diff, currentValue, unit = "") {
  const u = unit ? ` ${unit}` : "";
  if (diff === 0) return `${icon} ${label}: ${currentValue}${u} (no change)`;
  return `${icon} ${label}: ${diff > 0 ? "+" : ""}${diff}${u}`;
}

function _buildComparisonText(today, prev, label) {
  if (!prev) return null;
  const ko = (today || {}).orders || {};
  const po = (prev || {}).orders || {};

  const totalDiff = (ko.processed ?? 0) - (po.processed ?? 0);
  const onTimeDiff = (ko.onTime ?? 0) - (po.onTime ?? 0);
  const delayedDiff = (ko.delayed ?? 0) - (po.delayed ?? 0);
  const avgNow = Math.round((today || {}).avgProcessingTimeMinutes ?? 0);
  const avgDiff =
    avgNow - Math.round((prev || {}).avgProcessingTimeMinutes ?? 0);

  return [
    `*📈  Comparison to ${label}*`,
    _cmpLine(_cmpIcon(totalDiff), "Total Orders", totalDiff, ko.processed ?? 0),
    _cmpLine(
      _cmpIcon(onTimeDiff),
      "Orders Completed On Time",
      onTimeDiff,
      ko.onTime ?? 0,
    ),
    _cmpLine(
      _cmpIcon(avgDiff, true),
      "Avg Processing Time",
      avgDiff,
      avgNow,
      "mins",
    ),
    _cmpLine(
      _cmpIcon(delayedDiff, true),
      "Delayed Orders",
      delayedDiff,
      ko.delayed ?? 0,
    ),
  ].join("\n");
}

function _buildOtpPaymentsText(otpOrders) {
  const lines = ["*💳  Unconfirmed Payments*"];
  if (otpOrders.length === 0) {
    lines.push("• None this week.");
    return lines.join("\n");
  }
  // Slack rejects the whole message if a section's text exceeds 3000 chars —
  // stop adding orders before that and summarise the remainder.
  const MAX_CHARS = 2900;
  let len = lines[0].length;
  for (const [i, o] of otpOrders.entries()) {
    const orderNum = o.orderNumber || o.clientReference || "—";
    const price = o.orderTotal
      ? `₦${Number(o.orderTotal).toLocaleString("en-NG")}`
      : "—";
    const auth = o._otpAuthorizedBy ? `<@${o._otpAuthorizedBy}>` : "—";
    const line = `• Order \`${orderNum}\` | ${price}\n  Authorised by: ${auth}`;
    if (len + line.length + 1 > MAX_CHARS) {
      lines.push(`_…and ${otpOrders.length - i} more_`);
      break;
    }
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join("\n");
}

function _buildExecutiveSummaryText(k, prevData, periodName) {
  const ko = (k || {}).orders || {};
  const total = ko.processed ?? 0;
  const bullets = [];

  bullets.push(
    `• *${total.toLocaleString()}* orders were processed during ${periodName}.`,
  );

  if (prevData) {
    const avgNow = Math.round(k.avgProcessingTimeMinutes ?? 0);
    const avgPrev = Math.round(prevData.avgProcessingTimeMinutes ?? 0);
    const avgDiff = avgNow - avgPrev;
    const avgPct =
      avgPrev > 0 ? Math.abs(Math.round((avgDiff / avgPrev) * 100)) : null;
    if (avgDiff < 0) {
      bullets.push(
        `• Average processing time *improved by ${Math.abs(avgDiff)} mins*${avgPct ? ` (${avgPct}%)` : ""} compared to last month.`,
      );
    } else if (avgDiff > 0) {
      bullets.push(
        `• Average processing time *increased by ${avgDiff} mins*${avgPct ? ` (${avgPct}%)` : ""} compared to last month.`,
      );
    }

    const delayedNow = ko.delayed ?? 0;
    const delayedPrev = (prevData.orders || {}).delayed ?? 0;
    const delayedDiff = delayedNow - delayedPrev;
    if (delayedDiff < 0 && delayedPrev > 0) {
      const pct = Math.abs(Math.round((delayedDiff / delayedPrev) * 100));
      bullets.push(
        `• Delayed orders *reduced by ${pct}%* compared to last month.`,
      );
    }
  }

  const depts = Object.entries(k.departments || {}).filter(
    ([, d]) => (d.totalScanned || 0) > 0,
  );
  if (depts.length > 0) {
    const sorted = [...depts].sort(
      (a, b) => a[1].avgTimeMinutes - b[1].avgTimeMinutes,
    );
    const fastestName = DEPT_DISPLAY[sorted[0][0]] || sorted[0][0];
    bullets.push(
      `• *${fastestName}* was the fastest department for the month.`,
    );

    const totalDelayed = depts.reduce((s, [, d]) => s + (d.delayed ?? 0), 0);
    if (totalDelayed > 0) {
      const mostDelayed = depts.reduce(
        (a, b) => ((b[1].delayed ?? 0) > (a[1].delayed ?? 0) ? b : a),
        depts[0],
      );
      const pct = Math.round(
        ((mostDelayed[1].delayed ?? 0) / totalDelayed) * 100,
      );
      const name = DEPT_DISPLAY[mostDelayed[0]] || mostDelayed[0];
      bullets.push(`• *${name}* contributed *${pct}%* of all delayed orders.`);
    }
  }

  return bullets.join("\n");
}

const _footer = {
  type: "context",
  elements: [
    { type: "mrkdwn", text: "_Powered by Gourmet Twist Operations Bot_" },
  ],
};

// ── Daily Operations Report ───────────────────────────────────────────────────

function buildDailyReportBlocks(
  kitchenData,
  yesterdayData,
  csrOrders,
  dateLabel,
  reportDate,
) {
  const k = kitchenData || {};
  const orders = k.orders || {};
  const blocks = [];

  blocks.push({
    type: "header",
    text: { type: "plain_text", text: "📊  Daily Operations Report" },
  });
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `_${dateLabel}_` }],
  });
  blocks.push({ type: "divider" });

  const total = orders.processed ?? 0;
  const onTime = orders.onTime ?? 0;
  const delayed = orders.delayed ?? 0;
  const csrCount = csrOrders.length;
  const pct = total > 0 ? ((onTime / total) * 100).toFixed(1) : "—";
  const avgMins =
    k.avgProcessingTimeMinutes != null
      ? `${Math.round(k.avgProcessingTimeMinutes)} mins`
      : "—";
  const unconfirmed = k.unconfirmed || {};
  const unconfirmedTotal = unconfirmed.total ?? 0;

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*📦  Order Summary*",
        `• Total Orders: *${total}*`,
        `• Total Orders by CSRs: *${csrCount}*`,
        `• Orders Completed On Time: *${onTime}*  (${pct}%)`,
        `• Delayed Orders: *${delayed}*`,
        `• Avg Processing Time: *${avgMins}*`,
        `• Orders with Unconfirmed Payment: *${unconfirmedTotal}*  (${fmt(unconfirmed.totalAmount)})`,
      ].join("\n"),
    },
  });
  blocks.push({ type: "divider" });

  const deptResult = _buildDeptText(k);
  if (deptResult) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: deptResult.text },
    });
    blocks.push({ type: "divider" });
  }

  const csrText = _buildCsrText(csrOrders);
  if (csrText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: csrText } });
    blocks.push({ type: "divider" });
  }

  const alertsText = _buildAlertsText(k);
  if (alertsText) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: alertsText },
    });
    blocks.push({ type: "divider" });
  }

  const cmpText = _buildComparisonText(kitchenData, yesterdayData, "Yesterday");
  if (cmpText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: cmpText } });
    blocks.push({ type: "divider" });
  }

  if (unconfirmedTotal > 0) {
    blocks.push({
      type: "actions",
      block_id: "daily_report_actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: `📋  View Orders with Unconfirmed Payment (${unconfirmedTotal})`,
          },
          action_id: "show_unconfirmed_orders",
          value: reportDate || "",
        },
      ],
    });
  }

  blocks.push(_footer);
  return blocks;
}

function _revenueCmpLine(icon, diff, currentTotal) {
  if (diff === 0) return `${icon} Revenue: ${fmt(currentTotal)} (no change)`;
  return `${icon} Revenue: ${fmt(currentTotal)} (${diff > 0 ? "+" : "-"}${fmt(Math.abs(diff))})`;
}

function _buildTerminalComparisonText(today, prev, label) {
  if (!prev) return null;
  const to = (today || {}).orders || {};
  const po = (prev || {}).orders || {};
  const tr = (today || {}).revenue?.total ?? 0;
  const pr = (prev || {}).revenue?.total ?? 0;

  const totalDiff = (to.total ?? 0) - (po.total ?? 0);
  const paidDiff = (to.paid ?? 0) - (po.paid ?? 0);
  const unpaidDiff = (to.unpaid ?? 0) - (po.unpaid ?? 0);
  const revenueDiff = tr - pr;

  return [
    `*📈  Comparison to ${label}*`,
    _cmpLine(_cmpIcon(totalDiff), "Total Orders", totalDiff, to.total ?? 0),
    _cmpLine(_cmpIcon(paidDiff), "Paid", paidDiff, to.paid ?? 0),
    _cmpLine(_cmpIcon(unpaidDiff, true), "Unpaid", unpaidDiff, to.unpaid ?? 0),
    _revenueCmpLine(_cmpIcon(revenueDiff), revenueDiff, tr),
  ].join("\n");
}

// ── Restaurant (Terminal/POS) Order Daily Summary ─────────────────────────────
// Separate from the online/Slack-parsed Daily Operations Report above — sourced
// from zupa-api's terminal_orders + terminal_order_cart_activities (staff
// attribution is each order's earliest cart activity's staffName).
function buildTerminalDailySummaryBlocks(terminalData, dateLabel, yesterdayData) {
  const t = terminalData || {};
  const orders = t.orders || {};
  const revenue = t.revenue || {};
  const byStaff = t.byStaff || [];
  const blocks = [];

  blocks.push({
    type: "header",
    text: { type: "plain_text", text: "🏬  Restaurant Order Daily Summary" },
  });
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `_${dateLabel}_` }],
  });
  blocks.push({ type: "divider" });

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*🧾  Order Summary*",
        `• Total Orders: *${orders.total ?? 0}*`,
        `• Paid: *${orders.paid ?? 0}*`,
        `• Unpaid: *${orders.unpaid ?? 0}*`,
        `• Revenue: *${fmt(revenue.total)}*`,
      ].join("\n"),
    },
  });
  blocks.push({ type: "divider" });

  if (byStaff.length > 0) {
    const lines = byStaff.map(
      (s) => `• *${s.staffName}* — ${s.orders} order${s.orders !== 1 ? "s" : ""}  ·  ${fmt(s.revenue)}`,
    );
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: ["*👤  By Staff*", ...lines].join("\n") },
    });
    blocks.push({ type: "divider" });
  }

  const cmpText = _buildTerminalComparisonText(terminalData, yesterdayData, "Yesterday");
  if (cmpText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: cmpText } });
    blocks.push({ type: "divider" });
  }

  blocks.push(_footer);
  return blocks;
}

// ── Orders with unconfirmed payment — shared list renderer (modal + channel post) ─
// enrichedOrders: kitchen-API orders (payment not yet confirmed) merged with our own CSR/OTP records.
function buildUnconfirmedOrdersBlocks(unconfirmed, enrichedOrders, dateLabel) {
  const u = unconfirmed || {};
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          `*📋  Orders with Unconfirmed Payment*  _(${dateLabel})_`,
          `• Total Orders: *${u.total ?? 0}*`,
          `• Total Amount: *${fmt(u.totalAmount)}*`,
        ].join("\n"),
      },
    },
    { type: "divider" },
  ];

  if (!enrichedOrders || enrichedOrders.length === 0) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "_No orders with unconfirmed payment._" },
    });
    return blocks;
  }

  // Chunk 5 orders per block to stay well within Slack's block/character limits.
  for (let i = 0; i < enrichedOrders.length; i += 5) {
    const chunk = enrichedOrders.slice(i, i + 5);
    const lines = chunk.map((o) => {
      const time = o.createdAt
        ? new Date(o.createdAt).toLocaleTimeString("en-NG", {
            timeZone: "Africa/Lagos",
            hour: "2-digit",
            minute: "2-digit",
          })
        : "—";
      const postedBy = o.parsedBy || "—";
      const authorizedBy = o.otpOverride && o.otpAuthorizedBy
        ? `<@${o.otpAuthorizedBy}>`
        : "—";
      return [
        `• Order \`${o.orderNumber}\`  —  ${fmt(o.total)}  _(${time})_`,
        `  Posted by: ${postedBy}   ·   OTP authorized by: ${authorizedBy}`,
        o.threadLink ? `  <${o.threadLink}|View order thread>` : null,
      ].filter(Boolean).join("\n");
    });
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: lines.join("\n\n") },
    });
  }

  return blocks;
}

function buildUnconfirmedOrdersModal(privateMetadata, unconfirmed, enrichedOrders, dateLabel) {
  return {
    type: "modal",
    callback_id: "unconfirmed_orders_post",
    private_metadata:
      typeof privateMetadata === "string" ? privateMetadata : JSON.stringify(privateMetadata),
    title: { type: "plain_text", text: "Unconfirmed Payments" },
    submit: { type: "plain_text", text: "Post to Channel" },
    close: { type: "plain_text", text: "Close" },
    blocks: buildUnconfirmedOrdersBlocks(unconfirmed, enrichedOrders, dateLabel),
  };
}

// ── Weekly Operations Report ──────────────────────────────────────────────────
// otpOrders: from getOtpOverridesForPeriod — orders confirmed via OTP override

function buildWeeklyReportBlocks(
  kitchenData,
  prevData,
  csrOrders,
  otpOrders,
  periodLabel,
) {
  const k = kitchenData || {};
  const orders = k.orders || {};
  const blocks = [];

  blocks.push({
    type: "header",
    text: { type: "plain_text", text: "📊  Weekly Operations Report" },
  });
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `_${periodLabel}_` }],
  });
  blocks.push({ type: "divider" });

  const total = orders.processed ?? 0;
  const onTime = orders.onTime ?? 0;
  const delayed = orders.delayed ?? 0;
  const csrCount = csrOrders.length;
  const otpCount = (otpOrders || []).length;
  const avgMins =
    k.avgProcessingTimeMinutes != null
      ? `${Math.round(k.avgProcessingTimeMinutes)} mins`
      : "—";

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*📦  Order Summary*",
        `• Total Orders: *${total.toLocaleString()}*`,
        `• Total Orders by CSRs: *${csrCount.toLocaleString()}*`,
        `• Orders Completed On Time: *${onTime.toLocaleString()}*`,
        `• Delayed Orders: *${delayed.toLocaleString()}*`,
        `• Avg Processing Time: *${avgMins}*`,
        `• Unconfirmed Payments: *${otpCount}*`,
      ].join("\n"),
    },
  });
  blocks.push({ type: "divider" });

  const deptResult = _buildDeptText(k);
  if (deptResult) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: deptResult.text },
    });
    blocks.push({ type: "divider" });
  }

  const csrText = _buildCsrText(csrOrders);
  if (csrText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: csrText } });
    blocks.push({ type: "divider" });
  }

  blocks.push({
    type: "section",
    text: { type: "mrkdwn", text: _buildOtpPaymentsText(otpOrders || []) },
  });
  blocks.push({ type: "divider" });

  const alertsText = _buildAlertsText(k);
  if (alertsText) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: alertsText },
    });
    blocks.push({ type: "divider" });
  }

  const cmpText = _buildComparisonText(kitchenData, prevData, "Last Week");
  if (cmpText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: cmpText } });
  }

  blocks.push(_footer);
  return blocks;
}

// ── Monthly Operations Report ─────────────────────────────────────────────────

function buildMonthlyReportBlocks(
  kitchenData,
  prevData,
  csrOrders,
  periodLabel,
) {
  const k = kitchenData || {};
  const orders = k.orders || {};
  const blocks = [];

  blocks.push({
    type: "header",
    text: { type: "plain_text", text: "📊  Monthly Operations Report" },
  });
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `_${periodLabel}_` }],
  });
  blocks.push({ type: "divider" });

  // Executive Summary — extract just the month name from periodLabel (first word)
  const monthName = periodLabel.split(/[\s·,]+/)[0];
  const execText = _buildExecutiveSummaryText(k, prevData, monthName);
  if (execText) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: ["*📌  Executive Summary*", execText].join("\n"),
      },
    });
    blocks.push({ type: "divider" });
  }

  const total = orders.processed ?? 0;
  const onTime = orders.onTime ?? 0;
  const delayed = orders.delayed ?? 0;
  const csrCount = csrOrders.length;
  const avgMins =
    k.avgProcessingTimeMinutes != null
      ? `${Math.round(k.avgProcessingTimeMinutes)} mins`
      : "—";

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        "*📦  Order Summary*",
        `• Total Orders: *${total.toLocaleString()}*`,
        `• Total Orders by CSRs: *${csrCount.toLocaleString()}*`,
        `• Orders Completed On Time: *${onTime.toLocaleString()}*`,
        `• Delayed Orders: *${delayed.toLocaleString()}*`,
        `• Avg Processing Time: *${avgMins}*`,
      ].join("\n"),
    },
  });
  blocks.push({ type: "divider" });

  const deptResult = _buildDeptText(k);
  if (deptResult) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: deptResult.text },
    });
    blocks.push({ type: "divider" });
  }

  const csrText = _buildCsrText(csrOrders);
  if (csrText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: csrText } });
    blocks.push({ type: "divider" });
  }

  const alertsText = _buildAlertsText(k);
  if (alertsText) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: alertsText },
    });
    blocks.push({ type: "divider" });
  }

  const cmpText = _buildComparisonText(kitchenData, prevData, "Last Month");
  if (cmpText) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: cmpText } });
  }

  blocks.push(_footer);
  return blocks;
}

// ── Payment verification / OTP flow blocks ────────────────────────────────────

function buildPaymentNotFoundBlocks(order) {
  const customer = order.customer?.name || "Unknown";
  const recipient = order.recipient?.name || customer;
  const amount = fmt(order.orderTotal);
  const ref = order.clientReference || "—";

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          `❌  *No matching payment found*`,
          `Customer: *${customer}*  ·  Recipient: *${recipient}*  ·  Amount: *${amount}*`,
          `Ref: \`${ref}\``,
          `\nNo payment from the last 24 hours matches this order. You can request an override OTP from the operator to proceed without a matched payment.`,
        ].join("\n"),
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "💱  Adjust Amount" },
          action_id: "amount_adjust",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "📲  Request Override OTP" },
          action_id: "request_otp",
          style: "primary",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Back to Review" },
          action_id: "back_to_review",
        },
      ],
    },
  ];
}

// opts: { baseLabel, stagedPayerName, initialAmountDiff } — baseLabel describes
// what `baseAmount` represents ("Order total" for the main flow, "Additional
// payment due" for the mod/top-up flow). stagedPayerName/initialAmountDiff
// surface a name/amount already "Saved" from the other payment modal, so the
// two corrections can be combined on one search.
function buildAmountAdjustModal(privateMetadata, baseAmount, limit, opts = {}) {
  const { baseLabel = "Order total", stagedPayerName = null, initialAmountDiff = null } = opts;
  const descLines = [
    `${baseLabel}: *${fmt(baseAmount)}*`,
    ``,
    `Enter the difference between the ${baseLabel.toLowerCase()} and the actual payment amount.`,
    `Use a *negative* value if the customer paid *more* than this amount — no limit on how much more.`,
    `Use a *positive* value if the customer paid *less* — capped at ${fmt(limit)}.`,
    ``,
    `_Example: ${baseLabel.toLowerCase()} ₦10,000, customer paid ₦10,500 → enter \`-500\`_`,
    `_Example: ${baseLabel.toLowerCase()} ₦40,000, customer paid ₦65,000 → enter \`-25000\`_`,
  ];
  if (stagedPayerName) {
    descLines.push(``, `📌 *Staged name:* ${stagedPayerName}  _(combined in automatically unless you tick Save below)_`);
  }
  return {
    type: "modal",
    callback_id: "amount_adjust_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Adjust Search Amount" },
    submit: { type: "plain_text", text: "Continue" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: descLines.join("\n") } },
      {
        type: "input",
        block_id: "adjust_amount_block",
        label: { type: "plain_text", text: "Amount difference" },
        element: {
          type: "plain_text_input",
          action_id: "adjust_amount_input",
          placeholder: { type: "plain_text", text: "e.g.  -500  or  300" },
          ...(initialAmountDiff != null ? { initial_value: String(initialAmountDiff) } : {}),
        },
      },
      {
        type: "input",
        block_id: "adjust_amount_save_block",
        optional: true,
        label: { type: "plain_text", text: "Action" },
        element: {
          type: "checkboxes",
          action_id: "adjust_amount_save_checkbox",
          options: [
            {
              text: { type: "plain_text", text: "💾  Save only — don't search yet (also need to fix the name)" },
              value: "save_only",
            },
          ],
        },
      },
    ],
  };
}

function buildOtpPendingBlocks(order) {
  const ref = order.clientReference || "—";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          `📲  *OTP sent to manager*`,
          `Collect the 6-digit code from the designated operator and enter it below.`,
          `Ref: \`${ref}\`  ·  _OTP is valid for 30 minutes._`,
        ].join("\n"),
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "🔐  Enter OTP" },
          action_id: "enter_otp",
          style: "primary",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Resend OTP" },
          action_id: "request_otp",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Back to Review" },
          action_id: "back_to_review",
        },
      ],
    },
  ];
}

// A static checklist (not a search box — this situation is rare enough that
// listing every currently-marked candidate is fine) of orders a CSR has
// flagged as "possibly shared," for the current order to be explicitly
// linked against as a twin/triplet. candidates: rows from
// getAllSharedPaymentCandidates(), already excluding the current order itself.
// opts: { stagedPayment } — stagedPayment.siblingRefs is this modal's own
// "Saved" selection (which orders to combine with — pre-checked if reopened);
// stagedPayment.payerName/amountDiff come from Adjust Amount / Try Different
// Name on the current order (not duplicated here, just shown and applied
// automatically on Search, alongside whichever orders end up selected).
function buildSiblingPickerModal(candidates, privateMetadata, opts = {}) {
  const { stagedPayment = null } = opts;
  const stagedRefs = new Set(stagedPayment?.siblingRefs || []);
  const options = candidates.map((c) => ({
    text: {
      type: "plain_text",
      text: trunc(`${c.customer_name || c.recipient_name || "Unknown"} — ${fmt(c.order_total)}`, 75),
    },
    value: `${c.channel_id}:${c.ts}`,
  }));
  const initialOptions = options.filter((o) => stagedRefs.has(o.value));

  const stagedNote = stagedPaymentNote(stagedPayment);
  const contextLines = ["Select the order(s) that share this payment with the current one."];
  if (stagedNote) {
    contextLines.push(`${stagedNote}  _(applied automatically on Search — name/amount come from Adjust Amount / Try Different Name on this order)_`);
  }

  return {
    type: "modal",
    callback_id: "link_sibling_payment_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Link Shared Payment" },
    ...(options.length ? { submit: { type: "plain_text", text: "Continue" } } : {}),
    close: { type: "plain_text", text: "Cancel" },
    blocks: options.length
      ? [
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: contextLines.join("\n") }],
          },
          {
            type: "input",
            block_id: "sibling_candidates_block",
            label: { type: "plain_text", text: "Orders marked as possibly shared" },
            element: {
              type: "checkboxes",
              action_id: "sibling_candidates_checkboxes",
              options,
              ...(initialOptions.length ? { initial_options: initialOptions } : {}),
            },
          },
          {
            type: "input",
            block_id: "sibling_save_block",
            optional: true,
            label: { type: "plain_text", text: "Action" },
            element: {
              type: "checkboxes",
              action_id: "sibling_save_checkbox",
              options: [
                {
                  text: { type: "plain_text", text: "💾  Save only — don't search yet (e.g. still waiting on a name/amount correction)" },
                  value: "save_only",
                },
              ],
            },
          },
        ]
      : [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: "No orders are currently marked as possibly shared. Ask whoever's handling the other order to click \"Mark as Possibly Shared Payment\" on it first.",
            },
          },
        ],
  };
}

// opts: { stagedAmountDiff, baseAmount, initialPayerName } — stagedAmountDiff
// surfaces an amount diff already "Saved" from the Adjust Amount modal, so
// the two corrections can be combined on one search.
function buildPaymentNameModal(privateMetadata, opts = {}) {
  const { stagedAmountDiff = null, baseAmount = null, initialPayerName = null } = opts;
  const contextLines = ["Enter the name exactly as it appears on the payment transfer."];
  if (stagedAmountDiff != null && baseAmount != null) {
    const adjusted = baseAmount - stagedAmountDiff;
    contextLines.push(
      `📌 *Staged amount:* ${fmt(adjusted)}  (diff ${stagedAmountDiff > 0 ? "+" : ""}${stagedAmountDiff})  _(combined in automatically unless you tick Save below)_`,
    );
  }
  return {
    type: "modal",
    callback_id: "payment_name_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Payment Name" },
    submit: { type: "plain_text", text: "Continue" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: contextLines.join("\n") }],
      },
      {
        type: "input",
        block_id: "payment_name_block",
        label: { type: "plain_text", text: "Name on payment" },
        element: {
          type: "plain_text_input",
          action_id: "payment_name_input",
          placeholder: { type: "plain_text", text: "e.g. Chukwuemeka Okafor" },
          ...(initialPayerName ? { initial_value: initialPayerName } : {}),
        },
      },
      {
        type: "input",
        block_id: "payment_name_save_block",
        optional: true,
        label: { type: "plain_text", text: "Action" },
        element: {
          type: "checkboxes",
          action_id: "payment_name_save_checkbox",
          options: [
            {
              text: { type: "plain_text", text: "💾  Save only — don't search yet (also need to fix the amount)" },
              value: "save_only",
            },
          ],
        },
      },
    ],
  };
}

// notice: optional string shown at the top (e.g. "OTP resent." confirmation)
function buildOtpModal(privateMetadata, opts = {}) {
  const noticeText =
    opts.notice ||
    "📲  OTP sent to operator via WhatsApp. Collect the 6-digit code and enter it below.";

  return {
    type: "modal",
    callback_id: "otp_verify_submit",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Override OTP" },
    submit: { type: "plain_text", text: "Verify OTP" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: noticeText }],
      },
      {
        type: "input",
        block_id: "otp_block",
        label: { type: "plain_text", text: "OTP Code" },
        hint: {
          type: "plain_text",
          text: "Enter the 6-digit code sent to the operator.",
        },
        element: {
          type: "plain_text_input",
          action_id: "otp_input",
          placeholder: { type: "plain_text", text: "123456" },
          max_length: 6,
          min_length: 6,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "🔄  Resend OTP" },
            action_id: "resend_otp_modal",
          },
        ],
      },
    ],
  };
}

// ── /availability modal ────────────────────────────────────────────────────────

function _formatAvailQty(size) {
  const branches = Object.values(size.availableQuantity || {});
  if (branches.length === 0) return "—";
  return branches.map((b) => `${b.branchName}: ${b.quantity}`).join("  ·  ");
}

// Shared filter: (1) only products with at least 1 unit available somewhere,
// (2) search by category, product name, or size name.
// Size-only match narrows displayed sizes to the matching ones.
function applyAvailabilityFilter(products, query) {
  const available = products.filter((p) =>
    (p.sizes || []).some((s) =>
      Object.values(s.availableQuantity || {}).some((b) => b.quantity > 0),
    ),
  );
  if (!query) return available;
  const q = query.toLowerCase().trim();
  return available.flatMap((p) => {
    const nameMatch = (p.name || "").toLowerCase().includes(q);
    const catMatch = (p.category || "").toLowerCase().includes(q);
    const matchingSizes = (p.sizes || []).filter((s) =>
      (s.name || "").toLowerCase().includes(q),
    );
    if (!nameMatch && !catMatch && !matchingSizes.length) return [];
    return [{ ...p, sizes: nameMatch || catMatch ? p.sizes : matchingSizes }];
  });
}

function buildAvailabilityContent(products, query) {
  const filtered = applyAvailabilityFilter(products, query);

  if (filtered.length === 0) {
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: query
            ? `_No available products found for "${trunc(query, 40)}"_`
            : "_No products with available stock._",
        },
      },
    ];
  }

  const byCategory = new Map();
  for (const p of filtered) {
    const cat = p.category || "Products";
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(p);
  }

  const blocks = [];
  for (const [category, prods] of byCategory) {
    if (blocks.length >= 92) break;
    blocks.push({
      type: "header",
      text: { type: "plain_text", text: trunc(category, 150) },
    });

    for (const p of prods) {
      if (blocks.length >= 92) break;
      const validSizes = (p.sizes || []).filter(Boolean);
      if (validSizes.length === 0) continue;

      const sizeLines = validSizes
        .map((s) => `• *${s.name}* (${fmt(s.price)}):  ${_formatAvailQty(s)}`)
        .join("\n");

      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: `*${trunc(p.name, 50)}*\n${sizeLines}` },
        accessory: {
          type: "button",
          text: { type: "plain_text", text: "📋" },
          action_id: "avail_copy_product",
          value: trunc(p.name, 255),
        },
      });
    }

    blocks.push({ type: "divider" });
  }

  return blocks;
}

function buildAvailabilityModal(products, query, privateMetadata) {
  const q = query || "";
  return {
    type: "modal",
    callback_id: "availability_modal",
    private_metadata: privateMetadata || "{}",
    title: { type: "plain_text", text: "Product Availability" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "input",
        block_id: "avail_search_block",
        dispatch_action: true,
        optional: true,
        label: { type: "plain_text", text: "Search products" },
        element: {
          type: "plain_text_input",
          action_id: "availability_search_input",
          placeholder: {
            type: "plain_text",
            text: 'Filter by name, category, or size — e.g. "cake", "midi"',
          },
          initial_value: q,
          dispatch_action_config: {
            trigger_actions_on: ["on_character_entered"],
          },
        },
      },
      {
        type: "actions",
        block_id: "avail_copy_all_block",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "📋 Copy List" },
            action_id: "avail_copy_all",
          },
        ],
      },
      { type: "divider" },
      ...buildAvailabilityContent(products, q),
    ],
  };
}

// ── Receipt lookup modal (step 1) ─────────────────────────────────────────────

function buildReceiptLookupModal(privateMetadata, order) {
  return {
    type: "modal",
    callback_id: "receipt_lookup_submit",
    private_metadata:
      typeof privateMetadata === "string"
        ? privateMetadata
        : JSON.stringify(privateMetadata),
    title: { type: "plain_text", text: "Link Payment Receipt" },
    submit: { type: "plain_text", text: "Search" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "Enter a transaction reference for an exact match, or search by payer name and amount.",
        },
      },
      {
        type: "input",
        block_id: "ref_block",
        optional: true,
        label: { type: "plain_text", text: "Transaction Reference" },
        element: {
          type: "plain_text_input",
          action_id: "ref_input",
          placeholder: { type: "plain_text", text: "e.g. SQGOUR..." },
        },
      },
      {
        type: "input",
        block_id: "name_block",
        optional: true,
        label: { type: "plain_text", text: "Payer Name" },
        element: {
          type: "plain_text_input",
          action_id: "name_input",
          initial_value: order?.customer?.name || "",
        },
      },
      {
        type: "input",
        block_id: "amount_block",
        optional: true,
        label: { type: "plain_text", text: "Amount" },
        element: {
          type: "plain_text_input",
          action_id: "amount_input",
          initial_value: order?.orderTotal != null ? String(order.orderTotal) : "",
        },
      },
      {
        type: "input",
        block_id: "manual_block",
        optional: true,
        label: { type: "plain_text", text: "No matching receipt?" },
        element: {
          type: "checkboxes",
          action_id: "manual_input",
          options: [
            {
              text: {
                type: "mrkdwn",
                text: "*Match manually* — half/partial payment, or paid through a channel we don't auto-track. Uses Payer Name + Amount above; no receipt is looked up.",
              },
              value: "manual",
            },
          ],
        },
      },
    ],
  };
}

// ── Manual match confirm modal (no receipt, name/amount only) ────────────────

function buildManualMatchConfirmModal(privateMetadata, { payerName, amount }) {
  return {
    type: "modal",
    callback_id: "manual_match_confirm_modal",
    private_metadata:
      typeof privateMetadata === "string"
        ? privateMetadata
        : JSON.stringify(privateMetadata),
    title: { type: "plain_text", text: "Link Payment Receipt" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "⚠️ No receipt will be looked up — this records a *manual, half/partial* match straight " +
            "from the payer name and amount below. Only do this when you're looking at proof of payment yourself.",
        },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Payer*\n${payerName || "—"}` },
          { type: "mrkdwn", text: `*Amount*\n${fmt(amount)}` },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "✅ Confirm Manual Match" },
            style: "primary",
            action_id: "confirm_manual_match",
          },
        ],
      },
    ],
  };
}

// ── Receipt found modal (step 2) ──────────────────────────────────────────────

function buildReceiptFoundModal(privateMetadata, receipt) {
  const paidAt = receipt.paidAt
    ? new Date(receipt.paidAt).toLocaleString("en-NG", {
        timeZone: "Africa/Lagos",
      })
    : "—";
  return {
    type: "modal",
    callback_id: "receipt_found_modal",
    private_metadata:
      typeof privateMetadata === "string"
        ? privateMetadata
        : JSON.stringify(privateMetadata),
    title: { type: "plain_text", text: "Link Payment Receipt" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "✅ Receipt found — confirm to link it to this order.",
        },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Payer*\n${receipt.payerName || "—"}` },
          { type: "mrkdwn", text: `*Amount*\n${fmt(receipt.amount)}` },
          {
            type: "mrkdwn",
            text: `*Ref*\n\`${receipt.transactionRef}\``,
          },
          { type: "mrkdwn", text: `*Status*\n${receipt.status || "—"}` },
          { type: "mrkdwn", text: `*Paid at*\n${paidAt}` },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "✅ Confirm & Link" },
            style: "primary",
            action_id: "confirm_receipt_link",
          },
        ],
      },
    ],
  };
}

// ── Receipt details lookup modal (read-only admin tool) ──────────────────────
// Unlike buildReceiptLookupModal above (step 1 of linking a receipt to a
// specific order), this isn't scoped to any order — it's a standalone
// "is this receipt already used, and for what?" tool.

function buildReceiptDetailsLookupModal(privateMetadata) {
  return {
    type: "modal",
    callback_id: "receipt_details_lookup_submit",
    private_metadata:
      typeof privateMetadata === "string"
        ? privateMetadata
        : JSON.stringify(privateMetadata),
    title: { type: "plain_text", text: "Receipt Lookup" },
    submit: { type: "plain_text", text: "Search" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "Enter any one (or more) of the fields below. Finds receipts regardless of status, and shows which order each was used for if already matched.",
        },
      },
      {
        type: "input",
        block_id: "ref_block",
        optional: true,
        label: { type: "plain_text", text: "Transaction Reference" },
        element: {
          type: "plain_text_input",
          action_id: "ref_input",
          placeholder: { type: "plain_text", text: "e.g. SQGOUR..." },
        },
      },
      {
        type: "input",
        block_id: "name_block",
        optional: true,
        label: { type: "plain_text", text: "Payer Name" },
        element: { type: "plain_text_input", action_id: "name_input" },
      },
      {
        type: "input",
        block_id: "amount_block",
        optional: true,
        label: { type: "plain_text", text: "Amount" },
        element: { type: "plain_text_input", action_id: "amount_input" },
      },
    ],
  };
}

// Renders a search result page as a message (not a modal — ephemeral results
// can't be shown inside the modal itself). Uses a plain monospace mrkdwn
// table rather than Block Kit's `data_table` block: that one looked like the
// right tool (built-in client-side paging/sorting) but Slack rejected it with
// `invalid_blocks` for this workspace/app, likely a row/character-budget or
// availability issue we couldn't fully pin down — a hand-formatted text
// table is guaranteed to render everywhere, so pagination here is done
// ourselves via Prev/Next buttons + the endpoint's own page/pageSize params.
const RECEIPT_TABLE_PAGE_SIZE = 20;
// Keep each code-block section comfortably under Slack's 3000-char mrkdwn
// text limit so a long table never needs truncating a cell to fit — it's
// chunked across multiple blocks instead.
const TABLE_CHUNK_MAX_CHARS = 2800;

function buildReceiptDetailsTableBlocks(receipts, pagination, query = {}) {
  const lagosDateTime = (d) =>
    d
      ? new Date(d).toLocaleString("en-NG", {
          timeZone: "Africa/Lagos",
          day: "2-digit",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : "—";

  const matchedOrderText = (m) => {
    if (!m) return "—";
    if (m.type === "unknown") return `⚠️ ${m.id}`;
    const label = m.type === "terminal_order" ? "POS" : "Order";
    return `${label} ${m.orderNumber || m.id}`;
  };

  // Column widths are sized to the actual longest value on this page (never
  // truncated) so the table always shows — and copies — the complete text.
  const columns = [
    { header: "Ref", get: (r) => r.transactionRef || "—" },
    { header: "Payer", get: (r) => r.payerName || "—" },
    { header: "Amount", get: (r) => fmt(r.amount) },
    { header: "Allocated", get: (r) => fmt(r.allocatedAmount) },
    { header: "Status", get: (r) => r.status || "—" },
    {
      header: "Matched Order",
      get: (r) => (r.matchedOrders?.length ? r.matchedOrders.map(matchedOrderText).join(", ") : "—"),
    },
    { header: "Paid At", get: (r) => lagosDateTime(r.paidAt) },
  ];

  const rowValues = receipts.map((r) => columns.map((c) => c.get(r)));
  const widths = columns.map((c, i) =>
    Math.max(c.header.length, ...rowValues.map((row) => row[i].length)),
  );
  const padRow = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join(" ");

  const headerLine = padRow(columns.map((c) => c.header));
  const lines = rowValues.map(padRow);

  const chunks = [[headerLine]];
  let chunkLen = headerLine.length;
  for (const line of lines) {
    const last = chunks[chunks.length - 1];
    if (chunkLen + line.length + 1 > TABLE_CHUNK_MAX_CHARS && last.length > 1) {
      chunks.push([headerLine]);
      chunkLen = headerLine.length;
    }
    chunks[chunks.length - 1].push(line);
    chunkLen += line.length + 1;
  }

  const searchDesc = [
    query.transactionRef ? `ref \`${query.transactionRef}\`` : null,
    query.payerName ? `name "${query.payerName}"` : null,
    query.amount != null ? `amount ${fmt(query.amount)}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  const page = pagination.page || 1;
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `🔎 Receipt search — ${searchDesc || "all"}. Page ${page} of ${pagination.totalPages} (${pagination.total} match${pagination.total === 1 ? "" : "es"} total).`,
      },
    },
    ...chunks.map((chunkLines) => ({
      type: "section",
      text: { type: "mrkdwn", text: "```" + chunkLines.join("\n") + "```" },
    })),
  ];

  const navButtons = [];
  if (page > 1) {
    navButtons.push({
      type: "button",
      text: { type: "plain_text", text: "◀ Prev" },
      action_id: "receipt_details_page_prev",
      value: JSON.stringify({ ...query, page: page - 1 }),
    });
  }
  if (page < pagination.totalPages) {
    navButtons.push({
      type: "button",
      text: { type: "plain_text", text: "Next ▶" },
      action_id: "receipt_details_page_next",
      value: JSON.stringify({ ...query, page: page + 1 }),
    });
  }
  if (navButtons.length) {
    blocks.push({ type: "actions", elements: navButtons });
  }

  return blocks;
}

module.exports = {
  fmt,
  trunc,
  buildReviewOrderBlocks,
  buildConfirmationBlocks,
  buildExternalOrderBlocks,
  buildDuplicateWarningBlocks,
  buildZonePickerModal,
  buildDatePickerModal,
  buildProductSearchModal,
  buildModAddSearchModal,
  buildModCityPickerModal,
  buildModReviewBlocks,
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
  buildPaymentNotFoundBlocks,
  buildOtpPendingBlocks,
  buildPaymentNameModal,
  buildSiblingPickerModal,
  buildOtpModal,
  buildAvailabilityModal,
  applyAvailabilityFilter,
  buildAmountAdjustModal,
  buildReceiptLookupModal,
  buildManualMatchConfirmModal,
  buildReceiptFoundModal,
  buildReceiptDetailsLookupModal,
  buildReceiptDetailsTableBlocks,
  RECEIPT_TABLE_PAGE_SIZE,
};
