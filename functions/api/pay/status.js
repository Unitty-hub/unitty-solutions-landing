// POST /api/pay/status { ref, orderId } - asked by /workshop/pay/result/ after the visitor comes back from Cartu.
// Checks the real status with Cartu and, the first time it is final, creates the lead (and invoice).
import { json, paymentsConfigured, ensureSchema, getOrder, finalizeOrder, REF_RE } from "../../../lib/pay.js";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!paymentsConfigured(env)) return json({ ok: false, error: "Payments not configured" }, 503);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const ref = String(body.ref || "");
  const orderId = String(body.orderId || "");
  if (!REF_RE.test(ref)) return json({ ok: false, error: "Invalid ref" }, 400);
  await ensureSchema(env.PAY_DB);
  const row = await getOrder(env.PAY_DB, ref);
  // the Cartu orderId in the return URL must match, so a guessed ref shows nothing
  if (!row || !orderId || orderId !== row.cartu_order_id) return json({ ok: false, status: "unknown" }, 404);
  const out = await finalizeOrder(env, (p) => context.waitUntil(p), ref, { via: "return" });
  return json({ ok: true, ...out });
}
