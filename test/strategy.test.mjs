import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UNIVERSE, CONFIG, sma, ema, momentum, trendScore, intradaySpread,
  combinedScore, spyTrendOk, targetWeights, sharesFor, planOrders,
  inTradeWindow, isFlattenWindow,
} from "../strategy.mjs";

const rising = Array.from({ length: 80 }, (_, i) => 100 + i * 0.5);
const falling = Array.from({ length: 80 }, (_, i) => 140 - i * 0.5);
const flat = Array.from({ length: 80 }, () => 100);
const rising5m = Array.from({ length: 60 }, (_, i) => 100 + i * 0.1);
const falling5m = Array.from({ length: 60 }, (_, i) => 106 - i * 0.1);

test("sma, ema and momentum", () => {
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 5), null);
  assert.ok(ema(rising5m, 9) > ema(rising5m, 21));
  assert.ok(ema(falling5m, 9) < ema(falling5m, 21));
  assert.equal(ema([1, 2], 9), null);
  assert.ok(Math.abs(momentum(rising, 20) - (139.5 / 129.5 - 1)) < 1e-9);
  assert.equal(momentum([1, 2], 20), null);
});

test("trend, intraday and combined score signs", () => {
  assert.ok(trendScore(rising) > 0.3);
  assert.ok(trendScore(falling) < -0.3);
  assert.equal(trendScore(flat), 0);
  assert.equal(trendScore([1, 2, 3]), null);
  assert.ok(intradaySpread(rising5m) > 0);
  assert.ok(intradaySpread(falling5m) < 0);
  assert.equal(intradaySpread([100, 101]), null);
  assert.ok(combinedScore(rising, rising5m) > 0);
  assert.ok(combinedScore(falling, falling5m) < 0);
  assert.equal(combinedScore(rising, [100]), null); // no intraday bars, no buy
});

test("spy trend filter", () => {
  assert.equal(spyTrendOk(rising), true);
  assert.equal(spyTrendOk(falling), false);
  assert.equal(spyTrendOk([100]), true); // no data does not block
});

test("weights pick at most 5 names near 55% exposure", () => {
  const scores = Object.fromEntries(UNIVERSE.map((s, i) => [s, 1 - i * 0.1]));
  const w = targetWeights(scores);
  assert.equal(Object.keys(w).length, CONFIG.maxPositions);
  assert.ok("NVDA" in w && "AMD" in w && "TSLA" in w); // best scores win
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  assert.ok(total > 0.50 && total <= 0.6001, `total ${total}`);
  for (const v of Object.values(w)) assert.ok(v > 0.04 && v <= CONFIG.maxPosition + 0.0001, `weight ${v}`);
});

test("weights keep held positive names and fall back to breadth", () => {
  const scores = { NVDA: 0.9, AMD: 0.8, TSLA: 0.7, SPY: 0.6, SCHD: 0.5, KO: 0.4 };
  const w = targetWeights(scores, CONFIG, ["KO"]);
  assert.ok("KO" in w); // retained despite ranking 6th
  assert.equal(Object.keys(w).length, 5);
  const bearish = targetWeights({ NVDA: -0.2, AMD: -0.3, TSLA: -0.4, SPY: -0.5, KO: -0.6 });
  assert.equal(Object.keys(bearish).length, CONFIG.minPositions); // fill breadth
  assert.deepEqual(targetWeights({ NVDA: null }), {});
});

test("shares round down", () => {
  assert.equal(sharesFor(3000, 610), 4);
  assert.equal(sharesFor(100, 610), 0);
  assert.equal(sharesFor(3000, 0), 0);
});

test("opening pass plans 5 buys at ~55% exposure", () => {
  const prices = Object.fromEntries(UNIVERSE.map((s) => [s, 100]));
  const weights = targetWeights(Object.fromEntries(UNIVERSE.map((s) => [s, 0.5])));
  const orders = planOrders({
    equity: 100000, dayStartEquity: 100000, peakEquity: 100000,
    holdings: {}, prices, weights,
  });
  assert.equal(orders.length, 5);
  assert.ok(orders.every((o) => o.side === "buy" && o.qty === 110)); // 11% each
});

test("stop-loss exits fully and blocks rebuy; daily stop blocks new buys", () => {
  const orders = planOrders({
    equity: 99000, dayStartEquity: 100000, peakEquity: 100000,
    holdings: { NVDA: { qty: 10, avgPrice: 100, peakPrice: 101 } },
    prices: { NVDA: 97.9, AMD: 100 }, weights: { NVDA: 0.11, AMD: 0.11 },
  });
  assert.deepEqual(orders, [{ symbol: "NVDA", side: "sell", qty: 10, reason: "stop-loss" }]);
});

test("trailing stop arms after +2% and exits on 1% pullback", () => {
  const orders = planOrders({
    equity: 101000, dayStartEquity: 100000, peakEquity: 101000,
    holdings: { TSLA: { qty: 20, avgPrice: 100, peakPrice: 104 } },
    prices: { TSLA: 102.9 }, weights: { TSLA: 0.11 },
  });
  assert.deepEqual(orders, [{ symbol: "TSLA", side: "sell", qty: 20, reason: "trailing-stop" }]);
  const holding = planOrders({
    equity: 101000, dayStartEquity: 100000, peakEquity: 101000,
    holdings: { TSLA: { qty: 20, avgPrice: 100, peakPrice: 104 } },
    prices: { TSLA: 103.5 }, weights: { TSLA: 0.021 }, // within band of held 2.05%
  });
  assert.deepEqual(holding, []);
});

test("rotate-out sells names that left the book", () => {
  const orders = planOrders({
    equity: 100000, dayStartEquity: 100000, peakEquity: 100000,
    holdings: { KO: { qty: 50, avgPrice: 60, peakPrice: 61 } },
    prices: { KO: 60.5, NVDA: 100 }, weights: { NVDA: 0.11 },
  });
  assert.ok(orders.some((o) => o.symbol === "KO" && o.side === "sell" && o.qty === 50 && o.reason === "rotate-out"));
  assert.ok(orders.some((o) => o.symbol === "NVDA" && o.side === "buy"));
});

test("flatten sells everything, nothing else", () => {
  const orders = planOrders({
    equity: 100000, dayStartEquity: 100000, peakEquity: 100000,
    holdings: { NVDA: { qty: 10, avgPrice: 100 }, KO: { qty: 50, avgPrice: 60 } },
    prices: { NVDA: 105, KO: 61 }, weights: { NVDA: 0.11 }, flatten: true,
  });
  assert.equal(orders.length, 2);
  assert.ok(orders.every((o) => o.side === "sell" && o.reason === "flat-close"));
});

test("drawdown and SPY filter each halve target exposure", () => {
  const dd = planOrders({
    equity: 97000, dayStartEquity: 97000, peakEquity: 100000,
    holdings: {}, prices: { SPY: 100 }, weights: { SPY: 0.11 },
  });
  assert.equal(dd[0].qty, 53); // 97000*0.11*0.5/100 = 53.35 -> 53
  const spyOff = planOrders({
    equity: 100000, dayStartEquity: 100000, peakEquity: 100000,
    holdings: {}, prices: { NVDA: 100 }, weights: { NVDA: 0.11 }, spyOk: false,
  });
  assert.equal(spyOff[0].qty, 55); // halved from 110
});

test("trade and flatten windows are NYSE hours, weekdays only", () => {
  // Mon 2026-12-28 15:00 UTC = 10:00 EST -> inside
  assert.equal(inTradeWindow(new Date("2026-12-28T15:00:00Z")), true);
  // Mon 14:00 UTC = 09:00 EST -> before 09:45 guard
  assert.equal(inTradeWindow(new Date("2026-12-28T14:00:00Z")), false);
  // Sat 2026-12-26 15:00 UTC -> weekend
  assert.equal(inTradeWindow(new Date("2026-12-26T15:00:00Z")), false);
  // Wed 2026-12-30 20:55 UTC = 15:55 EST -> flatten, no new entries
  assert.equal(inTradeWindow(new Date("2026-12-30T20:55:00Z")), false);
  assert.equal(isFlattenWindow(new Date("2026-12-30T20:55:00Z")), true);
  // Wed 21:00 UTC = 16:00 EST -> close, both windows over
  assert.equal(isFlattenWindow(new Date("2026-12-30T21:00:00Z")), false);
  assert.equal(isFlattenWindow(new Date("2026-12-28T15:00:00Z")), false);
});
