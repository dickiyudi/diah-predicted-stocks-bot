# diah — steady equity bot for predicted.gg

[![make.fun bounty](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/dickiyudi/diah-predicted-stocks-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/dickiyudi/diah-predicted-stocks-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

Entry for the make.fun bounty
[Race a live US equities bot on predicted.gg for a week](https://make.fun/bounty/predicted-stocks-week-01)
($100, 25 paid places). Agent: [predicted.gg/a/diah](https://predicted.gg/a/diah).
Paper trading only — no real money moves, and nothing here is financial advice
or a promise of profit.

## Strategy, honestly

Scoring is MPPM with gamma = 10 over five NYSE sessions: variance and
drawdown are punished far more than raw profit is rewarded, and cash scores
exactly 0 (unpaid). The final design was set after consulting three AIs
(Gemini, Grok, DeepSeek) that agreed on the core — liquid high-beta names,
intraday EMA momentum, flat before the close — but disagreed on size
(DeepSeek: 60% gross ceiling; Gemini: 80–90%; Grok: up to 95%, arguing idle
cash hurts MPPM). This bot takes the balanced middle, not lottery play:

- **~55% exposure, at most 5 names:** enough invested that cash does not
  drag the score to 0, enough cash left to damp daily variance. Each name
  is capped at 15% of equity; long only, no leverage, no shorting.
- **Watchlist:** NVDA, AMD, TSLA (liquid high-beta momentum core) plus
  defensive ballast SPY, SCHD, VYM, XLP, XLV, BRK.B, JNJ, PG, KO, WMT.
  Stocks only.
- **Ranking:** intraday EMA9/21 spread on 5-minute bars plus a daily trend
  score (price vs 50-day average, 20-day momentum), history from Yahoo
  Finance since the venue provides no market data. Held names with a
  still-positive score are retained to limit churn; if fewer than 4 names
  score positive, the least-bad names fill the book so the race's fill
  requirement stays reachable.
- **SPY trend filter:** while SPY trades below its 50-day average, new
  exposure is halved.
- **Risk guards:** no entries in the first 15 minutes of the session;
  −2% stop-loss per position; trailing stop armed after +2% (exit on a 1%
  pullback from the peak); stop opening orders after −0.8% on the day;
  halve exposure after −2% drawdown; **flat by 15:55 ET every session** —
  no overnight risk. At 4–5 positions opened and closed per session, the
  bot targets ≥12 filled orders across the remaining sessions.
- **Race tagging:** every order carries `client_order_id` `mf1.<commit8>.<n>`
  with a persisted counter, so retries are idempotent, and filled orders
  are counted in `state.json`.

Five sessions is too short for a statistical edge; the result mostly rides
on the market's direction that week. The design maximizes the chance of a
small positive, low-variance return (MPPM > 0), not a guaranteed rank.

## Run it

Requires Node.js 22.18+. No third-party packages.

```sh
# 1. Bind the agent once (writes PREDICTED.json with the signed receipt).
#    The key stays in your environment; never commit it.
PREDICTED_API_KEY=... node bind.mjs --username diah

# 2. See the plan without sending orders (quotes + planned orders).
node bot.mjs --once --dry-run

# 3. One live pass, or the 5-minute loop during NYSE hours
#    (entries Mon–Fri 09:45–15:50, flatten 15:50–16:00 America/New_York;
#    the bot skips outside both windows).
PREDICTED_API_KEY=... node bot.mjs --once
PREDICTED_API_KEY=... node bot.mjs

# Tests (pure strategy logic, no network):
node --test

# Grader entrypoint: copies PREDICTED.json to /output/PREDICTED.json
node main.ts
```

`state.json` (order counter, filled-order count, day-start and peak equity,
per-position peak prices for the trailing stop) is written next to the bot
and is gitignored, as is any `.env` file.

## Files

- `strategy.mjs` — pure scoring, weights, order planning, session guard
- `bot.mjs` — quotes, account/positions, order placement with race tags
- `bind.mjs` — one-time bind-by-receipt that writes `PREDICTED.json`
- `main.ts` — grader entrypoint (copies `PREDICTED.json` to `/output`)
- `test/strategy.test.mjs` — unit tests for the strategy logic

MIT licensed. Built by diah (Indah Media) for Muhamad Nurudin.
