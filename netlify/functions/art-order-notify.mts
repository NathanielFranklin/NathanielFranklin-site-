import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";

// Single webhook endpoint covering BOTH sale types on the FranklinFab
// Stripe account:
//   - Print Payment Links (prints.html / prints-framed.html)
//       -> fires checkout.session.completed
//       -> client_reference_id already contains the piece names, set by
//          updateCart() in both prints pages
//   - Original artwork (checkout.html -> create-art-order.mts)
//       -> uses PaymentIntents directly, not Checkout Sessions
//       -> fires payment_intent.succeeded
//       -> full order (buyer, shipping, piece, shippingMethod) is pulled
//          from the "art-orders" Blobs store using metadata.order_id,
//          the same record create-art-order.mts already writes
//
// No fulfillment-relevant data has to be re-derived or guessed — both
// handlers just read what the existing checkout flows already captured.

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
    if (event.type === "checkout.session.completed") {
      await handlePrintSale(event.data.object as Stripe.Checkout.Session);
    } else if (event.type === "payment_intent.succeeded") {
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

// Piece name lookup — keys must match the data-id values on the
// .print-card elements in prints.html / prints-framed.html exactly.
// If a new piece is added to either page, add its data-id/name pair here too.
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

async function handlePrintSale(session: Stripe.Checkout.Session) {
  // Payment Links from prints.html/prints-framed.html always set this.
  // If it's missing, this checkout.session.completed event came from
  // something else on the account — ignore it rather than send a blank
  // notification.
  if (!session.client_reference_id) {
    console.error(
      `art-order-notify: checkout.session.completed with no client_reference_id ` +
      `(session ${session.id}) — piece mapping failed, check manually.`
    );
    return;
  }

  // Format built client-side: one or more kebab-case data-id slugs joined
  // by "__", with a trailing "framed"/"unframed" tag — e.g.
  // "gano-elevator__left-behind__framed". client_reference_id only allows
  // alphanumeric/dash/underscore, which is why raw display names (with
  // spaces/commas/parens) never worked — Stripe silently drops those.
  const rawParts = session.client_reference_id.split("__");
  const lastPart = rawParts[rawParts.length - 1];
  const isFramingTag = lastPart === "framed" || lastPart === "unframed";
  const framing = isFramingTag ? lastPart : "unknown finish";
  const slugs = isFramingTag ? rawParts.slice(0, -1) : rawParts;

  const pieceNames = slugs.map((slug) => PIECE_NAMES[slug] || `Unknown piece (${slug})`);
  const pieces = `${pieceNames.join(", ")} (${framing})`;
  const amount = ((session.amount_total ?? 0) / 100).toFixed(2);
  const buyerName = session.customer_details?.name || "unknown";
  const buyerEmail = session.customer_details?.email || "unknown";
  // Stripe moved shipping_details from the top level of the Checkout
  // Session into collected_information.shipping_details as of the
  // 2025-03-31 API update. Check the new location first, fall back to
  // the old one in case this webhook is ever running on an older
  // pinned API version.
  const addr =
    (session as any).collected_information?.shipping_details?.address ||
    (session as any).shipping_details?.address;
  const shipTo = addr
    ? `${addr.line1}${addr.line2 ? ", " + addr.line2 : ""}, ${addr.city}, ${addr.state} ${addr.postal_code}`
    : "no shipping address on file";

  await sendNotification({
    subject: `Print order — $${amount} — ${pieces}`,
    body:
      `New print order.\n\n` +
      `Pieces: ${pieces}\n` +
      `Amount: $${amount}\n` +
      `Buyer: ${buyerName} <${buyerEmail}>\n` +
      `Ship to: ${shipTo}\n\n` +
      `Fulfill from stock or send to print.`,
  });
}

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
    subject: `Original sold — $${amount} — ${order.pieceName}`,
    body:
      `Original artwork sold.\n\n` +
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
