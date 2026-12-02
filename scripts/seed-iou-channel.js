"use strict";

/**
 * Seeds (or removes) an IOU channel directly in the local DB — deliberately
 * not a runtime Slack command: which channel(s) treat every order as
 * staff-credit-to-be-repaid-via-payroll is a one-time setup decision, not
 * something to toggle casually. This is the only channel-exemption
 * mechanism in the bot — there's no separate "no-payment channel" concept.
 *
 * Every order confirmed in a seeded channel is tagged order.isIou (skips
 * payment verification and OTP entirely, and can always be confirmed) and
 * recorded in the `ious` table, attributed to whoever's phone number placed it.
 *
 * Usage:
 *   npm run seed-iou-channel -- add <channelId> ["channel name"]
 *   npm run seed-iou-channel -- remove <channelId>
 *   npm run seed-iou-channel -- list
 *
 * Find a channel's ID in Slack via its channel details ("Copy channel ID"),
 * or from the URL when viewing it in a browser (.../C0123456789).
 */

const {
  setIouChannel,
  removeIouChannel,
  getAllIouChannels,
} = require("../src/data/db");

function usageAndExit() {
  console.error(
    "Usage:\n" +
      "  npm run seed-iou-channel -- add <channelId> [\"channel name\"]\n" +
      "  npm run seed-iou-channel -- remove <channelId>\n" +
      "  npm run seed-iou-channel -- list",
  );
  process.exit(1);
}

function main() {
  const [action, channelId, ...rest] = process.argv.slice(2);

  if (action === "list") {
    const all = getAllIouChannels();
    if (all.length === 0) {
      console.log("No IOU channels configured.");
      return;
    }
    for (const row of all) {
      console.log(
        `${row.channel_id}${row.channel_name ? `  (#${row.channel_name})` : ""}  — set by ${row.set_by || "unknown"}`,
      );
    }
    return;
  }

  if (!channelId || !/^[CDG][A-Z0-9]+$/i.test(channelId)) {
    console.error(`⚠️  "${channelId || ""}" doesn't look like a Slack channel ID (expected something like C0123456789).\n`);
    usageAndExit();
  }

  if (action === "add") {
    const channelName = rest.join(" ").trim() || null;
    setIouChannel(channelId, channelName, "seed-script");
    console.log(
      `✅ ${channelId}${channelName ? ` (#${channelName})` : ""} is now an IOU channel.`,
    );
    return;
  }

  if (action === "remove") {
    const removed = removeIouChannel(channelId);
    console.log(
      removed
        ? `✅ ${channelId} is no longer an IOU channel.`
        : `${channelId} wasn't marked as an IOU channel.`,
    );
    return;
  }

  usageAndExit();
}

main();
