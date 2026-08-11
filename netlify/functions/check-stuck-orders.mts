/**
 * netlify/functions/check-stuck-orders.mts
 *
 * Scheduled function — runs automatically, not triggered by a request.
 * Catches the one failure mode neither art-order-notify.mts nor
 * store-art-order.mts can catch on their own: a buyer's browser dropping
 * (closed tab, lost connection, crash) in the moment right after Stripe
 * confirms payment but before checkout.html's client-side call to
 * store-art-order.mts completes. When that happens:
 *   - Stripe shows the charge as fully succeeded
 *   - The order record in the "art-orders" Blobs store never advances
 *     past "awaiting_payment"
 *   - The buyer never gets their confirmation email
 *   - You never get the primary "New art sale" alert
 *   - Money moved, but nothing else about the sale happened
 *
 * This runs on a delay (checks orders older than STUCK_THRESHOLD_MINUTES)
 * specifically so it never fires on a normal sale that's still mid-flight —
 * store-art-order.mts's client-side round-trip typically completes in
 * well under a minute; 15 minutes is a wide safety margin, not a tight one.
 *
 * SETUP REQUIRED (one-time, Netlify dashboard or via netlify.toml):
 *   This file's `config.schedule` export (below) is Netlify's supported
 *   way to register a scheduled function — no separate dashboard step
 *   should be needed beyond deploying this file, but confirm it shows
 *   up under Site -> Functions -> check-stuck-orders with a "Scheduled"
 *   badge after your first deploy. If it doesn't, add to netlify.toml:
 *     [functions."check-stuck-orders"]
 *       schedule = "*\/15 * * * *"
 *
 * Required env vars (all already in use elsewhere):
 *   SENDGRID_API_KEY
 *   ORDER_NOTIFY_EMAIL
 *   ART_NOTIFY_FROM_EMAIL (optional, defaults to art@nathanielfranklin.com)
 */

import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

const STUCK_THRESHOLD_MINUTES = 15;

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY as string;
const NOTIFY_EMAIL = process.env.ORDER_NOTIFY_EMAIL as string;
const NOTIFY_FROM = process.env.ART_NOTIFY_FROM_EMAIL || "art@nathanielfranklin.com";

export const config: Config = {
  schedule: "*/15 * * * *", // every 15 minutes
};

export default async () => {
  const store = getStore("art-orders");

  let keys: string[];
  try {
    const list = await store.list();
    keys = list.blobs.map((b) => b.key);
  } catch (err) {
    console.error("check-stuck-orders: failed to list orders:", err);
    return new Response("ok", { status: 200 });
  }

  const cutoff = Date.now() - STUCK_THRESHOLD_MINUTES * 60 * 1000;
  const stuckOrders: any[] = [];

  for (const key of keys) {
    let order: any;
    try {
      order = await store.get(key, { type: "json" });
    } catch (err) {
      console.error(`check-stuck-orders: failed to read order ${key}:`, err);
      continue;
    }
    if (!order) continue;

    if (order.status !== "awaiting_payment") continue;

    const createdAt = new Date(order.createdAt).getTime();
    if (Number.isNaN(createdAt) || createdAt > cutoff) continue; // not old enough yet — skip, don't false-positive

    stuckOrders.push(order);
  }

  if (stuckOrders.length > 0) {
    console.error(
      `check-stuck-orders: found ${stuckOrders.length} order(s) stuck at awaiting_payment past ${STUCK_THRESHOLD_MINUTES} min.`
    );
    await sendStuckOrderAlert(stuckOrders);
  }

  return new Response("ok", { status: 200 });
};

async function sendStuckOrderAlert(orders: any[]) {
  if (!SENDGRID_API_KEY || !NOTIFY_EMAIL) {
    console.error("check-stuck-orders: missing SENDGRID_API_KEY or ORDER_NOTIFY_EMAIL — alert not sent.");
    return;
  }

  const body =
    `${orders.length} order(s) have been sitting at "awaiting_payment" for over ` +
    `${STUCK_THRESHOLD_MINUTES} minutes. This usually means the buyer's browser ` +
    `dropped right after paying, before the order could finalize — check Stripe ` +
    `directly to see if these charges actually succeeded. If they did, the buyer ` +
    `paid but never got a confirmation and you never got the normal sale alert.\n\n` +
    orders
      .map(
        (o) =>
          `Order ${o.orderId}\n` +
          `  Piece: ${o.pieceName || "unknown"}\n` +
          `  Buyer: ${o.buyerName || "unknown"} <${o.buyerEmail || "unknown"}>\n` +
          `  Amount: $${((o.itemPriceCents || 0) / 100).toFixed(2)}\n` +
          `  Created: ${o.createdAt}\n` +
          `  PaymentIntent: ${o.itemPaymentIntentId || "none on record"}\n`
      )
      .join("\n") +
    `\nCheck each PaymentIntent ID directly in Stripe to confirm payment status ` +
    `before assuming anything — this alert only means the order record didn't ` +
    `advance, not that money definitely moved.`;

  await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SENDGRID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: NOTIFY_EMAIL }] }],
      from: { email: NOTIFY_FROM, name: "Site Orders" },
      subject: `\u26A0\uFE0F ACTION NEEDED — ${orders.length} art order(s) may be stuck`,
      content: [{ type: "text/plain", value: body }],
    }),
  });
}
