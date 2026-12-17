# Regime-Tilt Hourly Solana Bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/qaz19qpl/free-solana-hourly-20261217/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/qaz19qpl/free-solana-hourly-20261217/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the [make.fun Free Solana Hourly Bars Sprint](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e):
a deterministic, long-only hourly trading bot speaking the
`agent-fun/bars-replay/v1` protocol (`main.ts`, with the kit SDK vendored in
`vendor/makefun-bars.ts`).

## Strategy

- **Regime exposure:** the median symbol's 16-bar return plus short-term
  breadth set total exposure between ~12% (downtrend, mostly cash) and ~97%
  (uptrend), so the bot can beat buy-and-hold in both directions of market.
- **Cross-sectional tilt:** within the invested part, weight follows a
  softmax over volatility-normalised momentum (2/6/18-bar lookbacks plus a
  close-vs-average trend term), divided by hourly volatility, capped at 24%
  of equity per symbol.
- **Low turnover:** rebalances every 3 bars with an 8%-of-equity deadband,
  because fees, slippage and pool impact punish churn on hourly bars.
- **Risk exits:** a position 4.5% below its average cost is sold outright; a
  position 5% below its peak close with negative momentum is also exited.

Parameters were chosen on rolling 72-bar slices of the published dev window
(median slice beat equal-weight buy-and-hold), not fitted to a single window.

## Run

Node 22.18+ runs the TypeScript directly: `node main.ts` reads protocol
lines on stdin and writes order replies on stdout.

## License

MIT — see [LICENSE](LICENSE).
