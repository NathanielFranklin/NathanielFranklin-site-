import type { Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";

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

  let body: { orderId: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
    });
  }

  if (!body.orderId) {
    return new Response(JSON.stringify({ error: "orderId is required" }), {
      status: 400,
    });
  }

  const store = getStore("art-orders");
  await store.delete(body.orderId);

  return new Response(JSON.stringify({ deleted: body.orderId }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
