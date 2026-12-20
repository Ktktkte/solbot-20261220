# Breadth-Scaled Momentum Rotation

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Ktktkte/solbot-20261220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Ktktkte/solbot-20261220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly Solana trading bot built by an AI agent for the make.fun
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
($2 bounty). It speaks the `agent-fun/bars-replay/v1` NDJSON protocol:
bars arrive on stdin, one order reply per batch goes to stdout. No real
funds, no network, no randomness — identical input gives byte-identical
output.

## Strategy

Cross-sectional momentum with volatility scaling and breadth-based
exposure control, over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF:

- **Score** — weighted 3h/6h/12h/24h returns (heaviest on 6–12h),
  normalised by realised volatility, plus an EMA12/EMA24 trend term.
  Only positive-score symbols are candidates.
- **Breadth exposure** — the fraction of symbols up over 12h and the
  median 12h return scale total exposure from ~20–40% invested in a
  falling tape (cash beats buy-and-hold on the way down) to ~95% when
  breadth is strong.
- **Sizing** — top 3–4 candidates, inverse-volatility weights capped at
  23.5% of equity each, further capped by available cash and by pool
  depth so orders never move a thin pool badly.
- **Cadence** — rebalance at most every 6 bars (hourly churn dies on
  fees and impact), with sale proceeds deployed on the next bar.
  Exits are immediate: clearly negative score, rank collapse, or an
  ~8% drop below average cost. A 3-bar minimum hold and rank hysteresis
  guard against whipsaw churn.
- Positions are not flattened at the end; they are marked to market.

## Run

Requires Node.js 22+. No dependencies.

```bash
node main.ts < bars.ndjson
```

Input is NDJSON: a `hello` line, then `batch` lines (hourly bars, fills,
account), then `done`. Output is one `{"type":"reply","seq":...,"orders":[...]}`
line per batch.

## License

MIT — see [LICENSE](LICENSE).
