/* Deepgram short-lived token endpoint for the Blue Bonnet Cloudflare worker.
 *
 * The browser never sees the Deepgram key. It calls POST <worker>/deepgram-token,
 * the worker mints a 60-second token from the real key, and the app opens the
 * Deepgram socket with that token. The key is stored as the worker secret
 * DEEPGRAM_API_KEY.
 *
 * HOW TO ADD IT:
 * 1. Create a Deepgram account and an API key (console.deepgram.com).
 * 2. Add the key to the worker as a secret named DEEPGRAM_API_KEY:
 *      wrangler secret put DEEPGRAM_API_KEY
 *    (or in the Cloudflare dashboard: your worker, Settings, add an encrypted
 *     variable / secret named DEEPGRAM_API_KEY).
 * 3. Paste the block below at the TOP of your worker's fetch handler, before
 *    your existing routing, then deploy the worker.
 *
 * ---- MODULE-SYNTAX worker: export default { async fetch(request, env) { ... } }
 */
const _u = new URL(request.url);
if (_u.pathname === "/deepgram-token") {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: cors });
  const dg = await fetch("https://api.deepgram.com/v1/auth/grant", {
    method: "POST",
    headers: { "Authorization": "Token " + env.DEEPGRAM_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl_seconds: 60 }),
  });
  const body = await dg.text();
  return new Response(body, { status: dg.status, headers: { ...cors, "Content-Type": "application/json" } });
}

/* ---- SERVICE-WORKER syntax: addEventListener("fetch", e => e.respondWith(handle(e.request)))
 * Same block, but the secret is a global binding, so use DEEPGRAM_API_KEY
 * instead of env.DEEPGRAM_API_KEY on the Authorization line above.
 */
