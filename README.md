[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/renkaiyuan3-cpu/pump-fun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/renkaiyuan3-cpu/pump-fun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

# Pump.fun 6H Paper Bot Sprint — make.fun entry

$2 prize pool (1st $1.00 / 2nd $0.60 / 3rd $0.40). Free entry. Paper money
only; scored by net PnL on 6h of fresh pump.fun chain data starting when the
final phase opens. A place needs net PnL > 0 SOL after all fees.
Entries close **2026-12-09 13:45 Beijing** (05:45 UTC).

## The bot

`main.ts` runs `strategy.ts` (burst sniper) through the kit's SDK shim
(`vendor/makefun-bot.ts`, vendored byte for byte from the kit's
`sdk/ts/makefun-bot.ts`). The grader runs `node /bot/main.ts`.

Idea: most new pump.fun coins bleed out, so the bot only buys a genuine
launch burst early — a fresh curve (10–180 slots after creation) with ≥6 buys
from ≥4 distinct wallets, ≥0.8 SOL net inflow, price already +12% from
creation, no single wallet over 50% of buy SOL. Candidates are ranked by net
inflow so the strongest burst gets a free position slot. One fixed buy of
0.15 SOL per coin, no adding. Exits: take-profit +15%, stop-loss −2%,
trailing stop −22% once +12% up, max hold 900 slots, fade exit on net outflow
< −0.3 SOL over 50 slots. Fully deterministic (no clock, no randomness).

## Backtest (dev window, 24h of Nov 2–3 2026 chain data, kit's own sim)

```
node dev-tools/backtest.ts   # dev-tools/ is NOT part of the repo
```

Result with the submitted parameters: **net −0.91 SOL, 530 fills, 265 coins,
265 round trips, 43 wins, max drawdown 0.09, 15 rejected (slippage only)**.
Two runs are byte-identical (deterministic). The kit's pilot momentum
baseline scores −9.39 SOL on the same window, so this bot loses far less,
but it is still negative on dev data — the dev window is brutal and the
graded window is different (fresh) data, so this is not a prediction for the
final. Guardrails on dev data are met with margin: 265 coins (need ≥20),
drawdown 0.09 (limit 0.50), round trips 0.15 SOL (need ≥0.01 SOL).

Parameter choice: stop-loss was tightened from 0.08 to 0.02 after sweeping
it on the dev window (0.08 → −1.83, 0.06 → −1.64, 0.05 → −1.62,
0.04 → −1.54, 0.03 → −1.34, 0.02 → −0.91; 0.01–0.015 give the same
−0.91, so 0.02 is the knee — further tightening adds nothing). Most coins
bleed from the open, so cutting losers at −2% instead of −8% is what moves
the number; the +15% take-profit is unchanged, so winners still run.

## Wire-protocol smoke test

`node /tmp/pump-smoke.mjs <entry dir>` drives `main.ts` over stdin/stdout
with a synthetic launch burst: exit 0, one reply per batch, and a buy of
0.098 SOL emitted once the burst conditions held (correctly capped at 1% of
real reserves).

## To submit (needs Cameron's GitHub username)

1. Create a new public GitHub repo; copy `main.ts`, `strategy.ts`,
   `vendor/`, `LICENSE` to its root. Do NOT copy `dev-tools/` or the kit.
2. Add `.makefun/owner.json` with the wallet from the kit login, unless the
   repo owner's GitHub login is already linked to the make.fun account.
3. `node cli/makefun.mjs check` then `bundle` (transcripts of the build
   session) then `submit` from the kit — do not submit without the bundle.
