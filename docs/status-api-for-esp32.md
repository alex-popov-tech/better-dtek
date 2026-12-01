# DTEK outage status API — usage for the ESP32 notifier

How to ask the better-dtek service whether DTEK reports an outage for one building, and what to post to Telegram when that changes. Written for the firmware in `esp32-grid-status-bot`.

## Request

```
GET https://dtek.oleksandrp.com/api/status?region=<region>&city=<city>&street=<street>&building=<building>
```

| Parameter  | Required | Value                                                                                      |
| ---------- | -------- | ------------------------------------------------------------------------------------------ |
| `region`   | yes      | one of `kem`, `krem`, `oem`, `dnem`, `dem`                                                 |
| `city`     | yes      | exactly as DTEK spells it, e.g. `м. Одеса`                                                 |
| `street`   | yes      | exactly as DTEK spells it, e.g. `вул. Педагогічна`                                         |
| `building` | yes here | building number as DTEK spells it, e.g. `25/39`. Narrows the response to this one building |

- All values are UTF-8 and must be percent-encoded in the URL (Cyrillic, spaces, dots and `/` included). `м. Одеса` becomes `%D0%BC.%20%D0%9E%D0%B4%D0%B5%D1%81%D0%B0`. Since the address is fixed, the encoded query string can be a compile-time constant in `secrets.h`.
- No authentication and no special headers. HTTPS only; the certificate is a public one, so the ESP-IDF certificate bundle (`esp_crt_bundle_attach`) verifies it.
- Do not send `Accept-Encoding`. The body then arrives uncompressed with a `Content-Length` header.
- Without `building` the same endpoint returns every building of the street (several kilobytes). Always send it.

## Successful response: HTTP 200

`Content-Type: application/json`, about 550 bytes. Budget a 2 KB buffer.

No outage:

```json
{
	"city": "м. Одеса",
	"street": "вул. Педагогічна",
	"buildings": { "25/39": { "group": "GPV3.2" } },
	"schedules": { "GPV3.2": { "2": [{ "from": 0, "to": 10, "status": "yes" }], "3": [] } },
	"tomorrowUpdated": true,
	"fetchedAt": 1796161549174
}
```

Outage reported:

```json
{
	"city": "м. Одеса",
	"street": "вул. Педагогічна",
	"buildings": {
		"25/39": {
			"group": "GPV3.2",
			"outage": { "type": "emergency", "from": "19:04 28.11.2026", "to": "22:30 28.11.2026" }
		}
	},
	"schedules": {},
	"tomorrowUpdated": true,
	"fetchedAt": 1796161549174
}
```

### Fields the firmware needs

| Path                               | Type   | Meaning                                                               |
| ---------------------------------- | ------ | --------------------------------------------------------------------- |
| `buildings`                        | object | exactly one key: the requested building, spelled as in the request    |
| `buildings.<building>.outage`      | object | present only while DTEK reports an outage. **Absent means no outage** |
| `buildings.<building>.outage.type` | string | `emergency`, `stabilization` or `planned`                             |
| `buildings.<building>.outage.from` | string | start, `HH:MM DD.MM.YYYY`, Kyiv local time                            |
| `buildings.<building>.outage.to`   | string | expected end, same format. DTEK moves it while the outage lasts       |

The simplest robust read: take the first (only) child of `buildings` rather than looking the key up by name, then check whether it has an `outage` object with string `type`, `from` and `to`.

### Fields to ignore

- `buildings.<building>.group` — schedule group id; may be absent.
- `schedules` — planned hourly schedule for that group (today and tomorrow, keyed by day of week `"1"`–`"7"`). Variable size, may be `{}`.
- `tomorrowUpdated` (boolean, may be absent), `fetchedAt` (Unix ms), `city`, `street`.

New fields may be added later; ignore anything unknown.

## Error responses

Every error body is JSON of the form `{"error":"<CODE>","message":"<Ukrainian text>"}`.

| HTTP | `error`                                                            | When                                                                     |
| ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 400  | `VALIDATION_ERROR`                                                 | a parameter is missing, empty, or `region` is not a known code           |
| 404  | `BUILDING_NOT_FOUND`                                               | the building is not in DTEK's list for that street (typo or DTEK glitch) |
| 401  | `SESSION_ERROR`                                                    | the service's DTEK session was rejected                                  |
| 502  | `PARSE_ERROR`                                                      | DTEK returned something unreadable                                       |
| 503  | `NETWORK_ERROR`, `KV_ERROR`, `REGION_UNAVAILABLE`, `SESSION_ERROR` | DTEK or the service's data is temporarily unavailable                    |
| 5xx  | any                                                                | other upstream failures (the service passes DTEK's own status through)   |

**Rule: anything other than HTTP 200 with a parsable body containing `buildings` with one entry means "no information".** Keep the previous state, post nothing, try again at the next poll. Never treat an error, a timeout or a malformed body as "outage cleared".

A 400 or 404 that persists means the address in `secrets.h` is wrong; worth one message to the service bot, not the public channel.

## Timing

- The service asks DTEK live on each request, behind a 2-minute cache. Polling faster than every 2 minutes gains nothing. **Poll every 120 s.**
- Normal response time is under 1 s; the service retries DTEK internally, so a bad case takes noticeably longer. Use a 20 s HTTP timeout.
- The service's DTEK session is renewed by a job every ~20 minutes. Occasional 401/503 answers for a few minutes around a failed renewal are normal.

## What to post

Same texts as the bot being replaced (`acapulko`), to the public grid channel:

| Change                                            | Message                                                        |
| ------------------------------------------------- | -------------------------------------------------------------- |
| outage appears, or its `type`/`from`/`to` changes | `👷⚠️ ДТЕК: зафіксоване аварійне відключення з <from> до <to>` |
| outage disappears                                 | `👷✅ ДТЕК: аварійне відключення за адресою відсутнє`          |

- In the message the dates are printed date first: API `19:04 28.11.2026` → message `28.11.2026 19:04`. Swap the two space-separated parts; no date parsing is needed.
- The wording says "аварійне" for every outage type; that is how the current bot behaves.
- "Changed" means the triple (`type`, `from`, `to`) differs from the last one posted, compared as plain strings, or an outage appeared/disappeared. A moved end time is a change and gets its own message.

### State rules

- Keep the last posted state in NVS: a flag "outage present" plus the three strings (`type` ≤ 16 bytes, `from`/`to` are 16 characters each).
- Save it when Telegram accepts the message, not before, so a message lost to a restart is sent again.
- First run with nothing saved: record the current state and post nothing.
- After a reboot, compare the first successful reading with the saved state and post only if it differs.
