// Bind-by-receipt: place one far-below-touch resting limit order whose
// client_order_id is the deterministic mf1:<base32> nonce, then write
// PREDICTED.json at the repo root with the signed receipt from predicted.gg.
//
// Usage: PREDICTED_API_KEY=... node bind.mjs --username diah
// The key is read from the environment only; it is never written to disk.
// Run this ONCE. Re-running creates a second bind order and overwrites
// PREDICTED.json, which would orphan the first receipt.

import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const API = process.env.PREDICTED_API || "https://predicted.gg";
const KEY = process.env.PREDICTED_API_KEY || process.env.CT_API_KEY || "";
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const username = arg("username", "diah");
const outFile = new URL("./PREDICTED.json", import.meta.url).pathname;

if (!KEY) {
  console.error("Set PREDICTED_API_KEY in the environment first (never commit it).");
  process.exit(1);
}
if (existsSync(outFile)) {
  const current = JSON.parse(readFileSync(outFile, "utf8"));
  if (current.receipt) {
    console.error("PREDICTED.json already holds a signed receipt; refusing to re-bind.");
    process.exit(1);
  }
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const nonceBytes = randomBytes(16);
let nonce = "";
for (const byte of nonceBytes) nonce += B32[byte % 32];
const clientOrderId = `mf1:${nonce}`;

// SPY trades in the hundreds; a $1.00 limit is far below touch and will rest
// unfilled. Qty 1 keeps the notional negligible either way.
const res = await fetch(`${API}/v1/orders`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
  body: JSON.stringify({
    client_order_id: clientOrderId,
    symbol: "SPY",
    asset_class: "stock",
    side: "buy",
    qty: "1",
    type: "limit",
    limit_price: "1.00",
    time_in_force: "gtc",
  }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`bind order refused: ${res.status} ${body.code || ""} ${body.message || ""}`);
  process.exit(1);
}

const predicted = {
  schema: 1,
  competition: "predicted-stocks-week-01",
  username,
  handle: username,
  nonce: clientOrderId,
  order: body.order || body,
  receipt: body.receipt || null,
};
writeFileSync(outFile, JSON.stringify(predicted, null, 2) + "\n");
console.log(`Bound ${username}: PREDICTED.json written with nonce ${clientOrderId}`);
console.log("Commit PREDICTED.json. Do not commit the API key.");
