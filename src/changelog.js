"use strict";

// Add a new entry at the TOP whenever a new version is deployed.
// version must be a semver string; notes is an array of short bullet strings.
const CHANGELOG = [
  {
    version: "1.31.4",
    notes: [
      "/receipt-lookup's results table no longer cuts off long references or names with \"…\" — columns now size to fit the longest value on the page, so the on-screen table and whatever you copy from it are always the same, complete text",
    ],
  },
  {
    version: "1.31.3",
    notes: [
      "/receipt-lookup's results table is now wider (less truncated ref/payer text), includes an Allocated Amount column, and Paid At now shows the time as well as the date",
    ],
  },
  {
    version: "1.31.2",
    notes: [
      "Fixed /receipt-lookup results silently failing to post — now shows a plain table (20 rows at a time) with Prev/Next buttons instead of the table format Slack was rejecting",
    ],
  },
  {
    version: "1.31.1",
    notes: [
      "/receipt-lookup now accepts any one of reference, payer name, or amount on its own (previously name and amount had to be given together) and shows every match as a single scrollable, sortable table instead of one receipt at a time",
    ],
  },
  {
    version: "1.31.0",
    notes: [
      "More orders are now read by the AI instead of the older backup parser, so fewer wrong addresses (e.g. \"Delivery fee\" no longer read as the address \"fee\") and fewer wrong totals on Review Order",
    ],
  },
  {
    version: "1.30.0",
    notes: [
      "New /receipt-lookup command (managers) — look up a payment receipt by transaction reference or payer name/amount, see its status and allocation detail, and if it's already been used, see exactly which order (including terminal/POS orders) it was matched to",
    ],
  },
  {
    version: "1.29.0",
    notes: [
      "Fewer wrong products on Review Order: an exact product name now wins over a similar one at the same price (e.g. \"Super Jollof Rice\" no longer becomes Super Fried Rice, \"Buttermilk Pancake\" no longer becomes the one with sausages)",
      "Items written with a size the product doesn't have (e.g. \"Jumbo jollof rice pack\") are now matched instead of showing as unmatched",
      "The AI parser now knows the common shorthands staff corrections showed it getting wrong — zobo, pinger, classic/plain banana, quadri choc, oreos, carrot, white choc, eco jollof and more — and tells breads from cakes by size and price",
      "Zobo is now always read as Fruity Zobo, pinger as Pineapple x Ginger Juice, and any coconut/banana waffle wording as Banana x coconut waffles",
    ],
  },
  {
    version: "1.28.1",
    notes: [
      "Price check and payment verification calls to Zupa now automatically retry a couple of times on a gateway timeout/error (504/503/502) before showing a failure — fewer spurious \"Price check failed (HTTP 504)\" warnings on Review Order",
    ],
  },
  {
    version: "1.28.0",
    notes: [
      "A manager authorising a payment OTP override remotely (from the DM notification) now pushes the order immediately — no more waiting on the CSR to also click Confirm",
      "When one payment is split across several orders (Link Payment From Another Order), confirming or OTP-authorising any one of them now auto-pushes the rest too, instead of requiring a separate Confirm click on each",
    ],
  },
  {
    version: "1.27.2",
    notes: [
      "Fixed Review Order showing a normal, ready-looking Confirm & Push button when a payment check had failed with an error — it now offers Refetch Payment / Adjust Amount / Try Different Name / Request OTP, same as when no payment is found at all, instead of leaving Reject as the only way out",
    ],
  },
  {
    version: "1.27.1",
    notes: [
      "/cities now shows a zone's full detail (fee, branch, type, surge fee if any) when you select it from the search results",
    ],
  },
  {
    version: "1.27.0",
    notes: [
      "Added /loyalty-balance <phone number> to check a customer's loyalty points balance and redeemable value",
      "Added /coupon-info <code> to check a coupon code's validity and discount",
    ],
  },
  {
    version: "1.26.0",
    notes: [
      "Added IOU support: staff can buy on credit through a dedicated channel, repaid from payroll at month end. Run /iou-summary to see each month's overview, per-person totals, and order-level detail, with Mark Paid at every level",
    ],
  },
  {
    version: "1.25.1",
    notes: [
      "Fixed the flash delivery discount (₦6,000 off delivery on carts over ₦10,000) not applying when picking a zone from the zone picker, or when modifying a confirmed order's zone — it now always applies automatically wherever a delivery fee is set, and payment verification uses the discounted total",
    ],
  },
  {
    version: "1.25.0",
    notes: [
      "Adjust Amount now allows matching a payment of any amount above the order/top-up total (previously capped at ±₦1,000) — reducing the search amount below the total is still capped at ₦1,000",
      "Added support for exempting a dedicated channel from payment verification and OTP entirely — every order parsed there can always be confirmed (set up once per channel, it's not a day-to-day toggle)",
    ],
  },
  {
    version: "1.24.0",
    notes: [
      "Orders placed via the storefront or WhatsApp (not through this bot) now post automatically to a dedicated channel as they come in, so staff can see every order regardless of where it was placed",
    ],
  },
  {
    version: "1.23.0",
    notes: [
      "One payment covering more than one order is now supported: mark an order as possibly shared when its payment doesn't match alone, then link it to another order to search for one payment covering both (or more) combined — any name/amount correction already staged on the order is applied automatically",
      "Fixed Link Payment and Mark Complete showing \"order not found\" for orders confirmed from a mention posted inside an existing long-running thread",
      "Fixed a payment-matching accuracy issue where two unrelated transfers from the same stranger could incorrectly verify someone else's order just because their total happened to add up",
    ],
  },
  {
    version: "1.22.6",
    notes: [
      "Adjust Amount and Try Different Name (on both the main order and order-modification payment screens) now have a Save option — tick it to stage that correction without searching yet, so a wrong name and a wrong amount can be fixed together on the next search",
    ],
  },
  {
    version: "1.22.5",
    notes: [
      "Editing a message that tags the bot now reparses the corrected order and replies again, instead of being silently ignored",
    ],
  },
  {
    version: "1.22.4",
    notes: [
      "Fixed order parsing when the AI provider wraps extracted details inside an order field",
    ],
  },
  {
    version: "1.22.3",
    notes: [
      "Claude order parsing can now use an OpenRouter API key, while direct Anthropic API access remains available",
    ],
  },
  {
    version: "1.22.2",
    notes: [
      "Fixed: the automatic 9pm Restaurant Order Daily Summary now posts to the same channel(s) as the Daily Operations Report instead of silently skipping when no notify channel was configured",
    ],
  },
  {
    version: "1.22.1",
    notes: [
      "Fixed: selecting Pickup Abuja now shows and sends Abuja as the pickup branch instead of Lekki",
    ],
  },
  {
    version: "1.22.0",
    notes: [
      "Requests to Zupa now identify which branch they're coming from — resolved from the order's own branch, or the acting CSR's assigned branch (/set-branch) when there's no order in scope",
    ],
  },
  {
    version: "1.21.0",
    notes: [
      "Added a Restaurant Order Daily Summary (terminal/POS sales, broken down by staff) — posts automatically at 9pm alongside the existing Daily Operations Report, and /daily-summary now accepts an optional source: /daily-summary restaurant for terminal orders, /daily-summary main (default) for the usual online-order report",
    ],
  },
  {
    version: "1.20.0",
    notes: [
      "Added per-user branch scoping — /set-branch (app managers only) assigns a Slack user to a branch (lekki/opebi/abuja), and from then on that user's order parsing, modifications, and /cities search only consider delivery zones in their branch",
    ],
  },
  {
    version: "1.19.1",
    notes: [
      "Fixed the 9pm Daily Operations Report not posting on days with unconfirmed payments, and the Sunday Weekly Report failing when the unconfirmed-payments list was long",
    ],
  },
  {
    version: "1.19.0",
    notes: [
      "Added AI recharge reminders for both OpenAI and Claude — the bot now DMs app managers when either 30-day top-up is due soon or has expired; run /mark-recharged openai or /mark-recharged claude after topping up, or /subscription-status to check either countdown",
    ],
  },
  {
    version: "1.18.0",
    notes: [
      "Added Claude as an alternate AI engine for order parsing/modification — switch via the AI_PROVIDER env var (openai or claude), no code changes needed",
    ],
  },
  {
    version: "1.17.1",
    notes: [
      'Fixed "This report has expired" error on the daily report\'s Unconfirmed Payment button — it now reloads the data fresh instead of relying on an in-memory cache that a bot restart could wipe',
    ],
  },
  {
    version: "1.17.0",
    notes: [
      'When the "Orders with Unconfirmed Payment" list is posted to the channel, each order now links directly to its main order thread',
    ],
  },
  {
    version: "1.16.0",
    notes: [
      "/daily-summary now shows the count and total amount of orders whose payment hasn't been confirmed yet, alongside the rest of the order summary",
      '"View Orders with Unconfirmed Payment" button added to the daily report — opens a list showing each such order\'s amount, the CSR who posted it, and (for OTP-overridden orders) who authorised the OTP',
      "That list can also be posted to the channel as a message from the same view, for the team to see",
    ],
  },
  {
    version: "1.15.0",
    notes: [
      'Address-change requests in an order\'s thread (e.g. "change address to 27 Olayinka Disu Street, Maryland") now show both the new street address and the matched city in the confirmation card, not just the city',
      "If no city auto-matches the new address, CSRs can pick one from the list via the zone search or the Change City button before applying",
      "The final \"Modification applied\" summary now shows the updated address alongside the city and delivery fee",
    ],
  },
  {
    version: "1.14.0",
    notes: [
      "Change Zone / Change Delivery City now include an address field — changing the delivery city usually means the street address changes too, so both are updated together instead of the address being left stale",
    ],
  },
  {
    version: "1.13.0",
    notes: [
      "Coupon code support — a coupon mentioned in the order message (e.g. \"coupon LEKKIFREE\") is now extracted, shown on the review card, and sent in both payment verification and the order pushed to Zupa",
      "LEKKIFREE is the free-delivery coupon — it only applies to orders delivering within Lekki",
    ],
  },
  {
    version: "1.12.0",
    notes: [
      "OTP authorize button now updates all managers' DM notifications simultaneously — when any manager authorises, every manager's OTP message switches from the Authorize button to the ✅ Authorised badge",
      "Subsequent status updates (⏳ Receipt not yet linked, 🧾 Receipt linked, ✅ Payment complete) are also sent to all managers' messages so the full payment lifecycle is visible to the whole management team",
    ],
  },
  {
    version: "1.11.0",
    notes: [
      "Mark as Complete button added to OTP order confirmation cards — managers can close the receipt linking flow once all receipts are linked or payment was made outside the system (e.g. cash)",
      "Marking complete updates the OTP Slack notification to ✅ Payment complete so managers can track status at a glance",
      "Mark as Complete is restricted to managers only, same as receipt linking",
    ],
  },
  {
    version: "1.10.0",
    notes: [
      "OTP authorize button — managers can approve a payment override directly from the Slack OTP notification without navigating back to the order thread",
      "OTP message status tracking — the OTP notification updates live: shows who authorised, then ⏳ Receipt not yet linked after order is pushed, then 🧾 Receipt linked after a receipt is matched",
      "Thread link in OTP notification — the OTP message includes a direct link back to the order thread (slackThreadLink field sent to Zupa)",
      "Receipt linking restricted to managers — only authorised managers can open the Link Payment Receipt modal on confirmation cards",
    ],
  },
  {
    version: "1.9.0",
    notes: [
      'OTP receipt linking — OTP-confirmed orders now show a "🧾 Link Payment Receipt" button on the confirmation card',
      "Managers can search for a pending receipt by transaction reference or by payer name and amount",
      'After linking, the receipt is shown on the confirmation card and a "Link Another Receipt" button appears for split-payment situations',
      "Receipts are locked via confirm-match so the same receipt cannot be linked to two orders",
    ],
  },
  {
    version: "1.8.1",
    notes: [
      "Combined payment matching — orders paid in two transfers are now detected and both refs sent to Zupa",
      'Amount adjustment — "Adjust Amount" button lets CSRs enter ±difference (max ±₦1,000) when the customer paid slightly more or less than the order total',
      "CSR initials — /set-initial BB Bimbo maps a hashtag initial to a name; the poster is identified from the message and shown on review and confirmation cards",
      "/available command — shows live stock quantities per branch for all products, searchable by name, category, or size",
      "Delivery city change option added to order modifications",
      "Payment verification now required for modifications that increase the order total (difference only)",
    ],
  },
  {
    version: "1.7.0",
    notes: [
      "Pending orders now survive bot restarts — review messages are automatically restored on startup",
      "Restart notification now shows a changelog whenever the bot is updated to a new version",
    ],
  },
  {
    version: "1.6.0",
    notes: [
      "End-of-day summary posts to every channel at 9pm Lagos time with cross-channel user stats",
      "/daily-summary command added for on-demand channel-wide summaries",
      "Bot restart posts a warning so the team knows pending orders may be affected",
    ],
  },
  {
    version: "1.5.0",
    notes: [
      "Pickup location option added to the zone picker modal",
      'AI parser now prevents product substitution (e.g. "fried rice" is never swapped for "jollof rice")',
    ],
  },
  {
    version: "1.4.0",
    notes: [
      "Order confirmation replaced with a full receipt showing all items, totals, customer, and fulfillment details",
      "Unique client reference (GT-YYYYMMDD-XXXXXX) generated for every order and passed to Zupa",
    ],
  },
  {
    version: "1.3.0",
    notes: [
      "Delivery date calendar picker added to the review message — set or change date inline without editing the original text",
    ],
  },
  {
    version: "1.2.0",
    notes: [
      "Mod review now shows matched products as prominent text instead of hiding them inside dropdowns",
      '"Search all products" button added to both add and remove flows in modification review',
    ],
  },
];

const CURRENT_VERSION = CHANGELOG[0].version;

// Returns changelog entries for versions NEWER than `fromVersion`, oldest-first.
// If fromVersion is null/undefined, returns all entries oldest-first (first deploy).
function getChangesSince(fromVersion) {
  if (!fromVersion) return [...CHANGELOG].reverse();
  const fromIdx = CHANGELOG.findIndex((e) => e.version === fromVersion);
  // fromIdx === -1 means unknown version (e.g. pre-changelog deploy) → return all
  // fromIdx === 0 means already on latest → nothing to show
  if (fromIdx === 0) return [];
  const cutoff = fromIdx === -1 ? CHANGELOG.length : fromIdx;
  return CHANGELOG.slice(0, cutoff).reverse();
}

module.exports = { CHANGELOG, CURRENT_VERSION, getChangesSince };
