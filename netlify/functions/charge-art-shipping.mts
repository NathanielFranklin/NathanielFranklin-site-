import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

interface ChargeShippingBody {
  orderId: string;
  shippingQuoteCents: number;
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const adminSecret = req.headers.get("x-admin-secret");
  if (!adminSecret || adminSecret !== process.env.ART_ADMIN_SECRET) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
    });
  }

  let body: ChargeShippingBody;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
    });
  }

  const { orderId, shippingQuoteCents } = body;

  if (!orderId || !shippingQuoteCents || shippingQuoteCents <= 0) {
    return new Response(
      JSON.stringify({ error: "orderId and a positive shippingQuoteCents are required" }),
      { status: 400 }
    );
  }

  const store = getStore("art-orders");
  const order: any = await store.get(orderId, { type: "json" });

  if (!order) {
    return new Response(JSON.stringify({ error: "Order not found" }), {
      status: 404,
    });
  }

  if (order.status !== "paid_pending_shipping_quote" && order.status !== "shipping_quoted") {
    return new Response(
      JSON.stringify({
        error: `Order isn't ready for a shipping charge (current status: ${order.status})`,
      }),
      { status: 409 }
    );
  }

  try {
    // Pull the payment method actually used on the item charge, so the
    // freight charge runs on the same card without asking the buyer again.
    const itemPaymentIntent = await stripe.paymentIntents.retrieve(
      order.itemPaymentIntentId
    );
    const paymentMethodId = itemPaymentIntent.payment_method as string;

    if (!paymentMethodId) {
      return new Response(
        JSON.stringify({ error: "No saved payment method found on this order." }),
        { status: 422 }
      );
    }

    const shippingPaymentIntent = await stripe.paymentIntents.create({
      amount: shippingQuoteCents,
      currency: "usd",
      customer: order.stripeCustomerId,
      payment_method: paymentMethodId,
      off_session: true,
      confirm: true,
      description: `Crating and freight — ${order.pieceName}`,
      metadata: {
        order_id: orderId,
        piece_id: order.pieceId,
        charge_type: "shipping",
      },
    });

    const updatedOrder = {
      ...order,
      status: "shipping_charged",
      shippingQuoteCents,
      shippingPaymentIntentId: shippingPaymentIntent.id,
      shippingChargedAt: new Date().toISOString(),
    };

    await store.setJSON(orderId, updatedOrder);

    return new Response(JSON.stringify({ order: updatedOrder }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    // Off-session charges can be declined or require the buyer to
    // re-authenticate (e.g. 3D Secure). Record that instead of failing silently,
    // so you know to reach out to the buyer directly.
    if (err.code === "authentication_required" || err.type === "StripeCardError") {
      const updatedOrder = {
        ...order,
        status: "shipping_charge_failed",
        shippingQuoteCents,
        shippingChargeError: err.message,
      };
      await store.setJSON(orderId, updatedOrder);

      return new Response(
        JSON.stringify({
          error: "Card declined or needs buyer re-authentication. Reach out to them directly to complete the charge.",
          detail: err.message,
        }),
        { status: 402 }
      );
    }

    console.error("charge-art-shipping error:", err);
    return new Response(
      JSON.stringify({ error: "Could not process the shipping charge." }),
      { status: 500 }
    );
  }
};
