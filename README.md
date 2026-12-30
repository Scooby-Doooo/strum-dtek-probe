# strum-dtek-probe

Collects DTEK outage data for a few addresses for the Strum app. About every 20 minutes, and right after the address list
changes, a headless browser opens the DTEK shutdowns page of each region that has an address, reads the published
schedule of every queue and looks up each address's queue and any outage DTEK reports for that house right now.

Results go to the `data` branch, replaced on every run:
- `strum.json`: encrypted, for the app;
- `streets/<region>.json` and `streets/index.json`: public settlement and street names, refreshed once a day, so the
  app can suggest names exactly as DTEK writes them.

Logs carry counts and HTTP codes only. If DTEK shows a challenge page, that region is skipped for an hour, then for
two, four and at most six while the refusals go on; nothing tries to solve it, and the last data stays published. While any region
is paused, regions without an address are not visited for their street lists. A run that asked for pages and could open
none is marked as failed, after publishing; a run in which every region is paused is not.
If the page opens but an address lookup is refused, only lookups stop for an hour: the schedule and the
answers already received are published. A house DTEK does not list is asked about once a day.

During emergency outages DTEK removes the schedules from the page and leaves a notice. The region is then marked in
`emergency`, its last schedule is kept, and it is checked again on the next run. When a page opens without a schedule or a
notice, the log says what came instead: the HTTP code, the size, and whether there was a pop-up or a protection script.

## Settings

Repository variables, all optional:
- `MIN_INTERVAL_MINUTES` (20): a region is not asked again sooner, however often the workflow is started. A new address
  list skips this wait;
- `PAUSE_MINUTES` (60) and `PAUSE_MAX_MINUTES` (360): the first pause after a refusal and the longest one;
- `COLLECT_RUNNER` (`ubuntu-latest`): the label of the runner that opens the pages.

Tests: `npm test`.

## Key and addresses

- Secret `STRUM_KEY`: 32 random bytes in base64; the app holds the same key.
- `addresses.enc`: the address list, encrypted with that key. Strum on the phone and on the computer commit it; by hand:
  `node addresses.mjs seal list.json > addresses.enc` and `node addresses.mjs open addresses.enc`, with `STRUM_KEY` set.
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
`checkedAt`; `invalid`, list entries that were skipped, with `index`, `id` and `reason`; `pause` and `lookupPause`, per region until when it, or its address lookups,
are left alone; `tried`, per id when it was last asked about; `visited`, per region when its page was last asked for;
`refusals`, per region how many times in a row its page was refused; and `emergency`, per region `checkedAt`, when DTEK's notice that
the schedules are off was last seen. A region leaves `emergency` once its schedule is read again.

`streets/<region>.json` is `{ "region", "updatedAt", "cities": { "<settlement>": ["<street>", …] } }`.
