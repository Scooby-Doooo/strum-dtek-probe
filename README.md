# strum-dtek-probe

Collects DTEK outage data for a few addresses for the Strum app. Every 10 minutes, and right after the address list
changes, a headless browser opens the DTEK shutdowns page of each region that has an address, reads the published
schedule of every queue and looks up each address's queue and any outage DTEK reports for that house right now.

Results go to the `data` branch, replaced on every run:
- `strum.json`: encrypted, for the app;
- `streets/<region>.json` and `streets/index.json`: public settlement and street names, refreshed once a day, so the
  app can suggest names exactly as DTEK writes them.

Logs carry counts only. If DTEK shows a challenge page, that region is skipped for an hour; nothing tries to solve it.

## Key and addresses

- Secret `STRUM_KEY`: 32 random bytes in base64; the app holds the same key.
- `addresses.enc`: the address list, encrypted with that key. The app commits it; by hand:
  `node addresses.mjs seal list.json > addresses.enc` and `node addresses.mjs open addresses.enc`, with `STRUM_KEY` set.
- `addresses-pc.enc`: the same kind of list from Strum for Windows. Both lists are checked.
- Secret `ADDRESSES`: the same list in plain JSON, used only while `addresses.enc` does not exist.

The list is a JSON array. `id` is 1–32 of `a-z`, `0-9`, `-`; `region` is one of `kyiv`, `kyiv-region`, `dnipro`,
`odesa`; `city`, `street` and `house` are written exactly as DTEK writes them; `city` may be left out in Kyiv.

```json
[{ "id": "home", "region": "kyiv-region", "city": "с. Приклад", "street": "вул. Приклад", "house": "1" }]
```

## Files

Encrypted files are `{ "v": 1, "alg": "A256GCM-gzip", "iv": "<base64>", "data": "<base64 ciphertext with 16-byte tag>" }`
over gzipped JSON.

`strum.json` holds `checkedAt`; `regions`, per region the page's `fact` with `lastUpdated` and `lastUpdateStatus`, the
same shape as outage-data-ua; `addresses`, per id `found`, `groups`, `outage` (`type`, `text`, `start`, `end`) and
`checkedAt`; `invalid`, list entries that were skipped, with `index`, `id` and `reason`; and `pause`.

`streets/<region>.json` is `{ "region", "updatedAt", "cities": { "<settlement>": ["<street>", …] } }`.
