"use strict";

// IOU channel: staff buy on credit (see scripts/seed-iou-channel.js / the
// order.isIou tagging in handlers.js's initPaymentStatus/executePush), repaid
// from payroll at month end. This module is the "see it, settle it" surface —
// the /iou-summary modal (overview → per-employee → per-order drill-down,
// with Mark Paid at every level) plus a month-end reminder post.
//
// Settlement here is purely local bookkeeping (src/data/db.js's `ious`
// table) — it never touches zupa-api. The order already looks paid/matched
// there via its synthetic paymentReference (see handlers.js); whether the
// debt itself has actually been deducted from payroll is tracked only here.

const cron = require("node-cron");
const {
  getIousForPeriod,
  markIouSettled,
  markIouSettledForPhoneInPeriod,
  markIouSettledForPeriod,
  lagosMonthBoundsForOffset,
  getAllIouChannels,
  isLastDayOfLagosMonth,
} = require("../data/db");
const { IOU_MANAGER_USER_IDS } = require("../constants");

function fmt(n) {
  if (n == null) return "—";
  return "₦" + Number(n).toLocaleString("en-NG");
}

function isIouManager(userId) {
  return IOU_MANAGER_USER_IDS.has(userId);
}

function monthLabel(startMs) {
  return new Date(startMs + 3600_000).toLocaleDateString("en-NG", {
    timeZone: "Africa/Lagos",
    month: "long",
    year: "numeric",
  });
}

// One row per distinct phone, sorted by outstanding amount (desc) — what
// staff still owe matters more at a glance than who owes the least.
function aggregateByEmployee(ious) {
  const map = new Map();
  for (const iou of ious) {
    if (!map.has(iou.phone)) {
      map.set(iou.phone, {
        phone: iou.phone,
        name: iou.employee_name,
        total: 0,
        settledTotal: 0,
        count: 0,
        orders: [],
      });
    }
    const e = map.get(iou.phone);
    e.total += iou.amount;
    if (iou.settled) e.settledTotal += iou.amount;
    e.count += 1;
    e.orders.push(iou);
  }
  return [...map.values()].sort(
    (a, b) => b.total - b.settledTotal - (a.total - a.settledTotal),
  );
}

function periodTotals(ious) {
  const total = ious.reduce((s, i) => s + i.amount, 0);
  const settledTotal = ious.reduce((s, i) => s + (i.settled ? i.amount : 0), 0);
  return { total, settledTotal, outstanding: total - settledTotal };
}

// ── Main summary view (overview + per-employee) ──────────────────────────────

const EMPLOYEE_CAP = 15;

function buildIouSummaryView(monthsOffset, opts = {}) {
  const { startMs, endMs } = lagosMonthBoundsForOffset(monthsOffset);
  const ious = getIousForPeriod(startMs, endMs);
  const { total, settledTotal, outstanding } = periodTotals(ious);
  const employees = aggregateByEmployee(ious);

  const blocks = [];
  if (opts.errorBanner) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `⚠️  ${opts.errorBanner}` },
    });
    blocks.push({ type: "divider" });
  }

  blocks.push({
    type: "actions",
    elements: [
      { type: "button", text: { type: "plain_text", text: "◀" }, action_id: "iou_prev_month" },
      { type: "button", text: { type: "plain_text", text: "▶" }, action_id: "iou_next_month" },
    ],
  });

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        `🧾  *IOU — ${monthLabel(startMs)}*`,
        `${ious.length} order${ious.length !== 1 ? "s" : ""}  ·  Total: *${fmt(total)}*  ·  Settled: *${fmt(settledTotal)}*  ·  Outstanding: *${fmt(outstanding)}*`,
      ].join("\n"),
    },
  });

  if (outstanding > 0) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "✅ Mark Entire Month Paid" },
          style: "primary",
          action_id: "iou_mark_month_paid",
          confirm: {
            title: { type: "plain_text", text: "Mark entire month as paid?" },
            text: {
              type: "mrkdwn",
              text: `This marks all ${fmt(outstanding)} in outstanding IOUs for ${monthLabel(startMs)} as settled. Use this once payroll has actually deducted it.`,
            },
            confirm: { type: "plain_text", text: "Yes, mark all paid" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  }

  blocks.push({ type: "divider" });

  if (employees.length === 0) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "_No IOU orders this month._" },
    });
  } else {
    const shown = employees.slice(0, EMPLOYEE_CAP);
    if (employees.length > EMPLOYEE_CAP) {
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `_Showing top ${EMPLOYEE_CAP} of ${employees.length} by amount owed._` }],
      });
    }
    for (const e of shown) {
      const eOutstanding = e.total - e.settledTotal;
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${e.name}*  ·  ${e.phone}\n${e.count} order${e.count !== 1 ? "s" : ""}  ·  Total: *${fmt(e.total)}*  ·  Outstanding: *${fmt(eOutstanding)}*`,
        },
      });
      const elements = [
        {
          type: "button",
          text: { type: "plain_text", text: "View orders" },
          action_id: "iou_view_employee",
          value: e.phone,
        },
      ];
      if (eOutstanding > 0) {
        elements.push({
          type: "button",
          text: { type: "plain_text", text: "✅ Mark Paid" },
          action_id: "iou_mark_employee_paid",
          value: e.phone,
          confirm: {
            title: { type: "plain_text", text: "Mark as paid?" },
            text: { type: "mrkdwn", text: `Mark ${fmt(eOutstanding)} owed by ${e.name} as settled.` },
            confirm: { type: "plain_text", text: "Yes" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        });
      }
      blocks.push({ type: "actions", elements });
    }
  }

  return {
    type: "modal",
    callback_id: "iou_summary_modal",
    private_metadata: JSON.stringify({ monthsOffset }),
    title: { type: "plain_text", text: "IOU Summary" },
    close: { type: "plain_text", text: "Close" },
    blocks,
  };
}

// ── Employee detail view (per-order drill-down) ──────────────────────────────

const ORDER_CAP = 20;

function buildIouEmployeeDetailView(monthsOffset, phone, opts = {}) {
  const { startMs, endMs } = lagosMonthBoundsForOffset(monthsOffset);
  const all = getIousForPeriod(startMs, endMs).filter((i) => i.phone === phone);
  const name = all[0]?.employee_name || phone;
  const { total, settledTotal, outstanding } = periodTotals(all);

  const blocks = [];
  if (opts.errorBanner) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `⚠️  ${opts.errorBanner}` },
    });
    blocks.push({ type: "divider" });
  }

  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: [
        `*${name}*  ·  ${phone}`,
        `${monthLabel(startMs)}  ·  ${all.length} order${all.length !== 1 ? "s" : ""}  ·  Total: *${fmt(total)}*  ·  Settled: *${fmt(settledTotal)}*  ·  Outstanding: *${fmt(outstanding)}*`,
      ].join("\n"),
    },
  });

  if (outstanding > 0) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "✅ Mark All Paid" },
          style: "primary",
          action_id: "iou_mark_employee_paid",
          value: phone,
          confirm: {
            title: { type: "plain_text", text: "Mark as paid?" },
            text: { type: "mrkdwn", text: `Mark ${fmt(outstanding)} owed by ${name} as settled.` },
            confirm: { type: "plain_text", text: "Yes" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  }

  blocks.push({ type: "divider" });

  const shown = all.slice(0, ORDER_CAP);
  if (all.length > ORDER_CAP) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `_Showing most recent ${ORDER_CAP} of ${all.length}._` }],
    });
  }
  for (const iou of shown) {
    const when = new Date(iou.created_at).toLocaleString("en-NG", {
      timeZone: "Africa/Lagos",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    const statusNote = iou.settled
      ? `✅ Settled${iou.settled_by ? ` by <@${iou.settled_by}>` : ""}`
      : "⏳ Outstanding";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${iou.order_number ? `\`${iou.order_number}\`` : "_no order #_"}  ·  ${when}  ·  *${fmt(iou.amount)}*  ·  ${statusNote}`,
      },
      ...(!iou.settled && {
        accessory: {
          type: "button",
          text: { type: "plain_text", text: "Mark Paid" },
          action_id: "iou_mark_order_paid",
          value: iou.id,
        },
      }),
    });
  }

  return {
    type: "modal",
    callback_id: "iou_employee_detail_modal",
    private_metadata: JSON.stringify({ monthsOffset, phone }),
    title: { type: "plain_text", text: "IOU — Employee" },
    close: { type: "plain_text", text: "Back" },
    blocks,
  };
}

// Rebuilds whatever view (main summary or employee detail) `body.view`
// currently is, based on its own private_metadata — shared by every
// mark-paid action so each refreshes in place regardless of which view
// it was fired from.
function rebuildCurrentView(body, opts = {}) {
  const meta = JSON.parse(body.view.private_metadata || "{}");
  return meta.phone
    ? buildIouEmployeeDetailView(meta.monthsOffset || 0, meta.phone, opts)
    : buildIouSummaryView(meta.monthsOffset || 0, opts);
}

// ── Command ───────────────────────────────────────────────────────────────────

async function handleIouSummaryCommand({ command, ack, client }) {
  await ack();
  try {
    const arg = (command.text || "").trim();
    const monthsOffset = /^-?\d+$/.test(arg) ? parseInt(arg, 10) : 0;
    await client.views.open({
      trigger_id: command.trigger_id,
      view: buildIouSummaryView(monthsOffset),
    });
  } catch (err) {
    console.error("[iou] handleIouSummaryCommand failed:", err.message);
    await client.chat
      .postEphemeral({
        channel: command.channel_id,
        user: command.user_id,
        text: `❌ Could not open IOU summary: ${err.message}`,
      })
      .catch(() => {});
  }
}

// ── Month navigation ──────────────────────────────────────────────────────────

async function handleIouMonthNav({ ack, body, action, client }) {
  await ack();
  const meta = JSON.parse(body.view.private_metadata || "{}");
  const delta = action.action_id === "iou_prev_month" ? -1 : 1;
  const monthsOffset = (meta.monthsOffset || 0) + delta;
  try {
    await client.views.update({
      view_id: body.view.id,
      view: buildIouSummaryView(monthsOffset),
    });
  } catch (err) {
    console.error("[iou] handleIouMonthNav failed:", err.message);
  }
}

// ── View employee (drill-down) ────────────────────────────────────────────────

async function handleIouViewEmployee({ ack, body, action, client }) {
  await ack();
  const meta = JSON.parse(body.view.private_metadata || "{}");
  const phone = action.value;
  try {
    await client.views.push({
      trigger_id: body.trigger_id,
      view: buildIouEmployeeDetailView(meta.monthsOffset || 0, phone),
    });
  } catch (err) {
    console.error("[iou] handleIouViewEmployee failed:", err.message);
  }
}

// ── Mark paid actions (all gated to IOU_MANAGER_USER_IDS) ────────────────────

async function handleIouMarkMonthPaid({ ack, body, client }) {
  await ack();
  if (!isIouManager(body.user.id)) {
    await client.views.update({
      view_id: body.view.id,
      view: rebuildCurrentView(body, { errorBanner: "Only IOU managers can mark as paid." }),
    }).catch(() => {});
    return;
  }
  const meta = JSON.parse(body.view.private_metadata || "{}");
  const { startMs, endMs } = lagosMonthBoundsForOffset(meta.monthsOffset || 0);
  markIouSettledForPeriod(startMs, endMs, body.user.id);
  await client.views.update({
    view_id: body.view.id,
    view: buildIouSummaryView(meta.monthsOffset || 0),
  }).catch((err) => console.error("[iou] refresh after mark-month-paid failed:", err.message));
}

async function handleIouMarkEmployeePaid({ ack, body, action, client }) {
  await ack();
  if (!isIouManager(body.user.id)) {
    await client.views.update({
      view_id: body.view.id,
      view: rebuildCurrentView(body, { errorBanner: "Only IOU managers can mark as paid." }),
    }).catch(() => {});
    return;
  }
  const meta = JSON.parse(body.view.private_metadata || "{}");
  const phone = action.value;
  const { startMs, endMs } = lagosMonthBoundsForOffset(meta.monthsOffset || 0);
  markIouSettledForPhoneInPeriod(phone, startMs, endMs, body.user.id);
  await client.views.update({
    view_id: body.view.id,
    view: rebuildCurrentView(body),
  }).catch((err) => console.error("[iou] refresh after mark-employee-paid failed:", err.message));
}

async function handleIouMarkOrderPaid({ ack, body, action, client }) {
  await ack();
  if (!isIouManager(body.user.id)) {
    await client.views.update({
      view_id: body.view.id,
      view: rebuildCurrentView(body, { errorBanner: "Only IOU managers can mark as paid." }),
    }).catch(() => {});
    return;
  }
  markIouSettled(action.value, body.user.id);
  await client.views.update({
    view_id: body.view.id,
    view: rebuildCurrentView(body),
  }).catch((err) => console.error("[iou] refresh after mark-order-paid failed:", err.message));
}

// ── Month-end reminder ────────────────────────────────────────────────────────

function buildIouMonthEndBlocks() {
  const { startMs, endMs } = lagosMonthBoundsForOffset(0);
  const ious = getIousForPeriod(startMs, endMs);
  const { total, settledTotal, outstanding } = periodTotals(ious);
  const employees = aggregateByEmployee(ious);

  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          `🧾  *IOU Month-End Reminder — ${monthLabel(startMs)}*`,
          `${ious.length} order${ious.length !== 1 ? "s" : ""}  ·  Total: *${fmt(total)}*  ·  Settled: *${fmt(settledTotal)}*  ·  Outstanding: *${fmt(outstanding)}*`,
          `_Run /iou-summary to see the full breakdown and mark settlements once payroll has deducted this._`,
        ].join("\n"),
      },
    },
    { type: "divider" },
  ];

  for (const e of employees.slice(0, 20)) {
    const eOutstanding = e.total - e.settledTotal;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${e.name}*  ·  ${e.phone}  —  ${e.count} order${e.count !== 1 ? "s" : ""}, outstanding *${fmt(eOutstanding)}*`,
      },
    });
  }
  if (employees.length > 20) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `_+${employees.length - 20} more — see /iou-summary._` }],
    });
  }

  return blocks;
}

async function postIouMonthEndReminder(client) {
  if (!isLastDayOfLagosMonth()) return;

  const channels = getAllIouChannels();
  if (channels.length === 0) return;

  const blocks = buildIouMonthEndBlocks();
  const results = await Promise.allSettled(
    channels.map((c) =>
      client.chat.postMessage({ channel: c.channel_id, text: "🧾 IOU Month-End Reminder", blocks }),
    ),
  );
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(`[iou] Month-end post to ${channels[i].channel_id} failed:`, r.reason?.message);
    }
  });
}

function scheduleIouMonthEndReminder(client) {
  // 9:15pm — right after the existing monthly operations report (9:10pm),
  // same "fires daily, guards on last-day-of-month" pattern as eod.js.
  cron.schedule(
    "15 21 * * *",
    async () => {
      console.log("[iou] 9:15pm Lagos — checking IOU month-end reminder…");
      try {
        await postIouMonthEndReminder(client);
      } catch (err) {
        console.error("[iou] Month-end reminder failed:", err);
      }
    },
    { timezone: "Africa/Lagos" },
  );
  console.log("[iou] Scheduled: month-end (last-day) 9:15pm Africa/Lagos.");
}

module.exports = {
  handleIouSummaryCommand,
  handleIouMonthNav,
  handleIouViewEmployee,
  handleIouMarkMonthPaid,
  handleIouMarkEmployeePaid,
  handleIouMarkOrderPaid,
  scheduleIouMonthEndReminder,
};
