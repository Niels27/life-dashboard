"""Write logs/garmin_sync_status.json (read by the dashboard's Garmin card). Usage: write_sync_status.py <ok|failed> <run_url>"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(__file__).resolve().parent.parent / "logs" / "garmin_sync_status.json"
out.parent.mkdir(exist_ok=True)
out.write_text(json.dumps({
    "status": sys.argv[1],
    "finishedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "runUrl": sys.argv[2],
    "runner": "github-actions",
    "costUsd": 0,
}, indent=2))
