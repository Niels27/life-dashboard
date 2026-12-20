# Run record: how a scheduled task reports to the dashboard

Every scheduled task writes one run record into the dashboard's database as its
**last step**, after its normal output (OneDrive file, artifact update, push).
The dashboard shows the newest record per task, the full report, and the history.
If a task writes nothing for a run that was due, the dashboard marks it
**missed** (red) once the task's grace period (default 90 minutes) has passed.

- Artifact: "Life dashboard", slug `b6f96069-58a7-423a-8e70-a1e26b40e94b`
- Tool: `db_write` from the claude-artifacts connector (load it with ToolSearch
  `select:mcp__claude-artifacts__db_write` if deferred).

## The call

```json
db_write {
  "slug": "b6f96069-58a7-423a-8e70-a1e26b40e94b",
  "ops": [{
    "op": "set",
    "path": "runs/<taskId>--<YYYYMMDDTHHMMZ>",
    "data": {
      "v": 1,
      "taskId": "<taskId>",
      "status": "ok",
      "startedAt": "2026-12-16T13:53:10Z",
      "finishedAt": "2026-12-16T14:04:55Z",
      "title": "Market open report, 16 Dec",
      "summary": "S&P futures +0.4%, NVDA earnings after close",
      "body": "<the full report as Markdown>",
      "links": [{"label": "AI news page", "url": "https://claude.ai/artifact/..."}],
      "file": "Claude Reports/Market/2026-12-16-open.md"
    }
  }]
}
```

## Fields

| Field | Required | Meaning |
|---|---|---|
| `v` | yes | Schema version, `1`. |
| `taskId` | yes | One of the ids below. Must match exactly. |
| `status` | yes | `ok` (report produced), `nothing_new` (ran fine, nothing to report), `warning` (produced a report but something was off, e.g. a source failed), `error` (could not do its job). |
| `startedAt` | yes | ISO 8601 UTC time the run started. Used for ordering and for missed-run detection, so use the real start time. |
| `finishedAt` | yes | ISO 8601 UTC time of this write. |
| `title` | yes | Short heading for this run. |
| `summary` | yes | One line, at most 200 characters, shown in the task list. For `nothing_new` say so ("No new items today."). For `error` say what failed. |
| `body` | no | The full report in Markdown (GitHub-flavoured: headings, lists, tables, links). Keep it under 150 KB. Omit for `nothing_new` if there is nothing to show. Raw HTML, images and non-https links are stripped by the page. |
| `links` | no | Up to 10 `{label, url}`; only `https://` URLs are shown. |
| `file` | no | OneDrive path of the saved report, for reference. |
| `error` | no | Error text, shown in red above the report. Use with `status: "error"` or `"warning"`. |
| `attention` | no | Up to 5 `{text, url?}` items that need the user's attention (for example "DUO payment due 20 Dec"). Each shows in the dashboard's bell until the report is read. Without it, a new `ok` report from the inbox or social task shows its summary there. |
| `items` | no | Action items the user can tick off: up to 30 `{id, title, action?, url?, due?}`. `id` is stable for the same matter across runs (letters, digits, `-`, `_`; for mail use `gmail-<threadId>` with the Gmail API thread id (16 hex characters), not the decimal number in a thread-f web link). `due` is `YYYY-MM-DD`. The dashboard shows them as a To do list with a Done button and lists open ones in the bell. See "Done items" below. |

Document id: `<taskId>--` plus the UTC start time as `YYYYMMDDTHHMMZ`, for
example `runs/market-open-report--20261216T1353Z`. A retry of the same run then
overwrites rather than duplicates.

If the run fails partway, still try to write a record with `status: "error"`
and the reason, so the dashboard shows a failure instead of a silent miss.

## Done items

When the user presses Got it, the page writes `done/<taskId>--<itemId>`
(`itemId` with any character outside `A-Za-z0-9_-` replaced by `_`, cut to 100):

```json
{"taskId": "daily-inbox-check", "itemId": "gmail-1884741318747958014",
 "title": "Coinmerce: add tax details (DAC8)", "doneAt": "2026-12-17T18:50:00Z"}
```

Undo deletes the document. A task that writes `items` reads these before it
reports:

```
db_query(slug, collection: "done", where: [{field: "taskId", op: "==", value: "<taskId>"}], limit: 1000)
```

and leaves out every item whose id is done, and also any item that is the same
matter as a done item's `title` under another id (a reminder in a new mail
thread), unless something material changed (new deadline, new amount, a reply
that asks for something new); then it uses a new id. Done items are not repeated
in `body` either.

## Task ids

| taskId | Task |
|---|---|
| `daily-inbox-check` | Inbox and calendar check |
| `market-open-report` | Market open report |
| `daily-market-report` | Market close report |
| `weekly-market-report` | Weekly market report |
| `hoyo-codes-daily` | Genshin and ZZZ codes |
| `ai-news-report` | AI news report |
| `weekly-social-events-report` | Social events radar |

A new task needs a `tasks/<taskId>` document first (see data-model.md); ask
Claude in the project to register it.

## Turning on missed-run detection

Missed-run alarms only start for a task once its `tasks/<taskId>` document has
`activeSince` set (ISO time). Set it when the task's cloud version starts
writing records, so runs from before that are not reported as missed.

## Prompt snippet for a task

> **Last step: report to the dashboard.** Load `mcp__claude-artifacts__db_write`
> with ToolSearch if needed. Call it with slug
> `b6f96069-58a7-423a-8e70-a1e26b40e94b` and one `set` op at path
> `runs/<taskId>--<start time as YYYYMMDDTHHMMZ in UTC>` with data
> `{v:1, taskId:"<taskId>", status, startedAt, finishedAt, title, summary, body, links, file}`
> as described in docs/run-record.md of the life-dashboard repo. status is
> `ok`, `nothing_new`, `warning` or `error`; summary is one line under 200
> characters; body is the full report in Markdown. Do this even when the run
> found nothing (`nothing_new`) or failed (`error`, with an `error` field).
