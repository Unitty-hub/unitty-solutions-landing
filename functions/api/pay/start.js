// POST /api/pay/start - workshop registration with card payment (Cartu Bank). Added 2026-12-08.
// Saves the registration in D1, creates the Cartu order and returns { ok, formUrl } for the browser to open.
// The Zoho lead is created later, once the payment result is known (see lib/pay.js).
import {
  PAY_VERSION, WORKSHOP, workshopPrice, json, serverInfo, paymentsConfigured, newRef,
  ensureSchema, cartuRegister, sweepOrders,
} from "../../../lib/pay.js";

const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!paymentsConfigured(env)) {
    console.log("*** pay start: payments not configured (PAY_DB / CARTU_API_*)");
    return json({ ok: false, error: "Payments not configured" }, 503);
  }
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Invalid JSON" }, 400); }

  // 1. validate (same rules as the form)
  const ws = body.workshop && typeof body.workshop === "object" ? body.workshop : {};
  const price = workshopPrice(ws.format, ws.attendees);
  const bad = [];
  if (clip(body.fullName, 200).length < 2) bad.push("fullName");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clip(body.email, 200))) bad.push("email");
  if (String(body.phone || "").replace(/\D/g, "").length < 8) bad.push("phone");
  if (clip(body.company, 200).length < 3) bad.push("company");
  if (!price) bad.push("workshop.format");
  if (bad.length) return json({ ok: false, error: "Invalid fields: " + bad.join(", ") }, 400);

  // TEST ONLY: env PAY_TEST_AMOUNT_GEL (e.g. "1") charges that amount instead of the real price.
  // Delete the variable and redeploy to go back to real prices. The lead and invoice say "TEST PRICE".
  const testGel = Number(env.PAY_TEST_AMOUNT_GEL || 0);
  if (testGel > 0) {
    price.test = true;
    price.totalTetri = Math.round(testGel * 100);
    console.log("--- TEST PRICE", price.totalTetri);
  }

  const server = serverInfo(request);
  if (!server.userAgent && body.attribution) server.userAgent = body.attribution.user_agent || "";
  const ref = newRef();
  const track = clip(ws.track, 100);
  // what goes to the Zoho lead later - built here, never from the browser's own text
  const leadBody = {
    fullName: clip(body.fullName, 200), email: clip(body.email, 200), phone: clip(body.phone, 40),
    company: clip(body.company, 200), title: clip(body.title, 100), heardFrom: clip(body.heardFrom, 40),
    landing: "workshop", package: price.format, lang: clip(body.lang, 5) || "ka", event_id: clip(body.event_id, 100),
    hero_variant: clip(body.hero_variant, 40), attribution: body.attribution && typeof body.attribution === "object" ? body.attribution : {},
    workshop: { ref, format: price.format, track, net_gel: price.net, attendees: price.attendees, total_gel: price.total },
  };
  const selection = [
    WORKSHOP.title,
    `Format: ${price.format} (${price.net} GEL incl. VAT)`,
    `Attendees: ${price.attendees} (total ${price.total.toFixed(2)} GEL)`,
  ];
  if (track) selection.push(`Track: ${track}`);
  if (price.test) selection.push(`TEST PRICE: charged ${(price.totalTetri / 100).toFixed(2)} GEL instead of ${price.total.toFixed(2)} GEL`);
  const payload = JSON.stringify({ body: leadBody, server, price, selection, v: PAY_VERSION });

  // 2. save, then create the Cartu order
  const db = env.PAY_DB;
  await ensureSchema(db);
  const now = Date.now();
  await db.prepare(
    "INSERT INTO pay_orders (ref, attempt, order_number, amount_tetri, payload, state, created_at, updated_at) VALUES (?, 1, ?, ?, ?, 'pending', ?, ?)"
  ).bind(ref, ref, price.totalTetri, payload, now, now).run();
  console.log(">>> pay start", JSON.stringify({ v: PAY_VERSION, ref, format: price.format, attendees: price.attendees, tetri: price.totalTetri, eid: leadBody.event_id }));

  const origin = new URL(request.url).origin;
  let order;
  try {
    order = await cartuRegister(env, { orderNumber: ref, amountTetri: price.totalTetri, origin, ref });
  } catch (e) {
    // the registration stays saved: the sweep turns it into a "Payment not completed" lead after an hour
    console.log("*** cartu register failed", ref, e.message);
    await db.prepare("UPDATE pay_orders SET note = ?, updated_at = ? WHERE ref = ?").bind(String(e.message).slice(0, 500), Date.now(), ref).run();
    // Cartu's own error code/message (no secrets) helps to see a setup problem from the browser console
    const c = e.cartu || {};
    return json({ ok: false, error: "Payment could not be started", ref, cartu: { errorCode: c.errorCode, errorMessage: c.errorMessage || String(e.message).slice(0, 200) } }, 502);
  }
  await db.prepare("UPDATE pay_orders SET cartu_order_id = ?, updated_at = ? WHERE ref = ?").bind(order.orderId, Date.now(), ref).run();
  console.log("+++ cartu order", ref, order.orderId);

  // a small sweep on every start, in case the cron worker is not set up
  context.waitUntil(sweepOrders(env, (p) => context.waitUntil(p), { limit: 3 }).catch((e) => console.log("*** sweep", e.message)));
  return json({ ok: true, ref, formUrl: order.formUrl });
}
