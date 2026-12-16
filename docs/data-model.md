# Data model

All data lives in the "Life dashboard" artifact's database
(slug `b6f96069-58a7-423a-8e70-a1e26b40e94b`). Access rule: only the owner and
editors read or write (`{path: "", read: "admin", write: "admin"}`).
Claude reads and writes it with `db_get`, `db_list`, `db_query`, `db_write`.

Limits: 25,000 documents per database, 256 KiB per document.

| Path | One document per | Written by |
|---|---|---|
| `tasks/<taskId>` | scheduled task | Claude (registration) |
| `runs/<taskId>--<YYYYMMDDTHHMMZ>` | task run | the task itself, see run-record.md |
| `health/<YYYY-MM-DD>` | day | the page (weigh-in form) |
| `goals/<id>` | goal | the page (goal dialog) |
| `config/health` | (single) | the page (measurement list) |
| `links/<id>` | linked page | Claude |
| `garmin/<YYYY-MM>` | month | Garmin sync (not connected yet) |

## tasks/&lt;taskId&gt;

```json
{"name": "Market open report", "cron": "53 14 * * 1-5", "tz": "Europe/Amsterdam",
 "scheduleText": "Mon-Fri 14:53", "order": 2, "triggerId": "trig_...",
 "graceMin": 90, "activeSince": "2026-12-17T00:00:00Z",
 "enabled": true, "note": "shown when there are no runs or the task is off"}
```

`cron` is a standard 5-field expression evaluated in `tz`; the page uses it
for "next run" and for missed-run detection. Keep it in sync with the trigger.
`enabled: false` shows the task as not scheduled. Missed-run detection only
applies after `activeSince`.

## health/&lt;YYYY-MM-DD&gt;

```json
{"date": "2026-12-16", "weight": 83.2, "bodyFat": 18.9,
 "m": {"waist": 89.0, "chest": 102.0, "hips": 98.5, "biceps": 35.0, "thigh": 58.0},
 "note": "", "updatedAt": "2026-12-16T07:12:00Z"}
```

Units: kg, %, cm. Every field except `date` is optional. The form replaces the
whole document for that date; measurement keys not in the current list are kept.

## goals/&lt;id&gt;

```json
{"metric": "bodyFat", "target": 15, "deadline": "2027-06-16",
 "startValue": 19.5, "startDate": "2026-12-16", "label": "", "active": true, "order": 0}
```

`metric`: `weight`, `bodyFat`, `m:<measurementKey>`, `runsPerWeek`, `kmPerWeek`.
With a deadline, "on track" compares the current value (7-day average for
weight) with a straight line from start to target; 5% of the distance is
allowed as slack. Weekly goals count the current Monday-Sunday week from
Garmin activities.

## config/health

```json
{"measurements": [{"key": "waist", "label": "Waist (navel)"}],
 "measureEveryDays": 7, "dailyWeigh": true}
```

## links/&lt;id&gt;

```json
{"label": "AI news report", "url": "https://claude.ai/artifact/...", "note": "", "order": 1}
```

## garmin/&lt;YYYY-MM&gt; (planned)

One document per month keeps the document count low.

```json
{"updatedAt": "2026-12-16T22:05:00Z",
 "days": [{"date": "2026-12-16", "steps": 9000, "restingHr": 52, "intensityMin": 40,
           "kcal": 2600, "sleepH": 7.4, "hrv": 61}],
 "activities": [{"id": "123", "date": "2026-12-15", "type": "running",
                 "distanceKm": 6.2, "durationMin": 34, "paceSecPerKm": 329,
                 "avgHr": 151, "maxHr": 172, "kcal": 450}]}
```

A run is any activity whose `type` contains "run". The sync should rewrite the
current and previous month on each run.
