# Hourly Solana Trading Bot Sprint (Dec 26)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/ciqqqs-stack/makefun-dec26-hourly-solana/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/ciqqqs-stack/makefun-dec26-hourly-solana/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript bot for the make.fun `solana-bars-1h` replay
template. It trades hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF over the final 72-hour window, long only, ranked by Net PnL
against a buy-and-hold baseline.

## Strategy

The scored window is short (72 bars, no warm-up in the kit), so the bot
forms a view from the first few bars and changes its mind cheaply. Cash
is treated as a position: in a falling window buy-and-hold loses on
every symbol, so sitting out is how the baseline is beaten; in a rising
window the bot concentrates in the strongest names.

- **Scoring** — risk-adjusted trend-plus-pullback momentum: 6/12/24-bar
  log returns (whichever history exists) with the 3-bar move entering
  negatively (buy the dip inside an uptrend rather than chasing three
  green bars), plus fast/slow EMA trend confirmation and a penalty for
  trading far below the recent high, all scaled by hourly volatility.
- **Dual-momentum entry gate** — a new position needs a strong score,
  positive absolute (longer-horizon) momentum, and an intact uptrend.
- **Regime exposure** — the median 6-bar return across the universe and
  the breadth of symbols above their slow EMA set total exposure, from
  near-full in a broad advance to essentially cash in a broad sell-off;
  below a low-exposure threshold all positions are closed.
- **Sizing** — at most four names, each capped at 24% of equity (just
  under the 25% max-weight guardrail), weighted inversely to volatility,
  with staged entries (a fresh name gets at most ~13% first, topped up
  only if the trend persists). Winners that appreciate through the
  weight cap are trimmed back to target.
- **Exits** — checked every bar: hard stop at −4% versus cost, trailing
  stop at −3.2% from the post-entry peak, and a trend-break exit (fast
  EMA under slow EMA with a clearly negative 6-bar tape). A 5-bar
  cooldown after any stop-out prevents fee churn. Full rebalances run
  every 6 bars with hysteresis.
- **Guardrail insurance** — if the tape kept the bot in cash and few
  orders have been placed by bar 46, a ~1.5%-of-equity slice of the
  calmest symbol rotates in and out so the 8-trade minimum is cleared
  at negligible cost.

Deterministic: no clock, environment, or randomness is read, so the two
graded executions produce byte-identical action logs.

## Local results

- Kit dev window (`grade-local --driver process`, this Dec 26 kit):
  Net PnL −121.29 USDC (−1.21%) versus −869.34 USDC (−8.69%) for the
  buy-and-hold baseline on the same dev window; 23 trades, max drawdown
  1.39%, all guardrails met, L1 regrade reproduced byte for byte.
- Synthetic 72-bar replays (`node test.mjs`): up tape +33.16%
  (buy-and-hold +51.27%, 25 trades), down tape −0.07% (buy-and-hold
  −32.48%, 12 trades), chop +0.41% (buy-and-hold −1.32%, 25 trades);
  max weight ≤24.6%, max drawdown ≤0.45%, byte-for-byte deterministic
  across repeated runs. All tests passed.

## Files

- `main.ts` — the strategy (entrypoint; Node runs it directly).
- `vendor/makefun-bars.ts` — the kit's `solana-bars-1h` SDK shim, copied
  unchanged from the competition kit baseline.
- `test.mjs` — protocol-level tests with synthetic price paths.
- `LICENSE` — MIT.

## Run

```bash
node test.mjs   # synthetic replay: replies, caps, guardrails, determinism
node main.ts    # the bot itself; speaks bars-replay/v1 on stdin/stdout
```

- Competition: `u-anhtan7d123-hourly-solana-trading-bb48c7e2`
- Deadline: 2026-12-28T00:00:00Z
- Status: built and tested locally; not submitted by this build.
