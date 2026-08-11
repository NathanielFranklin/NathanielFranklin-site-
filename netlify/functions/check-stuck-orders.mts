/**
 * netlify/functions/check-stuck-orders.mts
 *
 * Scheduled function — runs automatically, not triggered by a request.
 * Checks every order sitting at status "awaiting_payment" against its
 * REAL Stripe PaymentIntent status, then does one of two different things
 * depending on what actually happened:
 *
 * CASE 1 — PaymentIntent.status === "succeeded":
 *   Buyer paid, but store-art-order.mts never ran to finalize the order
 *   (browser dropped right after paying). Money moved, nothing else did.
 *   -> Seller alert only, at SELLER_ALERT_THRESHOLD_MINUTES (15 min).
 *   This case never emails the buyer — they already paid, a "you forgot
 *   something" nudge would be a very wrong thing to send them.
 *
 * CASE 2 — PaymentIntent.status is anything else (requires_payment_method,
 * requires_confirmation, canceled, etc.):
 *   Buyer genuinely never completed payment — a real abandoned cart.
 *   -> Buyer recovery emails at RECOVERY_1H_MINUTES and
 *      RECOVERY_24H_MINUTES, tracked on the order record so each nudge
 *      only ever sends once per order.
 *
 * These thresholds are wide on purpose to avoid false positives / spamming
 * a buyer who's just mid-decision — verified against standard e-commerce
 * recovery-email practice (first touch ~1hr, second ~24hr; skipping a
 * third touch here since this is a considered, often high-dollar purchase,
 * not an impulse buy — fewer, better-timed touches over an aggressive
 * sequence).
 *
 * KNOWN LIMITATION, flagging honestly: this doesn't check whether the
 * piece has sold to someone else in the meantime before sending a
 * recovery email. With only a handful of live-inventory originals, worth
 * a manual glance at live inventory if a recovery email goes out on a
 * piece you know moved fast through another channel.
 *
 * SETUP REQUIRED (one-time, Netlify dashboard or via netlify.toml):
 *   This file's `config.schedule` export (below) is Netlify's supported
 *   way to register a scheduled function. Confirm it shows up under
 *   Site -> Functions -> check-stuck-orders with a "Scheduled" badge
 *   after your first deploy. If it doesn't, add to netlify.toml:
 *     [functions."check-stuck-orders"]
 *       schedule = "*\/15 * * * *"
 *
 * Required env vars (all already in use elsewhere):
 *   ART_STRIPE_SECRET_KEY
 *   SENDGRID_API_KEY
 *   ORDER_NOTIFY_EMAIL
 *   ART_NOTIFY_FROM_EMAIL (optional, defaults to art@nathanielfranklin.com)
 */

import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import Stripe from "stripe";

const SELLER_ALERT_THRESHOLD_MINUTES = 15;
const RECOVERY_1H_MINUTES = 60;
const RECOVERY_24H_MINUTES = 60 * 24;

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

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

  const now = Date.now();
  const trulyStuckOrders: any[] = []; // Case 1: paid, never finalized

  for (const key of keys) {
    let order: any;
    try {
      order = await store.get(key, { type: "json" });
    } catch (err) {
      console.error(`check-stuck-orders: failed to read order ${key}:`, err);
      continue;
    }
    if (!order || order.status !== "awaiting_payment") continue;

    const createdAt = new Date(order.createdAt).getTime();
    if (Number.isNaN(createdAt)) continue;
    const ageMinutes = (now - createdAt) / 60000;
    if (ageMinutes < SELLER_ALERT_THRESHOLD_MINUTES) continue; // too fresh either way — skip

    // Check what actually happened with the payment before deciding which case this is.
    let piStatus: string;
    try {
      const pi = await stripe.paymentIntents.retrieve(order.itemPaymentIntentId);
      piStatus = pi.status;
    } catch (err) {
      console.error(`check-stuck-orders: failed to retrieve PaymentIntent for order ${order.orderId}:`, err);
      continue;
    }

    if (piStatus === "succeeded") {
      // CASE 1 — paid, never finalized. Seller alert only, never a buyer email.
      trulyStuckOrders.push(order);
      continue;
    }

    // CASE 2 — genuinely never paid. Buyer recovery nudges, tracked so each only fires once.
    let updated = false;

    if (ageMinutes >= RECOVERY_1H_MINUTES && !order.recovery1hSentAt) {
      await sendRecoveryEmail(order, "1h");
      order.recovery1hSentAt = new Date().toISOString();
      updated = true;
    }

    if (ageMinutes >= RECOVERY_24H_MINUTES && !order.recovery24hSentAt) {
      await sendRecoveryEmail(order, "24h");
      order.recovery24hSentAt = new Date().toISOString();
      updated = true;
    }

    if (updated) {
      try {
        await store.setJSON(order.orderId, order);
      } catch (err) {
        console.error(`check-stuck-orders: failed to save recovery-sent flag for order ${order.orderId}:`, err);
      }
    }
  }

  if (trulyStuckOrders.length > 0) {
    console.error(
      `check-stuck-orders: found ${trulyStuckOrders.length} order(s) paid but never finalized.`
    );
    await sendStuckOrderAlert(trulyStuckOrders);
  }

  return new Response("ok", { status: 200 });
};

async function sendRecoveryEmail(order: any, stage: "1h" | "24h") {
  if (!SENDGRID_API_KEY) {
    console.error("check-stuck-orders: missing SENDGRID_API_KEY — recovery email not sent.");
    return;
  }
  if (!order.buyerEmail) {
    console.error(`check-stuck-orders: order ${order.orderId} has no buyerEmail — recovery email not sent.`);
    return;
  }

  const amount = ((order.itemPriceCents || 0) / 100).toFixed(0);
  const firstName = (order.buyerName || "").split(" ")[0] || "there";

  const subject =
    stage === "1h"
      ? `${order.pieceName} is still available`
      : `Last call — ${order.pieceName}`;

  const body =
    stage === "1h"
      ? `Hi ${firstName},\n\n` +
        `Looks like you didn't finish checking out for "${order.pieceName}" ` +
        `($${amount}). It's still available, and your details are saved — ` +
        `just head back to nathanielfranklin.com/art.html to pick up where ` +
        `you left off.\n\n` +
        `Questions about the piece, shipping, or anything else? Just reply to ` +
        `this email — happy to help.\n\n` +
        `— Nathaniel`
      : `Hi ${firstName},\n\n` +
        `Wanted to check in one more time — "${order.pieceName}" ($${amount}) ` +
        `is still available, but original pieces don't stay listed forever. ` +
        `If you're still interested, you can pick up where you left off at ` +
        `nathanielfranklin.com/art.html.\n\n` +
        `If the timing's just not right, no worries at all — and if you had ` +
        `any questions that held you up, I'm happy to answer them directly. ` +
        `Just reply to this email.\n\n` +
        `— Nathaniel`;

  await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SENDGRID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: order.buyerEmail, name: order.buyerName || undefined }] }],
      from: { email: "art@nathanielfranklin.com", name: "Nathaniel Franklin · Original Art" },
      reply_to: { email: "art@nathanielfranklin.com", name: "Nathaniel Franklin · Original Art" },
      subject,
      content: [{ type: "text/plain", value: body }],
    }),
  });
}

async function sendStuckOrderAlert(orders: any[]) {
  if (!SENDGRID_API_KEY || !NOTIFY_EMAIL) {
    console.error("check-stuck-orders: missing SENDGRID_API_KEY or ORDER_NOTIFY_EMAIL — alert not sent.");
    return;
  }

  const body =
    `${orders.length} order(s) show a SUCCEEDED Stripe payment but never advanced ` +
    `past "awaiting_payment" in our records — the buyer paid, but the order never ` +
    `finalized (browser likely dropped right after paying). They probably never got ` +
    `a confirmation email either.\n\n` +
    orders
      .map(
        (o) =>
          `Order ${o.orderId}\n` +
          `  Piece: ${o.pieceName || "unknown"}\n` +
          `  Buyer: ${o.buyerName || "unknown"} <${o.buyerEmail || "unknown"}>\n` +
          `  Amount: $${((o.itemPriceCents || 0) / 100).toFixed(2)}\n` +
          `  Created: ${o.createdAt}\n` +
          `  PaymentIntent: ${o.itemPaymentIntentId || "none on record"} (confirmed succeeded)\n`
      )
      .join("\n") +
    `\nThese are confirmed paid via Stripe — follow up with the buyer directly ` +
    `and update the order status manually.`;

  await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SENDGRID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: NOTIFY_EMAIL }] }],
      from: { email: NOTIFY_FROM, name: "Site Orders" },
      subject: `\u26A0\uFE0F ACTION NEEDED — ${orders.length} paid art order(s) never finalized`,
      content: [{ type: "text/plain", value: body }],
    }),
  });
}
