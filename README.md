# strum-dtek-probe

Collects DTEK outage data for a few addresses for the Strum app. Every 10 minutes a headless browser opens the DTEK
shutdowns page of each region that has an address, reads the published schedule of every queue and looks up each
address's queue and any outage DTEK reports for that house right now.

The result is encrypted and published as `strum.json` on the `data` branch, replaced on every run. Logs carry counts only.
If DTEK shows a challenge page, that region is skipped for an hour; nothing tries to solve it.

## Secrets

- `STRUM_KEY`: 32 random bytes in base64; the app holds the same key.
- `ADDRESSES`: a JSON array. `region` is one of `kyiv`, `kyiv-region`, `dnipro`, `odesa`; `city`, `street` and `house`
  are written exactly as in the DTEK form; `city` may be left out in Kyiv.

```json
[{ "id": "home", "region": "kyiv-region", "city": "с. Приклад", "street": "вул. Приклад", "house": "1" }]
```

## File

`strum.json` is `{ "v": 1, "alg": "A256GCM-gzip", "iv": "<base64>", "data": "<base64 ciphertext with 16-byte tag>" }`.
Decrypted and unzipped it holds `checkedAt`, `regions` (per region the page's `fact` with `lastUpdated` and
`lastUpdateStatus`, the same shape as outage-data-ua), `addresses` (per id: `found`, `groups`, `outage` with `type`,
`text`, `start`, `end`, and `checkedAt`) and `pause`.
