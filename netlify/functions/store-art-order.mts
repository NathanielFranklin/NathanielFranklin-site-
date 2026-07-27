import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";

const stripe = new Stripe(process.env.ART_STRIPE_SECRET_KEY as string, {
  apiVersion: "2026-06-24.dahlia",
});

interface FinalizeOrderBody {
  orderId: string;
  paymentIntentId: string;
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: FinalizeOrderBody;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
    });
  }

  const { orderId, paymentIntentId } = body;

  if (!orderId || !paymentIntentId) {
    return new Response(
      JSON.stringify({ error: "orderId and paymentIntentId are required" }),
      { status: 400 }
    );
  }

  const store = getStore("art-orders");
  const order = await store.get(orderId, { type: "json" });

  if (!order) {
    return new Response(JSON.stringify({ error: "Order not found" }), {
      status: 404,
    });
  }

  try {
    // Never trust the client's word that payment succeeded — confirm
    // against Stripe directly before marking the order paid.
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    if (paymentIntent.id !== order.itemPaymentIntentId) {
      return new Response(
        JSON.stringify({ error: "Payment intent does not match this order" }),
        { status: 400 }
      );
    }

    if (paymentIntent.status !== "succeeded") {
      return new Response(
        JSON.stringify({
          error: `Payment not completed yet (status: ${paymentIntent.status})`,
        }),
        { status: 409 }
      );
    }

    const updatedOrder = {
      ...order,
      status: "paid_pending_shipping_quote",
      itemPaidAt: new Date().toISOString(),
    };

    await store.setJSON(orderId, updatedOrder);

    return new Response(JSON.stringify({ order: updatedOrder }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("store-art-order error:", err);
    return new Response(
      JSON.stringify({ error: "Could not finalize order." }),
      { status: 500 }
    );
  }
};
