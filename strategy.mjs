// Pure strategy logic for the predicted.gg race bot (no network, no keys).
//
// Final design after consulting three AIs (Gemini Neon, Grok, DeepSeek,
// 2026-12-26) and balancing their advice against the scoring rule:
// MPPM(gamma=10) punishes variance/drawdown, but idle cash scores exactly 0,
// so the book runs ~55% exposure (between DeepSeek's 60% gross ceiling and
// Gemini/Grok's 80-95%), holds at most 5 names picked by intraday EMA9/21
// momentum plus a daily trend score, adds liquid high-beta NVDA/AMD/TSLA to
// the defensive watchlist, stops each position at -2%, trails after +2%,
// and goes flat before every session close (no overnight risk).

export const UNIVERSE = [
  // Liquid high-beta momentum core (all three AIs agreed on these).
  "NVDA", "AMD", "TSLA",
  // Defensive / dividend ballast, also the SPY trend filter source.
  "SPY", "SCHD", "VYM", "XLP", "XLV", "BRK.B", "JNJ", "PG", "KO", "WMT",
];

export const CONFIG = {
  targetExposure: 0.55,      // ~55% invested; cash dampens variance, not idle
  maxPosition: 0.15,         // never more than 15% of equity in one name
  maxPositions: 5,           // concentrated enough to matter, still diversified
  minPositions: 4,           // fallback breadth so fills stay >=12 over 3 sessions
  dailyStop: -0.008,         // stop opening orders after -0.8% on the day
  drawdownCut: -0.02,        // halve exposure after -2% total drawdown
  stopLoss: -0.02,           // exit a position down 2% from entry
  trailingArm: 0.02,         // trailing stop arms after +2% from entry
  trailingDrop: -0.01,       // ...and exits on a 1% pullback from the peak
  rebalanceBand: 0.015,      // rebalance when a weight drifts >1.5% of equity
};

export function sma(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

export function ema(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  const k = 2 / (period + 1);
  let out = sma(values.slice(0, period), period);
  for (let i = period; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function momentum(values, lookback = 20) {
  if (!Array.isArray(values) || values.length <= lookback) return null;
  const now = values[values.length - 1];
  const then = values[values.length - 1 - lookback];
  if (!(then > 0)) return null;
  return now / then - 1;
}

// Daily score in [-1, 1]-ish: trend (price vs SMA50) + 20d momentum, capped.
export function trendScore(closes) {
  const price = closes[closes.length - 1];
  const slow = sma(closes, 50);
  const mom = momentum(closes, 20);
  if (!(price > 0) || slow === null || mom === null) return null;
  const trend = Math.max(-0.1, Math.min(0.1, price / slow - 1)) * 5; // +-0.5
  const drift = Math.max(-0.1, Math.min(0.1, mom)) * 5;              // +-0.5
  return trend + drift;
}

// Intraday EMA9/21 signal on 5-minute closes. Returns the EMA spread
// (fast/slow - 1), or null when there are not enough bars yet.
export function intradaySpread(closes5m) {
  const fast = ema(closes5m, 9);
  const slow = ema(closes5m, 21);
  if (fast === null || slow === null || !(slow > 0)) return null;
  return fast / slow - 1;
}

// Combined ranking score: half the daily trend score plus the intraday EMA
// spread scaled so a 1% spread contributes +0.5. Null without intraday bars,
// so a name never gets bought on daily data alone.
export function combinedScore(dailyCloses, closes5m) {
  const spread = intradaySpread(closes5m);
  if (spread === null) return null;
  const intraday = Math.max(-0.5, Math.min(0.5, spread * 50));
  const daily = trendScore(dailyCloses);
  return daily === null ? intraday : 0.5 * daily + intraday;
}

// SPY trend filter: risk-on only while SPY trades above its 50-day average.
export function spyTrendOk(spyDailyCloses) {
  const price = spyDailyCloses[spyDailyCloses.length - 1];
  const slow = sma(spyDailyCloses, 50);
  if (!(price > 0) || slow === null) return true; // no data: do not block
  return price > slow;
}

// Pick at most maxPositions names by score and allocate targetExposure.
// Held names with a still-positive score are retained first (less churn);
// remaining slots go to the best positive scores; if fewer than
// minPositions qualify, the least-bad names fill the book so the race's
// >=12-fill requirement stays reachable across the remaining sessions.
export function targetWeights(scores, cfg = CONFIG, heldSymbols = []) {
  const ranked = Object.keys(scores)
    .filter((s) => scores[s] !== null && Number.isFinite(scores[s]))
    .sort((a, b) => scores[b] - scores[a]);
  if (ranked.length === 0) return {};

  const held = new Set(heldSymbols);
  const selected = [];
  for (const name of ranked) {
    if (selected.length >= cfg.maxPositions) break;
    if (held.has(name) && scores[name] > 0) selected.push(name);
  }
  for (const name of ranked) {
    if (selected.length >= cfg.maxPositions) break;
    if (!selected.includes(name) && scores[name] > 0) selected.push(name);
  }
  for (const name of ranked) {
    if (selected.length >= Math.min(cfg.minPositions, ranked.length)) break;
    if (!selected.includes(name)) selected.push(name);
  }

  const base = cfg.targetExposure / selected.length;
  const weights = {};
  for (const name of selected) {
    const tilt = 1 + 0.5 * Math.max(-1, Math.min(1, scores[name]));
    weights[name] = Math.min(cfg.maxPosition, base * tilt);
  }
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  const scale = cfg.targetExposure / total;
  for (const name of selected) {
    weights[name] = Math.min(cfg.maxPosition, weights[name] * scale);
  }
  return weights;
}

// Whole shares only, rounded down, from a target notional.
export function sharesFor(notional, price) {
  if (!(notional > 0) || !(price > 0)) return 0;
  return Math.floor(notional / price + 1e-9); // epsilon vs float dust
}

// Decide orders for one pass.
// holdings: {SYM: {qty, avgPrice, peakPrice}}; prices fresh.
// flatten: sell everything (session close). spyOk=false halves new exposure.
export function planOrders({
  equity, dayStartEquity, peakEquity, holdings, prices, weights,
  flatten = false, spyOk = true, cfg = CONFIG,
}) {
  const orders = [];
  if (!(equity > 0)) return orders;
  const dayReturn = dayStartEquity > 0 ? equity / dayStartEquity - 1 : 0;
  const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;

  if (flatten) {
    for (const [symbol, pos] of Object.entries(holdings)) {
      if (pos.qty > 0) orders.push({ symbol, side: "sell", qty: pos.qty, reason: "flat-close" });
    }
    return orders;
  }

  const exited = new Set();
  for (const [symbol, pos] of Object.entries(holdings)) {
    const price = prices[symbol];
    if (!(price > 0) || !(pos.qty > 0) || !(pos.avgPrice > 0)) continue;
    const fromEntry = price / pos.avgPrice - 1;
    const peak = Math.max(pos.peakPrice ?? 0, pos.avgPrice);
    if (fromEntry <= cfg.stopLoss) {
      orders.push({ symbol, side: "sell", qty: pos.qty, reason: "stop-loss" });
      exited.add(symbol);
    } else if (peak / pos.avgPrice - 1 >= cfg.trailingArm && price / peak - 1 <= cfg.trailingDrop) {
      orders.push({ symbol, side: "sell", qty: pos.qty, reason: "trailing-stop" });
      exited.add(symbol);
    }
  }
  // Rotate out of names that fell out of the selected book.
  if (Object.keys(weights).length > 0) {
    for (const [symbol, pos] of Object.entries(holdings)) {
      if (pos.qty > 0 && !exited.has(symbol) && !(symbol in weights)) {
        orders.push({ symbol, side: "sell", qty: pos.qty, reason: "rotate-out" });
        exited.add(symbol);
      }
    }
  }
  if (dayReturn <= cfg.dailyStop) return orders; // exits only, no new risk today

  let exposureScale = drawdown <= cfg.drawdownCut ? 0.5 : 1;
  if (!spyOk) exposureScale *= 0.5;
  for (const [symbol, weight] of Object.entries(weights)) {
    if (exited.has(symbol)) continue; // never rebuy a name stopped out this pass
    const price = prices[symbol];
    if (!(price > 0)) continue;
    const held = holdings[symbol]?.qty ?? 0;
    const targetNotional = equity * weight * exposureScale;
    const currentNotional = held * price;
    const drift = Math.abs(targetNotional - currentNotional) / equity;
    if (held > 0 && drift <= cfg.rebalanceBand) continue;
    const delta = targetNotional - currentNotional;
    if (delta > 0) {
      const qty = sharesFor(delta, price);
      if (qty > 0) orders.push({ symbol, side: "buy", qty, reason: held ? "rebalance" : "open" });
    } else if (held > 0) {
      const qty = Math.min(held, sharesFor(-delta, price));
      if (qty > 0) orders.push({ symbol, side: "sell", qty, reason: "rebalance-down" });
    }
  }
  return orders;
}

function nyParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { day: get("weekday"), minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

// NYSE regular session guard in America/New_York time; entries skip the
// first 15 minutes (wide spreads) and stop at 15:50 ET.
export function inTradeWindow(date = new Date()) {
  const { day, minutes } = nyParts(date);
  if (day === "Sat" || day === "Sun") return false;
  return minutes >= 9 * 60 + 45 && minutes < 15 * 60 + 50;
}

// Flatten window: 15:50-16:00 ET on weekdays, so the book is flat by the
// 15:55 ET target and never carries overnight risk.
export function isFlattenWindow(date = new Date()) {
  const { day, minutes } = nyParts(date);
  if (day === "Sat" || day === "Sun") return false;
  return minutes >= 15 * 60 + 50 && minutes < 16 * 60;
}
