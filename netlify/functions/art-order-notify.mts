import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";

// Webhook endpoint for ORIGINAL ARTWORK sales only (checkout.html ->
// create-art-order.mts -> PaymentIntent -> payment_intent.succeeded).
//
// Print sale notifications (prints.html / prints-framed.html) now live
// entirely in stripe-webhook-prints.mts + lib/send-order-notification.mts
// — this file's Stripe webhook endpoint (ART_STRIPE_WEBHOOK_SECRET) has
// had checkout.session.completed unsubscribed in the Stripe dashboard,
// leaving only payment_intent.succeeded active here. Do not re-subscribe
// this endpoint to checkout.session.completed — that would resurrect the
// duplicate-email bug this cleanup resolved (see chat history circa
// Aug 2026 for the full debugging trail if this ever needs revisiting).
//
// KNOWN OPEN ITEM, not yet addressed: this file's handleOriginalSale()
// below and store-art-order.mts's own sendOrderNotification() call both
// fire on the same successful original-art payment — likely the same
// dual-notifier duplication pattern print sales had, just unconfirmed
// since no original-art test purchase has been run recently. Worth the
// same treatment (pick one, retire the other) next time art sales come
// up — flagged here so it isn't a surprise.

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string);
// No apiVersion pin needed — this file only calls stripe.webhooks.constructEvent(),
// which verifies the signature locally and isn't a versioned API call.

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY as string; // already set — same one powering stays@ confirmations
const NOTIFY_EMAIL = process.env.ORDER_NOTIFY_EMAIL as string; // new — where you want pinged
const NOTIFY_FROM = process.env.ART_NOTIFY_FROM_EMAIL || "art@nathanielfranklin.com"; // dedicated var — SENDGRID_FROM_EMAIL is already claimed by the stays booking confirmation function and would collide

export default async (req: Request, context: Context) => {
  const sig = req.headers.get("stripe-signature");
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      sig as string,
      process.env.ART_STRIPE_WEBHOOK_SECRET as string
    );
  } catch (err) {
    console.error("art-order-notify: signature verification failed:", err);
    return new Response("Invalid signature", { status: 400 });
  }

  try {
    if (event.type === "payment_intent.succeeded") {
      await handleOriginalSale(event.data.object as Stripe.PaymentIntent);
    }
  } catch (err) {
    // Log and still 200 — we don't want Stripe endlessly retrying a
    // notification failure into a broken loop. Worst case you miss one
    // email and have to check the Dashboard for that single order.
    console.error("art-order-notify: handler error:", err);
  }

  return new Response(JSON.stringify({ received: true }), { status: 200 });
};

async function handleOriginalSale(paymentIntent: Stripe.PaymentIntent) {
  const orderId = paymentIntent.metadata?.order_id;
  // Print Payment Link payments also generate a PaymentIntent under the
  // hood and will hit this handler too — they never have order_id set
  // (only create-art-order.mts sets it), so this correctly no-ops for
  // them instead of double-sending a notification.
  if (!orderId) return;

  const store = getStore("art-orders");
  const order = (await store.get(orderId, { type: "json" })) as any;
  if (!order) {
    console.error(`art-order-notify: no blob record for order ${orderId}`);
    return;
  }

  const amount = (order.itemPriceCents / 100).toFixed(2);
  const addr = order.shippingAddress || {};
  const shipTo = `${addr.line1}${addr.line2 ? ", " + addr.line2 : ""}, ${addr.city}, ${addr.state} ${addr.postalCode}`;
  const isParcel = order.shippingMethod === "parcel";

  await sendNotification({
    subject: `[Backup confirmation] Original sold — $${amount} — ${order.pieceName}`,
    body:
      `Original artwork sold.\n\n` +
      `(This is the redundant webhook-based confirmation — you should also ` +
      `receive a separate, fuller order email from art@nathanielfranklin.com ` +
      `for this same sale. Two emails, one order — this exists as a backup ` +
      `in case that one doesn't arrive. A separate scheduled check watches ` +
      `for orders that get stuck instead — see check-stuck-orders.mts.)\n\n` +
      `Piece: ${order.pieceName}\n` +
      `Amount: $${amount}\n` +
      `Buyer: ${order.buyerName} <${order.buyerEmail}>\n` +
      `Ship to: ${shipTo}\n\n` +
      (isParcel
        ? `Ships free, parcel — no freight quote needed. Ready to pack and send.`
        : `Freight/crating quote still needs to go out before shipping — this piece is on the two-charge flow.`),
  });
}

async function sendNotification({ subject, body }: { subject: string; body: string }) {
  if (!SENDGRID_API_KEY || !NOTIFY_EMAIL) {
    console.error(
      "art-order-notify: missing SENDGRID_API_KEY or ORDER_NOTIFY_EMAIL — notification not sent."
    );
    return;
  }

  await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SENDGRID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: NOTIFY_EMAIL }] }],
      from: { email: NOTIFY_FROM, name: "Site Orders" },
      subject,
      content: [{ type: "text/plain", value: body }],
    }),
  });
}
