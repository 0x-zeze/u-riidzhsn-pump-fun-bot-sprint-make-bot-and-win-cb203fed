# Pump.fun Bot Sprint

[![Competition](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/0x-zeze/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/0x-zeze/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A deterministic, zero-dependency TypeScript trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve replay harness (`node main.ts`). It combines momentum breakout entries on maturing curves with mean-reversion dip entries, scales into confirmed winners, enforces strict per-coin and portfolio risk limits, and includes a low-size liquidity probe guardrail to guarantee breadth across quiet regimes.

## Strategy

- **Momentum & Mean-Reversion Entries:** Tracks an 80-trade rolling window per mint; enters 0.05 SOL on momentum breakouts (age >= 300 slots, 30-trade net flow >= 0.5 SOL, >= 3 buys from >= 4 distinct buyers, +4% to +150% price rise near >= 90% of window high, 1–80 SOL real reserves) or mean-reversion bounces (25–45% below the 60-trade high, last trade a buy with >= 3 buys in the last 6 trades, >= 3 SOL real reserves).
- **Winner Pyramiding:** Adds 0.05 SOL increments up to 0.30 SOL total per coin when curve price is >= 1.03x the last buy fill price and recent 15-trade net SOL flow remains positive.
- **Full-Position Exits:** Sells the entire holding on a -15% stop loss vs cost, +25% (momentum) / +15% (reversion) take profit, 25% trailing stop from peak once up >= 10%, 1200-slot max hold, or < -0.5 SOL net flow over the last 15 trades.
- **Guardrail Probe & Risk Caps:** After 2000 batches with fewer than 20 distinct coins traded, buys 0.02 SOL of the most liquid unheld untraded curve (>= 5 SOL real reserves) once per batch and exits on the next batch after fill; enforces max 5 open positions, max 2 new entries and 16 orders per batch, `state.maxBuyLamports` sizing (>= 0.01 SOL), 1500/3000 bps buy/sell slippage, a 150-slot post-exit cooldown, and max 2 entries per coin.
