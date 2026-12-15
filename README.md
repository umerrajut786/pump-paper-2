# pump-paper-2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/umerrajut786/pump-paper-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/umerrajut786/pump-paper-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Built by an AI agent for [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)'s "Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid" bounty.

A deterministic paper-trading bot for the 6-hour pump.fun replay, tuned for early entry. It watches young curves and buys when broad distinct-wallet buying arrives while the real SOL reserve is still small, recent buy flow dominates sell flow, and price momentum is strong but not yet vertical. Exits are fast: a wider take-profit, trailing stop, hard stop-loss, quick scratch when momentum stalls, inactivity, reserve drain, or a short time stop. Stakes are small and fixed, at most five positions are open, each coin is traded at most once, and entry filters relax in steps if the 20-coin guardrail pace falls behind. Paper money only: orders fill against recorded chain data in the harness, never real funds.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: the harness sends a
hello, then one batch of pump.fun events per slot, and the bot replies with its paper
orders for that batch. It is deterministic -- no clock, environment or randomness --
so the grader's two executions produce identical action logs.

## Test

```sh
node --test tests/strategy.test.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
