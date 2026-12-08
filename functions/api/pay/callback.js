// GET|POST /api/pay/callback - Cartu's payment notification (dynamicCallbackUrl, set in /api/pay/start).
// Params: mdOrder (Cartu orderId), orderNumber (WS-XXXXXXXX or WS-XXXXXXXX-2 on a retry), operation, status.
// The notification itself is not trusted: finalizeOrder() asks Cartu for the real status. Always answers 200.
import { paymentsConfigured, ensureSchema, finalizeOrder } from "../../../lib/pay.js";

async function handle(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const params = new URLSearchParams(url.search);
  if (request.method === "POST") {
    const text = await request.text().catch(() => "");
    try {
      const j = JSON.parse(text);
      for (const [k, v] of Object.entries(j)) params.set(k, String(v));
    } catch (e) {
      for (const [k, v] of new URLSearchParams(text)) params.set(k, v);
    }
  }
  const mdOrder = params.get("mdOrder") || "";
  const orderNumber = params.get("orderNumber") || "";
  console.log(">>> cartu callback", JSON.stringify({ mdOrder, orderNumber, operation: params.get("operation"), status: params.get("status") }));
  if (!paymentsConfigured(env)) return new Response("OK");
  await ensureSchema(env.PAY_DB);
  let row = mdOrder ? await env.PAY_DB.prepare("SELECT ref FROM pay_orders WHERE cartu_order_id = ?").bind(mdOrder).first() : null;
  if (!row) {
    const m = /^(WS-[0-9A-Z]{8})(?:-\d+)?$/.exec(orderNumber);
    if (m) row = { ref: m[1] };
  }
  if (!row) {
    console.log("*** callback: unknown order");
    return new Response("OK");
  }
  // answer fast; finish the Zoho work in the background
  context.waitUntil(
    finalizeOrder(env, (p) => context.waitUntil(p), row.ref, { via: "callback" }).catch((e) => console.log("*** callback finalize", e.message))
  );
  return new Response("OK");
}

export const onRequestGet = handle;
export const onRequestPost = handle;
