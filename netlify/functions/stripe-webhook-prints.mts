/**
 * netlify/functions/stripe-webhook-prints.mts
 *
 * Listens for Stripe's `checkout.session.completed` event on the print
 * order Payment Links (FranklinFab account — same account as original art).
 *
 * This is now the SOLE notifier for print sales — art-order-notify.mts's
 * print handler (checkout.session.completed) has been disabled at the
 * Stripe webhook-endpoint level (that endpoint now only receives
 * payment_intent.succeeded, for original art). Do not re-enable both at
 * once — every print sale would send duplicate seller/buyer emails again.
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
 * client_reference_id format, set client-side in prints.html /
 * prints-framed.html: one or more kebab-case print-card data-id values
 * joined by "__", with a trailing "framed"/"unframed" tag — e.g.
 * "gano-elevator__left-behind__framed". client_reference_id only allows
 * alphanumeric/dash/underscore (Stripe silently drops anything else,
 * which is why free-text names never worked here previously).
 *
 * PIECE_NAMES below must stay in sync with the data-id values on both
 * pages' .print-card elements — add new pieces to both places together.
 */

import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { sendOrderNotification, type ShippingAddress } from "./lib/send-order-notification.mts";

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

const PIECE_NAMES: Record<string, string> = {
  "gano-elevator": "Gano Elevator",
  "abilene-purina": "Abilene Purina",
  "international-truck": "International Truck",
  "left-behind": "Left Behind (Blue Shoe)",
  "larkin-general": "Larkin General",
  "phillips-66": 'Phillips 66 Station "Lights On"',
  "general-store-farley": "General Store — Farley",
  "nara-visa": "Nara Visa",
};

function decodePieces(raw: string): { label: string; framing: string } {
  const parts = raw.split("__");
  const last = parts[parts.length - 1];
  const isFramingTag = last === "framed" || last === "unframed";
  const framing = isFramingTag ? last : "unknown finish";
  const slugs = isFramingTag ? parts.slice(0, -1) : parts;
  const names = slugs.map((slug) => PIECE_NAMES[slug] || `Unknown piece (${slug})`);
  return { label: `${names.join(", ")} (${framing})`, framing };
}

function extractShippingAddress(session: Stripe.Checkout.Session): ShippingAddress | undefined {
  // Stripe moved shipping_details from the top level of the Checkout
  // Session into collected_information.shipping_details as of the
  // 2025-03-31 API update. Check the new location first, fall back to
  // the old one in case this ever runs on an older pinned API version.
  const addr =
    (session as any).collected_information?.shipping_details?.address ||
    (session as any).shipping_details?.address;

  if (!addr) return undefined;

  return {
    line1: addr.line1 || "",
    line2: addr.line2 || undefined,
    city: addr.city || "",
    state: addr.state || "",
    postalCode: addr.postal_code || "",
    country: addr.country || undefined,
  };
}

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

  if (!session.client_reference_id) {
    console.error(
      `stripe-webhook-prints: checkout.session.completed with no client_reference_id ` +
      `(session ${session.id}) — piece mapping failed, check manually.`
    );
  }

  const { label: printsDescription, framing } = session.client_reference_id
    ? decodePieces(session.client_reference_id)
    : { label: "Print order (no reference id on session)", framing: "unknown finish" };

  const shippingAddress = extractShippingAddress(session);
  if (!shippingAddress) {
    console.error(`stripe-webhook-prints: no shipping address found on session ${session.id}`);
  }

  try {
    await sendOrderNotification({
      orderType: "print",
      orderId: session.id,
      buyerName,
      buyerEmail,
      items: [{ name: printsDescription }],
      amount,
      currency,
      shippingAddress,
      shippingNote:
        framing === "framed"
          ? "Framed editions are artist framed at Prairie Punk Gallery with a floating frame, varnished and signed."
          : "Unframed editions ship direct from the ranch.",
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
