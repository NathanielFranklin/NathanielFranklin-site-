import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";
import { ART_CATALOG } from "./art-catalog.mts";

// Separate Stripe account for art sales (FranklinFab LLC), distinct from
// the stays booking system's Stripe account. Set this in Netlify env vars.
const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

interface CreateArtOrderBody {
  pieceId: string;
  buyerName: string;
  buyerEmail: string;
  shippingAddress: {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    postalCode: string;
    country: string; // ISO 2-letter, default "US"
  };
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: CreateArtOrderBody;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
    });
  }

  const { pieceId, buyerName, buyerEmail, shippingAddress } = body;

  if (!pieceId || !buyerEmail || !shippingAddress) {
    return new Response(
      JSON.stringify({ error: "Missing required order fields" }),
      { status: 400 }
    );
  }

  // Price, name, dimensions, and shipping tier all come from the catalog,
  // never from the request — a tampered client can't set its own price.
  const piece = ART_CATALOG[pieceId];
  if (!piece) {
    return new Response(
      JSON.stringify({ error: "That piece isn't available for checkout." }),
      { status: 404 }
    );
  }
  const { pieceName, priceCents: itemPriceCents, dimensions, shippingMethod } = piece;

  try {
    // Reuse an existing Stripe customer for this email if one exists,
    // otherwise create one — needed so the saved card can be charged
    // again later for the freight quote, off-session.
    const existing = await stripe.customers.list({ email: buyerEmail, limit: 1 });
    const customer =
      existing.data[0] ??
      (await stripe.customers.create({
        email: buyerEmail,
        name: buyerName,
        shipping: {
          name: buyerName,
          address: {
            line1: shippingAddress.line1,
            line2: shippingAddress.line2,
            city: shippingAddress.city,
            state: shippingAddress.state,
            postal_code: shippingAddress.postalCode,
            country: shippingAddress.country || "US",
          },
        },
      }));

    const orderId = crypto.randomUUID();

    // setup_future_usage saves the payment method so the freight charge
    // can be run later without the buyer re-entering card details —
    // same mechanism as the stays split-payment second charge.
    const paymentIntent = await stripe.paymentIntents.create({
      amount: itemPriceCents,
      currency: "usd",
      customer: customer.id,
      setup_future_usage: "off_session",
      metadata: {
        order_id: orderId,
        piece_id: pieceId,
        piece_name: pieceName,
        dimensions: dimensions || "",
        shipping_method: shippingMethod || "unspecified",
      },
      description: `${pieceName} — original artwork`,
    });

    const store = getStore("art-orders");
    await store.setJSON(orderId, {
      orderId,
      pieceId,
      pieceName,
      itemPriceCents,
      buyerName,
      buyerEmail,
      shippingAddress,
      dimensions: dimensions || null,
      shippingMethod: shippingMethod || null,
      stripeCustomerId: customer.id,
      itemPaymentIntentId: paymentIntent.id,
      status: "awaiting_payment", // -> paid_pending_shipping_quote -> shipping_quoted -> shipping_charged
      shippingQuoteCents: null,
      shippingPaymentIntentId: null,
      createdAt: new Date().toISOString(),
    });

    return new Response(
      JSON.stringify({
        orderId,
        clientSecret: paymentIntent.client_secret,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("create-art-order error:", err);
    return new Response(
      JSON.stringify({ error: "Could not create order. Please try again." }),
      { status: 500 }
    );
  }
};
