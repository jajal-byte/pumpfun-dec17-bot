# pumpfun-dec17-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jajal-byte/pumpfun-dec17-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jajal-byte/pumpfun-dec17-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic, zero-import Node.js paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) bounty on make.fun.

## Protocol

Speaks `agent-fun/replay/v2` NDJSON over `stdin`/`stdout` with deterministic sequential `client_id`s (`o1`, `o2`, ...):

- `hello`: initializes position/order/reserve caps, starting capital, and base + priority transaction fees (no reply).
- `batch`: ingests `CreateEvent`, `TradeEvent`, `CompleteEvent`, reserve `marks`, order `fills`, and the authoritative `account` snapshot; replies with one JSON line `{"type":"reply","seq":N,"orders":[...]}`.
- `done`: exits with status `0`.
- Orders use `max_slippage_bps: 1500` on buys (`quote_lamports` integer string) and `max_slippage_bps: 5000` on sells (`token_amount` integer string).

## Strategy

Per mint, the bot tracks `BigInt` reserves, bonding-curve completion, `createdSlot`, up to `400` price samples (`virtualQuote / virtualToken`), and up to `40` recent trades.

- **Exits** (first each batch, held mints ascending; skips pending sells and completed curves): sells full position when (a) the mint is a probe, (b) `estProceeds / cost_lamports >= 1.25` or `<= 0.88` with `estProceeds = virtualQuote * tokens / (virtualToken + tokens) * 0.987`, or (c) held `>= 1800` seconds.
- **Entries** (traded this batch, not held/pending, at most `1` entry per mint ever): requires incomplete curve, `real_quote_reserves >= 5 SOL` (`5000000000` lamports), age `>= 500` slots if known, 1000-slot momentum in `[+0.15, +0.50]`, and net SOL flow over the last `20` trades `>= 3 SOL`. Ranked by momentum descending (mint ascending tiebreak). Ticket `0.15 SOL` (`150000000` lamports), capped by `max_order_bps_of_real_reserve / 10000 * real_quote_reserves`, minimum `0.01 SOL`.
- **Probes** (guardrail pacing, max 1/batch): targets `min(24, 4 + floor(elapsedSec / 900))` distinct bought mints via `0.01 SOL` buys (exiting next batch without consuming the entry slot).

## Bounty

- https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123
- Guardrails: at least `20` distinct mints bought, each buy at least `0.01 SOL`.

## Run

```bash
node main.ts < replay.ndjson
```

## License

MIT © 2026 jajal-byte
