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
| `cache/plan`, `cache/cardio`, `cache/daily`, `cache/finance` | source file | the page, after reading OneDrive |
| `ticks/<YYYY-MM-DD>` | day | the page (daily minimums checkboxes) |
| `config/garmin` | (single) | Claude (id of the Garmin sync trigger) |
| `config/costs` | (single) | the coordinator, from session usage: `{updatedAt, tasks: {<taskId>: {runs, avgUsd, avgTokens?, lastUsd?}}}`, see "Task cost" below |
| `config/body` | (single) | the page (cogwheel on Health): `{fields: [{key, label, value, unit, note?}], updatedAt}`, stable body data (height, wingspan, ...) |
| `done/<taskId>--<itemId>` | item | the page (Done button): `{taskId, itemId, title, doneAt}`; tasks read it, see run-record.md |
| `config/seen` | (single) | the page: `{taskId: ISO time of the newest report read, "bill:YYYY-MM": ISO time the yearly-bills notice was dismissed}`, shared between devices |

## tasks/&lt;taskId&gt;

```json
{"name": "Market open report", "cron": "53 14 * * 1-5", "tz": "Europe/Amsterdam",
 "scheduleText": "Mon-Fri 14:53", "order": 2, "triggerId": "trig_...",
 "graceMin": 90, "activeSince": "2026-12-17T00:00:00Z",
 "enabled": true, "note": "shown when there are no runs or the task is off",
 "page": {"label": "Social events radar page", "url": "https://claude.ai/artifact/..."}}
```

`cron` is a standard 5-field expression evaluated in `tz`; the page uses it
for "next run" and for missed-run detection. Keep it in sync with the trigger.
`hidden: true` leaves the task off the dashboard entirely (list, alerts, bell, sounds); its runs stay in the db.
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

## Sources outside the database

The plan and the Garmin logs stay in the OneDrive health folder
(`Documenten/health/`) and are read by the page through the Microsoft 365
connector (`read_resource` on `file:///<driveId>/Documenten/health/<file>`):

| Key | File | Written by |
|---|---|---|
| `plan` | `workouts.json` | the fitness-plan sessions (not this repo) |
| `cardio` | `logs/cardio.csv` | Garmin sync (`tools/garmin_sync.py`) |
| `daily` | `logs/daily.csv` | Garmin sync |

A run is any cardio row whose `type` contains "run".

## cache/&lt;key&gt;

Last good copy of each source, so the page shows data at once and still works
when the connector is unavailable. The page rewrites a document only when the
file's hash changes.

```json
{"sig": "1a2b3c-48211", "readAt": "2026-12-16T21:05:00Z", "plan": {"...": "workouts.json"}}
{"sig": "...", "readAt": "...", "cols": ["date","time","type","km","min"], "rows": [["2026-12-15","18:02","running","6.2","34"]]}
```

`cache/finance` holds the parsed spreadsheet (`{sig, readAt, fin}`), see below.

## Task cost

Tasks cannot see their own usage; the figures come from the run sessions' usage records and are
written to `config/costs` by whoever can read them (the coordinator), for example once a day:

```json
{"updatedAt": "2026-12-19T20:00:00Z",
 "tasks": {"daily-market-report": {"runs": 8, "avgUsd": 0.42, "avgTokens": 310000, "lastUsd": 0.50}}}
```

`avgUsd` (average cost of one run, USD) is required for a task to show a figure; `runs` is how many
runs the average is over; `avgTokens` (input + output + cache tokens, average per run) and `lastUsd`
are optional. The page shows "about $X a run (N tokens), $Y a week" on each task and "about $Z a
week in total" above the list, where the weekly figure is `avgUsd` times the number of runs the
task's `cron` has in the next 4 weeks, divided by 4. Missing tasks simply show nothing.

## Fitness plan editing

The Fitness tab can change `workouts.json` itself (Microsoft 365 `sharepoint_update_file`):
sets/reps and weight per session item, the order of a session's items (drag handle or arrow
keys), and swapping an exercise with one of its alternatives. Edits are kept as operations in
localStorage (`ld.planOps`) until Save. Save reads the file again (with `?as=file` for its version
and item id when the connector gives them), applies the operations to that fresh copy, rewrites
only the changed blocks in the file's own layout, raises `meta.version` by one and sets
`meta.date`, and writes with `ifVersion` (without a version it re-reads and compares first).

- Reorder renumbers labels; a superset pair (3a/3b) keeps its letters while it stays together,
  and notes that point at a label ("Superset with 3a", "#6") follow the new labels.
- A swap applies to the exercise everywhere it is used. The old main exercise becomes an
  alternative with `why: "Previous main exercise"` and keeps its `cues`; the new main gets the
  alternative's `cues` if it has them (empty otherwise) and its `why`. Swapping back restores
  the original exactly.
- `training-plan.md` is not touched, so its version no longer matches after a dashboard edit.

## Finance (read-only)

Source: OneDrive `Documenten/Administratie/00 Financieel overzicht/Financieel overzicht 2027.xlsx`,
sheets 1-4 (Mijn posten, Overzicht, Beleggen, Instellingen), read as text with `read_resource`
(`startPage: 1, endPage: 4`). The page never writes to the spreadsheet; edit it in Excel.

Model the page applies (Niels's own rule, 2026-12-17): yearly costs are not part of the monthly
budget. They are paid from the December income (winstdeling and other December items marked
certain) plus other yearly income in its month (holiday pay in May). The "Yearly pot" table runs
that pot through the year and shows any shortfall that has to come from the monthly surplus.
Income marked "Onzeker" is left out of the pot. The buffer goal counts the yearly bills per month,
because the December payment stops when the salary does.

## ticks/&lt;YYYY-MM-DD&gt;

```json
{"date": "2026-12-16", "pushups": true, "plank": true}
```

Keys are slugs of the plan's daily-minimum items.

## config/garmin

```json
{"triggerId": "trig_..."}
```

When set (and the page's connector declaration allows Claude Code Remote
`fire_trigger`), the Health tab shows "Sync Garmin now", which fires that trigger.

## Local tasks (tasks/<id> with local: true)
Tasks that run on Niels's PC cannot write run records. The task doc has `local: true`, `localFolder` (OneDrive path below the drive root, for example `Claude Reports/Skills`), optional `staleDays` (default 5) and `scheduleText`. The page lists the folder, takes the newest `YYYY-MM-DD.md`, and shows it as the single report (first `# ` line as title, first `## ` heading as summary). No Run now, Pause or schedule controls. If the newest report is older than `staleDays`, or none is found, the card shows a soft warning (OneDrive may still be syncing); it never raises a bell alert.
