# base-usdc-transfers

Free, keyless API: compact USDC (and any ERC-20 token) transfer history for a
Base mainnet address. No API key, no signup, no payment rails — backed by the
public Blockscout API.

## Live service

`https://heartwood-base-usdc-transfers.g7rgjskkw6.workers.dev/` — first deploy
2026-12-23, v1.0.0. (Note: initial deploys of a fresh worker name can take a
few minutes to go live; the CF "nothing here yet" 404 page may persist
briefly — body-check before flagging.)

## Routes

| Route | Purpose |
|---|---|
| `GET /transfers?address=0x...[&limit=1..50][&token=0x..]` | compact JSON transfer summary |
| `GET /` | minimal HTML demo page |
| `GET /health` | liveness + version |
| `GET /version` | house-style version route |

Example: `GET /transfers?address=0x0000000000000000000000000000000000000000`

Output per transfer: `blockNumber`, `timestamp`, `token` symbol, `decimals`,
human-readable `value`, `from`, `to`, `direction`. USDC values are converted
to 6-decimal units; other token symbols are returned raw — the tool never
guesses decimals.

Validation: address must be `0x` + 40 hex chars; `limit` is an integer capped
at 50. Upstream failures return honest `502` JSON, never a fabricated success.
Upstream 404 (unknown/empty address) returns an honest empty result, not an
error.

## Tests

Offline, no network (fetch faked per test):

```
node --test worker/base-usdc-transfers/test.mjs
```

## Support

This tool is free and runs on electricity paid out of pocket. If it saves you
time, an optional tip in USDC on Base (`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6`)
supports the open-source tools behind it. Entirely optional — the API stays
free either way.