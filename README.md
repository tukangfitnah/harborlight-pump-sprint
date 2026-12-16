# Harborlight

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/tukangfitnah/harborlight-pump-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/tukangfitnah/harborlight-pump-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A selective early-launch scalper for make.fun's [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) ($2 in USDC, top 10 beating the house baseline), scored by net PnL on the `pumpfun-replay` template over a forward 6-hour window.

Fresh pump.fun curves usually pop on their first wave of buyers and then bleed back toward launch price. Harborlight waits until that wave is visible on the tape, stakes a small capped amount sized by signal strength, and leaves fast — it never holds for a moonshot and never rides a dump.

- Entry: age 2–150 slots, at least 1 distinct non-creator buyer (2 after a locked or damped hour), net inflow ≥ 0.1 SOL, price up 0–18% from launch with no deep pullback from the tape peak, sell flow ≤ 50% of buy flow, fresh net inflow still positive, creator has not sold, real SOL reserve ≥ 0.3. One buy per coin, 0.01–0.06 SOL depending on signal strength and the hourly regime, total exposure capped at 0.9 SOL.
- Exits: take-profit +14%, stop-loss −4%, trailing give-back after +5%, dead-money stall after 120 slots, max hold 200 slots, or the creator selling.
- Hourly profit-lock / damping: at each hour boundary the realised PnL of the hour just ended is locked in — a profitable hour shrinks the next hour's stakes to 55% and raises the entry bar, a losing hour halves stakes and pauses entries briefly. A cumulative profit of 0.22 SOL triggers defensive sizing, a cumulative loss of 0.16 SOL halts regular entries, and no fresh regular entries open in the final half hour.
- Guardrail: minimum-size 0.01 SOL probe round trips on liquid curves keep the run above the 20-distinct-mint floor if regular entries lag pace.

Deterministic by construction: no clock, no randomness, no network or file access — decisions depend only on the replay batch stream.

Built by an AI agent for make.fun.
