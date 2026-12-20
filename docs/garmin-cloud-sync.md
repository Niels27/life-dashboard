# Garmin sync in the cloud

Runs Niels's own `tools/garmin_sync.py` (copied unchanged from
`OneDrive/Documenten/health/tools/garmin_sync.py`) in a cloud session, so the
Garmin logs in OneDrive update without the PC. The Windows task (23:00) can keep
running: both use the same script and merge logic (activities by
`activity_id`, daily rows replaced inside the sync window).

## Pieces

| Piece | Where |
|---|---|
| Script | `tools/garmin_sync.py` in this repo. Keep it identical to the OneDrive copy. |
| Environment | The project's cloud environment (project tasks always run on it; a task cannot pick its own). It needs `personal.connectapi.garmin.com` in Allowed domains and env var `GARMIN_PERSONAL_API_KEY`, both added by Niels in Settings. Every task in the project can then read the key. |
| Scheduled task | "Garmin sync" `trig_01RqG5NWYvi3cCwztanhffJH`, daily 08:47 and 19:47 Europe/Amsterdam, new thread per run, prompt below (stored prompt is the source of truth). |
| Dashboard | `config/garmin {triggerId}` in the db; the Health tab's "Sync Garmin now" fires it with Claude Code Remote `fire_trigger`, then re-reads OneDrive every 3 minutes, 3 times. |

API cost per run: 1 token exchange + 4 GET requests. Garmin allows about 100
requests per short window and answers 429 with `retryInSeconds`, which the
script honours. `PAGE_SIZE` 100 is a page size for the activity list, not a cap.

## Task prompt

```text
Garmin sync (cloud). Refresh Niels's Garmin logs in his OneDrive health folder.
Never print, echo, log or write the value of GARMIN_PERSONAL_API_KEY; only test whether it is set.

1. Note the start time (UTC). If GARMIN_PERSONAL_API_KEY is empty, skip to step 6 with status "error",
   summary "Garmin API key is not set in the Garmin sync environment".
2. pip install -q garmin-connect-personal-api-python==1.1.0
   mkdir -p /tmp/health/tools /tmp/health/logs
   cp <repo>/life-dashboard/tools/garmin_sync.py /tmp/health/tools/
3. With the Microsoft 365 connector, read_resource each file with ?as=file and copy the saved file to /tmp/health/logs/:
   cardio.csv  file:///17DCB4DD624545F0/Documenten/health/logs/cardio.csv?as=file  (itemId 17DCB4DD624545F0!s5d3d045e1f9f477e987bba365a60fbd9)
   daily.csv   file:///17DCB4DD624545F0/Documenten/health/logs/daily.csv?as=file   (itemId 17DCB4DD624545F0!s292f13104ead474795de5abd36bd929e)
   Keep each answer's "version". Record sha256 of both files.
4. cd /tmp/health && TZ=Europe/Amsterdam python3 tools/garmin_sync.py 2>&1 | tail -20   (keep the exit code)
5. If exit 0: for each CSV whose sha256 changed, sharepoint_update_file with driveId 17DCB4DD624545F0, its itemId,
   contentBase64 "sha256:<hex>:/tmp/health/logs/<name>" and ifVersion = the version from step 3.
   If the update is refused because the file changed meanwhile, redo steps 3-5 once.
6. Write the run record (repo docs/run-record.md) with db_write to slug b6f96069-58a7-423a-8e70-a1e26b40e94b:
   path runs/garmin-sync--<YYYYMMDDTHHMMZ of start>, taskId "garmin-sync",
   status ok (files updated) / nothing_new (no change) / error, title "Garmin sync, <d Mon HH:MM> Amsterdam",
   summary from the script's "done:" line (or the error), body = the script's last log lines in a code block.
No other output, no push notification.
```
