import type { Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

export default async (req: Request, context: Context) => {
  if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  const adminSecret = req.headers.get("x-admin-secret");
  if (!adminSecret || adminSecret !== process.env.ART_ADMIN_SECRET) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
    });
  }

  const store = getStore("art-orders");
  const { blobs } = await store.list();

  const orders = await Promise.all(
    blobs.map(async (b) => {
      const order = await store.get(b.key, { type: "json" });
      return order;
    })
  );

  // Sort so orders waiting on a quote surface first, newest first within each group.
  const statusPriority: Record<string, number> = {
    paid_pending_shipping_quote: 0,
    shipping_quoted: 1,
    awaiting_payment: 2,
    shipping_charged: 3,
  };

  const sorted = orders
    .filter(Boolean)
    .sort((a: any, b: any) => {
      const p = (statusPriority[a.status] ?? 9) - (statusPriority[b.status] ?? 9);
      if (p !== 0) return p;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

  return new Response(JSON.stringify({ orders: sorted }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
