# life-dashboard

Private personal dashboard, published as a Claude artifact with its own database.

- Live page: https://claude.ai/artifact/PbUeWdMiwSTBBQvBBYzNYz (private to the owner)
- Artifact slug: `b6f96069-58a7-423a-8e70-a1e26b40e94b`

## What it shows

- **Overview:** goal tracker and alerts across the top (failed or missed tasks,
  weigh-in not logged, measurements due), the scheduled tasks with status, last
  and next run and a one-line result, a quick daily weigh-in form, and links to
  other Claude pages.
- **Task detail** (`#task-<id>`): every reported run, with the full report rendered.
- **Past days and stats**: the Fitness tab logs "Done" ticks for any of the last 7 days or a picked date; Health has a Body stats section (`config/body`); the Pages list has an editor.
- **Fitness** edits: sets, reps, weights, order and main exercise can be changed and saved back into `workouts.json` (see docs/data-model.md).
- **Finance** (`#finance`): read-only view of the finance spreadsheet in OneDrive (see docs/data-model.md). Upcoming yearly bills also show in the bell.
- **Inbox** (`#inbox`) and **Social** (`#social`): the inbox/calendar and social-events reports in the same view, as tabs.
- **Bell** in the header: failed or missed tasks, unread inbox and social reports, and `attention` items from run records.
- **Health** (`#health`): weight (daily points plus 7-day average), body fat and
  measurement charts with goal lines, the full history with edit and delete, and
  activity from Garmin (weekly running km, pace per run, resting heart rate,
  recent activities) read from the OneDrive Garmin logs.
- **Fitness** (`#fitness`): the training plan from `workouts.json`: today's
  session, daily minimums with checkboxes, running targets, the week plan with
  exercise drawings, and targets.
- Optional chime on new results and a different one on failures or missed runs
  (turn on with the Sound button; browsers need one click before playing sound).

Editing task prompts and schedules stays in Claude chat.

## Layout

- `app/index.html`, `app/app.js`: the page. No build step.
- `app/vendor/`: marked 15.0.12 and DOMPurify 3.5.0, shipped with the page;
  `figures.js`, the exercise drawings from the local fitness dashboard.
- `docs/data-model.md`: database collections and fields.
- `docs/run-record.md`: what each scheduled task writes after a run.

## Publishing

Publish `app/index.html`, `app/app.js` and the files in `app/vendor/` to the
artifact above (claude-artifacts `publish_files`, keeping the paths relative to
`app/`). Capabilities: `{db: {rules: [{path: "", read: "admin", write: "admin"}]},
mcp: [{server: "Microsoft 365", tools: ["read_resource", "sharepoint_update_file"]}, {server: "Claude Code Remote", tools: ["fire_trigger"]}]}`; the viewer asks once
before the page may use the connector.

## Task controls (task detail page)
Run now (two presses, it costs tokens), Pause/Resume and Change schedule use the viewer's own Claude Code Remote connection (`fire_trigger`, `update_trigger`, `list_triggers`, declared). Pause/schedule send `enabled` / `CRON_TZ=Europe/Amsterdam <cron>` to the routine and mirror it into db `tasks/<id>` (`enabled`, `cron`, `tz`, `scheduleText`, `activeSince`). Pause state is read from `list_triggers` on load and every 30 minutes. If Claude refuses the change for a routine, the page shows the refusal; nothing is changed in that case. Not verified from a session: session-side `update_trigger` is refused for these routines, so whether the page's connection is allowed is only known after the first real click.

## Looks (Japanese and classic)
The page has two looks. The Japanese look ("Sumi", hero with Mount Fuji, light and dark) is the CSS block `<style id="sumi-css">` in `app/index.html` plus `app/skin.js`. Switching it off gives the classic look. The small "Look: ..." link at the bottom of every page switches between them; the choice is kept per browser in localStorage (`ld3.skin`). Restore points: git commit 82a0d28 is the last version before the Japanese look existed.
