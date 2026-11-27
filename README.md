[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Jeytm/pump-fun-sharpe-20261127/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Jeytm/pump-fun-sharpe-20261127/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump Fun Sharpe Sprint — Steady Scalp

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
bounty (`u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532`), scored by hourly
Sharpe ratio on a 6-hour pump.fun forward replay. One program, `main.ts` on
Node 22, built on the kit's `agent-fun/replay/v2` shim (`vendor/makefun-bot.ts`).

## Strategy

Steady, fee-efficient scalps — not moonshots:

- **Snipe early, buy full-size.** Decide at a coin's 3rd trade (buy-led by 2+
  distinct wallets, price not dumped), then wait up to 600 slots for the
  1%-of-reserve size cap to reach a full 0.05 SOL before buying. The flat
  105,000-lamport tx fee makes small buys bleed out; waiting also filters
  out dead coins whose reserve never grows.
- **Second chance on proven runners.** At a coin's 20th trade, buy again
  (one entry per coin ever) if its real reserve reached 5 SOL, price is up
  10%+ from first seen, and inflow is still positive.
- **Mechanical exits.** Take profit +10% over all-in cost, stop out −5%,
  trail the peak once up 5% (wider trail once up 25%), never hold longer
  than 900 slots. At most 5 open positions; every round trip ≥ 0.05 SOL.
- **Deterministic.** No clock, no randomness, no environment reads — the two
  grading runs reproduce byte for byte.

## Local backtest (kit dev window, `grade-local --driver process`)

- Net PnL **+0.0421 SOL** (10 SOL start), hourly Sharpe **+0.0504**,
  Sortino +0.119, max drawdown 1.17%
- 107 round trips over 107 distinct mints, 32.7% win rate, 214 fills
- Guardrails met: ≥ 20 distinct mints, drawdown ≤ 50%, deterministic replay

## Run

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
