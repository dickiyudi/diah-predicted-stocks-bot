// Live paper-trading bot for predicted.gg (make.fun predicted-stocks-week-01).
// Paper only: no real money moves. The API key comes from the environment
// (PREDICTED_API_KEY or CT_API_KEY) and is never written to disk or logged.
//
// Run one pass:   node bot.mjs --once
// Run the loop:   node bot.mjs            (checks every 5 minutes)
// Dry run:        node bot.mjs --once --dry-run   (quotes + plan, no orders)
//
// Strategy (see strategy.mjs / README): ~55% exposure in at most 5 names
// ranked by intraday EMA9/21 momentum + daily trend, SPY trend filter,
// -2% stop per position, trailing stop after +2%, flat before session close.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import {
  UNIVERSE, combinedScore, spyTrendOk, targetWeights, planOrders,
  inTradeWindow, isFlattenWindow,
} from "./strategy.mjs";

const API = process.env.PREDICTED_API || "https://predicted.gg";
const KEY = process.env.PREDICTED_API_KEY || process.env.CT_API_KEY || "";
const STATE_FILE = process.env.STATE_FILE || new URL("./state.json", import.meta.url).pathname;
const DRY = process.argv.includes("--dry-run");
const ONCE = process.argv.includes("--once") || DRY;
const FORCE_FLATTEN = process.argv.includes("--flatten");

function commit8() {
  if (process.env.COMMIT8) return process.env.COMMIT8.slice(0, 8);
  try {
    return execSync("git rev-parse --short=8 HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "localdev";
  }
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* fall through */ }
  }
  return { n: 0, fills: 0, dayStartEquity: null, dayKey: null, peakEquity: null, peakPrices: {} };
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${KEY}`,
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${path} -> ${res.status} ${body.code || ""} ${body.message || ""}`.trim());
    err.code = body.code;
    err.details = body.details;
    throw err;
  }
  return body;
}

// Free public quotes/history from Yahoo Finance chart API (the venue
// provides no market data). Per symbol: 6 months of daily closes for the
// trend score / SPY filter, the last ~5 sessions of 5-minute closes for
// the EMA9/21 intraday signal (continuity across sessions, so the signal
// exists right after the 09:45 ET entry guard), and the latest price.
async function chartData(symbol) {
  const ticker = symbol.replace(".", "-");
  const get = async (range, interval) => {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?range=${range}&interval=${interval}`,
      { headers: { "User-Agent": "Mozilla/5.0" } },
    );
    if (!res.ok) throw new Error(`yahoo ${symbol} ${res.status}`);
    return (await res.json())?.chart?.result?.[0];
  };
  const daily = await get("6mo", "1d");
  const intraday = await get("5d", "5m");
  const closes = (daily?.indicators?.quote?.[0]?.close || []).filter((v) => v > 0);
  const closes5m = (intraday?.indicators?.quote?.[0]?.close || [])
    .filter((v) => v > 0)
    .slice(-160);
  const price = daily?.meta?.regularMarketPrice || closes[closes.length - 1];
  return { closes, closes5m, price };
}

async function pass() {
  const now = new Date();
  const flatten = FORCE_FLATTEN || isFlattenWindow(now);
  if (!inTradeWindow(now) && !flatten && !DRY) {
    console.log(`${now.toISOString()} outside trade window, skipping`);
    return;
  }
  const data = {};
  await Promise.all(UNIVERSE.map(async (symbol) => {
    data[symbol] = await chartData(symbol);
  }));
  const scores = {};
  const prices = {};
  for (const symbol of UNIVERSE) {
    scores[symbol] = combinedScore(data[symbol].closes, data[symbol].closes5m);
    if (data[symbol].price > 0) prices[symbol] = data[symbol].price;
  }
  const spyOk = spyTrendOk(data.SPY.closes);

  let equity = 100000;
  let holdings = {};
  if (!DRY) {
    if (!KEY) throw new Error("PREDICTED_API_KEY / CT_API_KEY not set");
    const account = await api("/v1/account");
    equity = Number(account.equity ?? account.cash ?? equity);
    const positions = await api("/v1/positions");
    const list = Array.isArray(positions) ? positions : positions.positions || [];
    for (const p of list) {
      holdings[p.symbol] = { qty: Number(p.qty), avgPrice: Number(p.avg_price ?? p.average_price ?? 0) };
    }
  }

  const state = loadState();
  state.peakPrices ??= {};
  state.fills ??= 0;
  const dayKey = now.toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.peakPrices = {}; // book is flat overnight; peaks restart each session
  }
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  for (const symbol of Object.keys(state.peakPrices)) {
    if (!holdings[symbol]) delete state.peakPrices[symbol];
  }
  for (const [symbol, pos] of Object.entries(holdings)) {
    const seen = Math.max(state.peakPrices[symbol] ?? 0, pos.avgPrice, prices[symbol] ?? 0);
    state.peakPrices[symbol] = seen;
    pos.peakPrice = seen;
  }

  const weights = targetWeights(scores, undefined, Object.keys(holdings));
  const orders = planOrders({
    equity,
    dayStartEquity: state.dayStartEquity ?? equity,
    peakEquity: state.peakEquity,
    holdings, prices, weights,
    flatten: flatten && !DRY ? true : FORCE_FLATTEN,
    spyOk,
  });
  const ranked = Object.entries(scores)
    .filter(([, v]) => v !== null)
    .sort((a, b) => b[1] - a[1])
    .map(([s, v]) => `${s}:${v.toFixed(2)}`)
    .join(" ");
  console.log(`${now.toISOString()} equity=${equity.toFixed(2)} spyOk=${spyOk} flatten=${flatten} fills=${state.fills} planned=${orders.length}`);
  console.log(`  scores ${ranked}`);
  console.log(`  weights ${Object.entries(weights).map(([s, w]) => `${s}:${(w * 100).toFixed(1)}%`).join(" ")}`);
  for (const o of orders) console.log(`  ${o.side} ${o.qty} ${o.symbol} (${o.reason}) @~${prices[o.symbol]}`);

  if (DRY) return;
  const tag = commit8();
  for (const o of orders) {
    state.n += 1;
    const clientOrderId = `mf1.${tag}.${state.n}`;
    saveState(state); // persist the counter before sending: retries stay idempotent
    try {
      const out = await api("/v1/orders", {
        method: "POST",
        body: JSON.stringify({
          client_order_id: clientOrderId,
          symbol: o.symbol,
          asset_class: "stock",
          side: o.side,
          qty: String(o.qty),
          type: "market",
          time_in_force: "day",
        }),
      });
      const ord = out.order || out;
      const filled = Number(ord.filled_qty ?? 0);
      if (filled > 0) state.fills += 1; // count filled orders toward the >=12 target
      console.log(`  ${clientOrderId} -> ${ord.status || "?"} filled=${ord.filled_qty ?? "?"}/${o.qty} fillsTotal=${state.fills}`);
    } catch (err) {
      console.log(`  ${clientOrderId} refused: ${err.message}`);
      if (err.code === "session_closed") break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  saveState(state);
}

if (ONCE) {
  pass().catch((e) => { console.error(e.message); process.exit(1); });
} else {
  const loop = async () => {
    try { await pass(); } catch (e) { console.error(e.message); }
    setTimeout(loop, 5 * 60 * 1000);
  };
  loop();
}
