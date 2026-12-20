# Garmin sync on GitHub Actions

Workflow `.github/workflows/garmin-sync.yml` runs daily 07:47 UTC (and on demand) with no Claude session (cost 0).
It downloads `logs/cardio.csv` and `logs/daily.csv` from OneDrive (`Documenten/health/logs`), runs `tools/garmin_sync.py`,
uploads them back and writes `garmin_sync_status.json` next to them (status, finishedAt, runUrl, costUsd 0) for the dashboard.

## Secrets (repo Settings > Secrets and variables > Actions > New repository secret)
- `GARMIN_PERSONAL_API_KEY`: same key as in the cloud environment.
- `MS_CLIENT_ID`, `MS_REFRESH_TOKEN`: OneDrive access, created once:
  1. https://entra.microsoft.com > App registrations > New registration. Name "life-dashboard-sync",
     account type "Personal Microsoft accounts only" (or "any directory and personal"), no redirect URI.
  2. Authentication > Advanced settings > "Allow public client flows" = Yes > Save.
  3. API permissions > Add > Microsoft Graph > Delegated > `Files.ReadWrite` and `offline_access`.
  4. Copy "Application (client) ID" = `MS_CLIENT_ID`.
  5. Locally: `MS_CLIENT_ID=<id> python tools/onedrive_sync.py auth`, open the shown link, enter the code, sign in.
     The printed refresh token = `MS_REFRESH_TOKEN`. The token stays valid as long as it is used within 90 days; the daily run keeps it alive.
