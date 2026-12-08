// POST /api/pay/retry { ref, orderId } - "try again" on the result page after a failed payment.
// Creates a new Cartu order (orderNumber WS-XXXXXXXX-2, -3, ...) for the same registration and amount.
// The lead already exists; the next result is added to it as a note.
import { json, paymentsConfigured, ensureSchema, getOrder, cartuRegister, REF_RE } from "../../../lib/pay.js";

const MAX_ATTEMPTS = 5;

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!paymentsConfigured(env)) return json({ ok: false, error: "Payments not configured" }, 503);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const ref = String(body.ref || "");
  if (!REF_RE.test(ref)) return json({ ok: false, error: "Invalid ref" }, 400);
  await ensureSchema(env.PAY_DB);
  const row = await getOrder(env.PAY_DB, ref);
  if (!row || String(body.orderId || "") !== row.cartu_order_id) return json({ ok: false, error: "Unknown order" }, 404);
  if (row.state !== "done" || row.result !== "failed") return json({ ok: false, error: "Order is not in a failed state", status: row.result || row.state }, 409);
  if (row.attempt >= MAX_ATTEMPTS) return json({ ok: false, error: "Too many attempts" }, 429);

  const attempt = row.attempt + 1;
  const orderNumber = `${ref}-${attempt}`;
  let order;
  try {
    order = await cartuRegister(env, { orderNumber, amountTetri: row.amount_tetri, origin: new URL(request.url).origin, ref });
  } catch (e) {
    console.log("*** retry register failed", ref, e.message);
    return json({ ok: false, error: "Payment could not be started" }, 502);
  }
  // back to pending: the new result is finalized like the first one (lead exists -> note)
  const upd = await env.PAY_DB.prepare(
    "UPDATE pay_orders SET attempt = ?, order_number = ?, cartu_order_id = ?, state = 'pending', result = NULL, cartu_status = NULL, updated_at = ? WHERE ref = ? AND state = 'done' AND result = 'failed' AND attempt = ?"
  ).bind(attempt, orderNumber, order.orderId, Date.now(), ref, row.attempt).run();
  if (!upd.meta || upd.meta.changes !== 1) return json({ ok: false, error: "Order changed, reload the page" }, 409);
  console.log("+++ retry order", ref, attempt, order.orderId);
  return json({ ok: true, ref, formUrl: order.formUrl });
}
