// POST /api/pay/sweep - called every 15 minutes by the cron worker (workers/pay-sweep) with header
// "x-sweep-key: <PAY_SWEEP_KEY>". Orders unpaid after an hour get their Zoho lead as "Payment not completed".
import { json, paymentsConfigured, sweepOrders } from "../../../lib/pay.js";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.PAY_SWEEP_KEY || request.headers.get("x-sweep-key") !== env.PAY_SWEEP_KEY) return json({ ok: false }, 403);
  if (!paymentsConfigured(env)) return json({ ok: false, error: "Payments not configured" }, 503);
  const done = await sweepOrders(env, (p) => context.waitUntil(p), { limit: 20 });
  return json({ ok: true, done });
}
