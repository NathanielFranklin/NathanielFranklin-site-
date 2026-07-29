/**
 * netlify/functions/stripe-webhook-prints.mts
 *
 * Listens for Stripe's `checkout.session.completed` event on the print
 * order Payment Links (FranklinFab account — same account as original art).
 *
 * WHY THIS FILE HAS TO EXIST: Payment Links checkout has no server-side
 * touchpoint you control the way create-art-order.mts / store-art-order.mts
 * do for original art. A webhook is the only reliable way to know a print
 * order happened at all, and it's what finally surfaces `client_reference_id`
 * (the encoded print name(s)) — which lives on the Checkout Session object,
 * not the Payment/Charge object, which is why it wasn't visible in the
 * Stripe Payments dashboard before.
 *
 * SETUP REQUIRED (one-time, in the Stripe dashboard, FranklinFab account):
 *   1. Developers -> Webhooks -> Add endpoint
 *   2. Endpoint URL: https://nathanielfranklin.com/.netlify/functions/stripe-webhook-prints
 *   3. Events to send: checkout.session.completed
 *   4. Copy the "Signing secret" (starts with whsec_) into Netlify env var
 *      STRIPE_WEBHOOK_SECRET_PRINTS
 *
 * Required env vars:
 *   ART_STRIPE_SECRET_KEY          (same FranklinFab key already in use)
 *   STRIPE_WEBHOOK_SECRET_PRINTS   (new — from the webhook setup above)
 *   SENDGRID_API_KEY               (already in use)
 *
 * ASSUMPTION FLAG: I don't know prints.html's exact encoding of
 * `client_reference_id` (comma-separated names? JSON? one print vs many?).
 * Rather than guess a parser that could silently mis-split real order data,
 * this passes the raw string through as-is in both emails — it was already
 * meant to be a human-readable reference, so this stays robust regardless
 * of the exact format. If you'd like structured parsing instead (e.g. a
 * proper item list with per-print pricing), send me the prints.html cart
 * code that builds this field and I'll tighten this up.
 */

import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { sendOrderNotification } from "./lib/send-order-notification.mts";

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

export default async (req: Request, _ctx: Context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const signature = req.headers.get("stripe-signature");
  const rawBody = await req.text();

  if (!signature) {
    return new Response("Missing Stripe signature", { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET_PRINTS as string
    );
  } catch (err) {
    console.error("stripe-webhook-prints: signature verification failed:", err);
    return new Response("Invalid signature", { status: 400 });
  }

  // Only act on the one event type we registered for — ignore everything else
  // gracefully in case the endpoint is ever subscribed to more events later.
  if (event.type !== "checkout.session.completed") {
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  const buyerEmail = session.customer_details?.email || "";
  const buyerName = session.customer_details?.name || "Customer";
  const amount = (session.amount_total ?? 0) / 100;
  const currency = session.currency || "usd";

  // Raw reference string — see ASSUMPTION FLAG above. Falls back to a
  // generic label if a session somehow comes through without it, so the
  // seller alert still fires rather than silently failing.
  const printsDescription = session.client_reference_id || "Print order (no reference id on session)";

  try {
    await sendOrderNotification({
      orderType: "print",
      orderId: session.id,
      buyerName,
      buyerEmail,
      items: [{ name: printsDescription }],
      amount,
      currency,
      shippingNote:
        "Unframed editions ship direct. Framed editions are artist framed at Prairie Punk Gallery with floating frame, varnished and signed.",
    });
  } catch (notifyErr) {
    // Never fail the webhook response over a notification error — Stripe
    // will retry the webhook itself if we return a non-200, which would
    // just resend duplicate emails without fixing anything.
    console.error("stripe-webhook-prints: notification failed:", notifyErr);
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
