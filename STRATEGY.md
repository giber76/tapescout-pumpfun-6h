# TapeScout — strategy notes

Paper-trading bot for make.fun's `pumpfun-replay/v2` harness. 10 SOL paper
portfolio, at most 5 open positions, orders capped at 1% of a curve's real
SOL reserves, 2-slot latency, ~1.25% curve fees plus a fixed tx fee.

## What the dev data said

An event study over the kit's dev window (forward returns after tape
triggers) showed broad momentum buying loses after fees, while the subset
of very young curves with large net inflow, many distinct buyers, deep real
reserves and an already-strong price rise had positive mean forward returns
— runners tend to keep running briefly. TapeScout trades only that subset
as its core, and leaves fast.

## Core entry (all must hold)

- Curve age at most 500 slots after its CreateEvent.
- Last-40-trades tape: net inflow at least 10 SOL from at least 18 distinct
  buyers, no single buyer over 34% of buy SOL, newest third not net-selling.
- Price up at least 50% over the tape.
- Real SOL reserves between 30 and 250 SOL (liquid enough that the 1%
  order cap allows a meaningful stake).
- Stake scales with a composite score (inflow, breadth, recent flow,
  density), capped by the harness order cap. One entry per curve.

## Probe entries (guardrail pace)

At least 20 round trips on distinct coins are required to rank with the
field, and core entries are selective. If distinct entries lag the pace
needed over a ~6h window, TapeScout allows one small probe entry per batch
on looser criteria (net inflow 3 SOL, 12 buyers, price up 10%, age up to
2500 slots, reserves from 8 SOL) at a tiny fixed stake, ranked below every
core candidate so probes never crowd one out.

## Exits (first trigger wins)

- Hard stop-loss at 14% vs cost.
- Trailing stop 10% below peak estimated sell value once up 35%.
- Maximum hold of 180 slots.

Sell value is estimated from virtual reserves with the constant-product
formula, net of curve fees, so exits trigger on realisable value, not mark.

## Dev result

Kit `grade-local --driver process` on the dev window: net PnL about
+0.87 SOL, 55 round trips, max drawdown about 7%, guardrails met. The
first half of the window was stronger than the second; the score leans on
a few runner coins, as momentum entries on this harness do.

## Determinism

No clock, no randomness, no network: orders are a pure function of the batch
stream, so both grader executions produce identical action logs.
