# predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Zehna/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Zehna/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Zero-dependency Node.js 22+ US equities trading bot for `predicted-stocks-week-01` (`MPPM(gamma=10)` risk-adjusted scoring, trailing profit ratchet, session-flat execution, strict stock purity, and offline byte-identical `PREDICTED.json` sandbox entrypoint).

> **ROI & Risk Notice (verified 2026-12-25):** 2 of 5 NYSE sessions (Dec 23–24) have already elapsed (counted as flat `0%` days). With 1,356+ submissions and Rank 25 already at `MPPM(gamma=10) = 3.56` (`+3.11%` return), the fixed `+0.75%` hard profit cap from the baseline PDF cannot mathematically reach Top 25 (3 × `+0.75%` + 2 flat days = `MPPM 1.0725`). Default mode `mppm-trail` removes the hard upside cap in favor of a trailing ratchet while keeping the `-0.75%` left-tail stop and fill-pacing guard for `window_fills >= 10`.

## Strategy Profiles (`STRATEGY_MODE`)
| Mode | Gross Cap | Daily Stop | Profit Lock | Notes |
| --- | --- | --- | --- | --- |
| `mppm-trail` *(default)* | 50% | `-0.75%` | Trigger `+0.75%`, trail `0.35%` | Uncapped upside, cuts left-tail drawdown |
| `balanced` | 50% | `-0.75%` | Hard cap `+0.75%` | Matches PDF baseline report |
| `mppm-push` | 90% | `-1.25%` | Trigger `+1.50%`, trail `0.60%` | Higher tail risk; aimed at high-rank push |

## NYSE Session Schedule (EST -> WIB)
- **21:30–21:45 WIB (09:30–09:45 ET):** Opening noise filter (no new entries)
- **21:45–03:45 WIB (09:45–15:45 ET):** Active execution window (remaining sessions: Dec 28, 29, 30, 2026)
- **03:45–04:00 WIB (15:45–16:00 ET):** Mandatory session-flat (3-attempt retry)
- **Dec 24 early close (`13:00 ET`) & Dec 25 Christmas closure** handled automatically via `America/New_York` clock + live `/v1/clock`.

## Run it
```sh
# 1. Offline unit tests (Node 22.18+ stdlib only)
npm test

# 2. Configure local secrets (never committed)
cp .env.example .env

# 3. Bind fresh predicted.gg agent once (24/7 resting BTC-USD $1 limit buy)
npm run bind

# 4. Verify Genesis Lock, avatar, display name, and PREDICTED.json
npm run preflight

# 5. Live bot (defaults to DRY_RUN=1; set DRY_RUN=0 for real paper orders)
npm run bot

# 6. Sandbox entrypoint check
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=/tmp/out npm run sandbox
```

## Pre-Submit Checklist
- Fresh `predicted.gg` agent (`created_at >= 2026-12-23T02:00:00Z`, `pre_window_fills == 0`) with custom logical name (<= 40 chars) and PNG/JPEG/WebP avatar (<= 512 KiB, non-SVG).
- Real bound `PREDICTED.json` committed at repo root (`handle`, `order`, `receipt`).
- Solana wallet linked on `make.fun` (escrow signature required).
- Public GitHub repo (`Zehna/predicted-stocks-week-01`) created after `2026-12-23T04:13:00Z` with README badges, GitHub About linking `make.fun`, and MIT `LICENSE`.
- `window_fills >= 10`, `>= 80%` orders tagged `mf1.<commit8>.<n>`, `out_of_class_fills == 0`.
- Transcript bundle built with `node cli/makefun.mjs bundle` and checked with `node cli/makefun.mjs check`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
