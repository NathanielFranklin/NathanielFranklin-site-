import type { Context } from "@netlify/functions";
import Stripe from "stripe";
import { getStore } from "@netlify/blobs";
import { sendOrderNotification } from "./lib/send-order-notification.mts";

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

    // Fire buyer confirmation + seller alert right here — this is the one
    // moment we know, Stripe-verified, that money actually moved. Errors
    // here are logged but never block the response: a failed email should
    // never make it look like the payment itself failed.
    //
    // Confirmed against create-art-order.mts: the order object stores
    // itemPriceCents (cents, not dollars) and has no separate currency
    // field — it's hardcoded to "usd" at PaymentIntent creation.
    const itemAmountDollars = order.itemPriceCents / 100;
    try {
      await sendOrderNotification({
        orderType: "art",
        orderId,
        buyerName: order.buyerName,
        buyerEmail: order.buyerEmail,
        items: [{ name: order.pieceName, price: itemAmountDollars }],
        amount: itemAmountDollars,
        currency: "usd",
        shippingAddress: order.shippingAddress,
        shippingNote:
          "Crating and freight are billed separately. We'll confirm the exact cost with you by email before that charge is made — nothing further will be charged until you've seen and agreed to that amount.",
      });
    } catch (notifyErr) {
      console.error("store-art-order: notification failed (order still succeeded):", notifyErr);
    }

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
