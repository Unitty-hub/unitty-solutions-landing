// Cloudflare Worker (cron): every 15 minutes asks the site to finish card payments that were left unpaid,
// so their Zoho lead is created as "Payment not completed". Added 2026-12-08 with the Cartu payment flow.
//
// Setup (Cloudflare dashboard -> Workers & Pages -> Create -> Worker -> paste this file):
//   Settings -> Variables and Secrets:  SITE_URL = https://workshop.unitty.io   (or the preview URL while testing)
//                                       PAY_SWEEP_KEY = the same secret as in the Pages project
//   Settings -> Triggers -> Cron:       */15 * * * *
export default {
  async scheduled(event, env, ctx) {
    const res = await fetch(`${env.SITE_URL.replace(/\/+$/, "")}/api/pay/sweep`, {
      method: "POST",
      headers: { "x-sweep-key": env.PAY_SWEEP_KEY },
    });
    console.log("pay sweep", res.status, (await res.text()).slice(0, 500));
  },
};
