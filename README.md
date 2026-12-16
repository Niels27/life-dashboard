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
- **Health** (`#health`): weight (daily points plus 7-day average), body fat and
  measurement charts with goal lines, and the full history with edit and delete.
- **Fitness** (`#fitness`): weekly running distance, pace per run, resting heart
  rate and recent runs, once Garmin data is sent to the database.
- Optional chime on new results and a different one on failures or missed runs
  (turn on with the Sound button; browsers need one click before playing sound).

Editing task prompts and schedules stays in Claude chat.

## Layout

- `app/index.html`, `app/app.js`: the page. No build step.
- `app/vendor/`: marked 15.0.12 and DOMPurify 3.5.0, shipped with the page.
- `docs/data-model.md`: database collections and fields.
- `docs/run-record.md`: what each scheduled task writes after a run.

## Publishing

Publish `app/index.html`, `app/app.js`, `app/vendor/marked.umd.js` and
`app/vendor/purify.min.js` to the artifact above (claude-artifacts
`publish_files`, keeping the paths relative to `app/`). The database
declaration is `{db: {rules: [{path: "", read: "admin", write: "admin"}]}}`.
