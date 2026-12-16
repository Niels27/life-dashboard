"""Sync Garmin Connect data into the CSV logs of this health folder.

Uses Garmin's official Personal API client (garmin-connect-personal-api-python).
The API key is read from ~/.config/garmin/connect-personal-api-key, outside
OneDrive, so no credentials end up in this folder.

Writes:
  logs/cardio.csv  one row per activity (walks excluded: they are covered by
                   daily steps). New Garmin activities are added by
                   activity_id; manually entered rows are kept unchanged.
  logs/daily.csv   one row per day: steps, resting HR, intensity minutes,
                   calories, sleep, HRV. Rows inside the sync window are
                   replaced, because Garmin keeps updating the current day.

Usage:
  python tools/garmin_sync.py                    # since last sync (first run: 365 days)
  python tools/garmin_sync.py --since 2026-06-01 # explicit start date
"""

from __future__ import annotations

import argparse
import csv
import json
import logging
import sys
import time
from collections.abc import Callable, Iterator
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from garmin_personal_api import (
    GarminPersonalApiClient,
    PersonalApiAuthenticator,
    resolve_api_key,
)
from garmin_personal_api.errors import HttpError

LOGGER = logging.getLogger("garmin_sync")

HEALTH_DIR = Path(__file__).resolve().parent.parent
CARDIO_CSV = HEALTH_DIR / "logs" / "cardio.csv"
DAILY_CSV = HEALTH_DIR / "logs" / "daily.csv"

CARDIO_FIELDS = [
    "date", "time", "activity", "distance_km", "duration_min", "avg_speed_kmh",
    "avg_hr", "max_hr", "calories", "effort_1_10", "source", "activity_id", "notes",
]
DAILY_FIELDS = [
    "date", "steps", "resting_hr", "intensity_moderate_min", "intensity_vigorous_min",
    "active_kcal", "total_kcal", "sleep_h", "deep_sleep_h", "hrv_last_night_ms",
]

FIRST_RUN_DAYS = 365
# Days re-fetched before the last synced date, so late watch syncs are picked up.
OVERLAP_DAYS = 3
# Range size per request for daily endpoints. The API does not document a
# maximum range, so stay conservative.
CHUNK_DAYS = 28
PAGE_SIZE = 100
# The API allows ~100 requests per short window and answers 429 with a
# "retryInSeconds" hint. Large backfills hit this, so wait and retry.
MAX_RATE_LIMIT_RETRIES = 5
DEFAULT_RETRY_SECONDS = 60


def call_with_retry(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Call an API method, sleeping and retrying when Garmin returns HTTP 429.

    Raises the last HttpError once MAX_RATE_LIMIT_RETRIES is exceeded, and any
    non-429 error immediately.
    """
    for attempt in range(1, MAX_RATE_LIMIT_RETRIES + 1):
        try:
            return fn(*args, **kwargs)
        except HttpError as exc:
            if exc.status_code != 429 or attempt == MAX_RATE_LIMIT_RETRIES:
                raise
            try:
                wait = int(json.loads(exc.response_text).get("retryInSeconds", DEFAULT_RETRY_SECONDS))
            except (ValueError, TypeError, AttributeError):
                wait = DEFAULT_RETRY_SECONDS
            LOGGER.warning("rate limited (attempt %d), waiting %ds", attempt, wait + 1)
            time.sleep(wait + 1)
    raise AssertionError("unreachable")


def read_csv(path: Path) -> list[dict[str, str]]:
    """Read a CSV log into a list of row dicts; an absent file gives no rows."""
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def write_csv(path: Path, fields: list[str], rows: list[dict[str, Any]]) -> None:
    """Write rows sorted by date (and time), via a temp file so a crash cannot truncate the log."""
    rows = sorted(rows, key=lambda r: (r.get("date", ""), r.get("time", "")))
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    tmp.replace(path)


def date_chunks(start: date, end: date, size: int = CHUNK_DAYS) -> Iterator[tuple[date, date]]:
    """Yield inclusive (start, end) date ranges of at most `size` days."""
    cur = start
    while cur <= end:
        chunk_end = min(cur + timedelta(days=size - 1), end)
        yield cur, chunk_end
        cur = chunk_end + timedelta(days=1)


def default_since(today: date) -> date:
    """Start from a few days before the latest date in daily.csv, or a year back on first run."""
    dates = [r["date"] for r in read_csv(DAILY_CSV) if r.get("date")]
    if not dates:
        return today - timedelta(days=FIRST_RUN_DAYS)
    return date.fromisoformat(max(dates)) - timedelta(days=OVERLAP_DAYS)


def _round(value: float | None, digits: int) -> float | str:
    return "" if value is None else round(value, digits)


def activity_to_row(act: dict[str, Any]) -> dict[str, Any]:
    """Map one activity from the activity search endpoint to a cardio.csv row."""
    start = datetime.strptime(act["startTimeLocal"], "%Y-%m-%d %H:%M:%S")
    distance_m = act.get("distance")
    duration_s = act.get("duration")
    speed_ms = act.get("averageSpeed")
    return {
        "date": start.date().isoformat(),
        "time": start.strftime("%H:%M"),
        "activity": (act.get("activityType") or {}).get("typeKey", "unknown"),
        "distance_km": _round(distance_m / 1000 if distance_m else None, 2),
        "duration_min": _round(duration_s / 60 if duration_s else None, 1),
        "avg_speed_kmh": _round(speed_ms * 3.6 if speed_ms else None, 1),
        "avg_hr": _round(act.get("averageHR"), 0),
        "max_hr": _round(act.get("maxHR"), 0),
        "calories": _round(act.get("calories"), 0),
        "effort_1_10": "",
        "source": "garmin",
        "activity_id": str(act["activityId"]),
        "notes": act.get("activityName") or "",
    }


def fetch_activities(client: GarminPersonalApiClient, start: date, end: date) -> list[dict]:
    """Fetch all activities in [start, end], following pagination."""
    activities: list[dict] = []
    offset = 0
    while True:
        page = call_with_retry(
            client.search_activities,
            start=offset, limit=PAGE_SIZE,
            start_date=start.isoformat(), end_date=end.isoformat(),
        ) or []
        activities.extend(page)
        LOGGER.info("activities page offset=%d got=%d", offset, len(page))
        if len(page) < PAGE_SIZE:
            return activities
        offset += PAGE_SIZE


def sync_cardio(client: GarminPersonalApiClient, start: date, end: date) -> int:
    """Add new non-walking Garmin activities to cardio.csv. Returns the number added."""
    rows = read_csv(CARDIO_CSV)
    known_ids = {r["activity_id"] for r in rows if r.get("activity_id")}
    added = 0
    for act in fetch_activities(client, start, end):
        row = activity_to_row(act)
        if "walk" in row["activity"] or row["activity_id"] in known_ids:
            continue
        rows.append(row)
        known_ids.add(row["activity_id"])
        added += 1
    write_csv(CARDIO_CSV, CARDIO_FIELDS, rows)
    return added


def _fetch_by_chunk(fetch: Callable[[str, str], Any], start: date, end: date, label: str) -> list:
    """Call a (start_date, end_date) endpoint per chunk and concatenate list results."""
    out: list = []
    for a, b in date_chunks(start, end):
        result = call_with_retry(fetch, a.isoformat(), b.isoformat())
        if isinstance(result, dict):
            result = result.get("data") or []
        out.extend(result or [])
        LOGGER.info("%s %s..%s got=%d", label, a, b, len(result or []))
    return out


def _hours(seconds: float | None) -> float | str:
    return "" if not seconds else round(seconds / 3600, 2)


def sync_daily(client: GarminPersonalApiClient, start: date, end: date) -> int:
    """Replace daily.csv rows for [start, end] with fresh Garmin data. Returns rows written."""
    days: dict[str, dict[str, Any]] = {}

    for s in _fetch_by_chunk(client.get_daily_summaries, start, end, "daily-summaries"):
        steps = ((s.get("movement") or {}).get("steps") or {}).get("value")
        hr = s.get("heartRate") or {}
        im = s.get("intensityMinutes") or {}
        kcal = s.get("calories") or {}
        days[s["calendarDate"]] = {
            "date": s["calendarDate"],
            "steps": steps if steps is not None else "",
            "resting_hr": hr.get("restingValue", ""),
            "intensity_moderate_min": im.get("moderate", ""),
            "intensity_vigorous_min": im.get("vigorous", ""),
            "active_kcal": kcal.get("burnedActive", ""),
            "total_kcal": kcal.get("burnedTotal", ""),
            "sleep_h": "", "deep_sleep_h": "", "hrv_last_night_ms": "",
        }

    for s in _fetch_by_chunk(client.get_daily_sleep_summaries, start, end, "sleep-summaries"):
        day = s.get("calendarDate")
        if day in days and s.get("sleepTimeSeconds"):
            days[day]["sleep_h"] = _hours(s["sleepTimeSeconds"])
            days[day]["deep_sleep_h"] = _hours(s.get("deepSleepSeconds"))

    for s in _fetch_by_chunk(client.get_daily_hrv_summaries, start, end, "hrv-summaries"):
        day = s.get("calendarDate")
        if day in days and s.get("lastNightAvg") is not None:
            days[day]["hrv_last_night_ms"] = s["lastNightAvg"]

    window = {(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)}
    kept = [r for r in read_csv(DAILY_CSV) if r.get("date") not in window]
    write_csv(DAILY_CSV, DAILY_FIELDS, kept + list(days.values()))
    return len(days)


def main() -> int:
    """Parse arguments, authenticate with the Personal API key and run both syncs."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", type=date.fromisoformat, help="start date YYYY-MM-DD")
    parser.add_argument("--until", type=date.fromisoformat, default=date.today(), help="end date, default today")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    since = args.since or default_since(args.until)
    if since > args.until:
        LOGGER.error("--since %s is after --until %s", since, args.until)
        return 2

    t0 = time.monotonic()
    LOGGER.info("sync window %s..%s", since, args.until)
    try:
        with PersonalApiAuthenticator() as auth:
            token = auth.obtain_token(resolve_api_key())
        with GarminPersonalApiClient(token.access_token) as client:
            added = sync_cardio(client, since, args.until)
            days = sync_daily(client, since, args.until)
    except Exception:
        LOGGER.exception("Garmin sync failed for window %s..%s", since, args.until)
        return 1
    LOGGER.info("done: %d new activities, %d days updated, %.1fs", added, days, time.monotonic() - t0)
    return 0


if __name__ == "__main__":
    sys.exit(main())
