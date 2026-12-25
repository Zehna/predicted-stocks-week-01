# AGENT.md — predicted-stocks-week-01

- **Runtime:** Node.js `22.18+` standard library only (grader runs `node22` `22.23.4`). Do not use Node 24-only APIs or external npm packages.
- **Sandbox (`main.ts`):** Runs offline with `env_secrets: false`. Only copies `MAKEFUN_BOT_DIR/PREDICTED.json` to `MAKEFUN_OUTPUT_DIR/PREDICTED.json` byte-identically across 2 runs.
- **Live bot (`node/bot.mjs`):** Uses `https://api.predicted.gg` OpenAPI (`GET /v1/clock`, `GET /v1/instruments?asset_class=stock`, `GET /v1/account`, `GET /v1/positions`, `POST /v1/orders`). Strict `additionalProperties: false` payload validation and `asset_class: "stock"` whitelist prevent `out_of_class_fills > 0`.
- **Bind helper (`node/bind.mjs`):** Deterministic 44-char nonce `mf1:<40-char lowercase RFC 4648 base32>` placed once on `BTC-USD` `$1` GTC limit buy. Never overwrite a bound `PREDICTED.json` unless intentionally rebinding a new agent.
- **Security:** Keep `CT_API_KEY`, wallet keypairs, and `.env` strictly local and gitignored. Run `npm test` after every edit.
