"""Minimal OneDrive (Microsoft Graph) helper for the GitHub Actions Garmin sync.

Commands:
  auth                     one-time device-code login, prints the refresh token
  download <local> <remote>   fetch a file (missing remote file = no local file)
  upload   <local> <remote>   replace a file

Remote paths are relative to the OneDrive root, e.g. Documenten/health/logs/daily.csv.
Env: MS_CLIENT_ID (always), MS_REFRESH_TOKEN (download/upload). Standard library only.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

AUTHORITY = "https://login.microsoftonline.com/consumers/oauth2/v2.0"
GRAPH = "https://graph.microsoft.com/v1.0/me/drive/root:"
SCOPE = "Files.ReadWrite offline_access"


def _post(url: str, data: dict[str, str]) -> dict:
    req = urllib.request.Request(url, data=urllib.parse.urlencode(data).encode())
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as exc:
        return json.loads(exc.read() or b"{}")


def access_token() -> str:
    """Exchange the refresh token for an access token."""
    res = _post(f"{AUTHORITY}/token", {
        "client_id": os.environ["MS_CLIENT_ID"],
        "grant_type": "refresh_token",
        "refresh_token": os.environ["MS_REFRESH_TOKEN"],
        "scope": SCOPE,
    })
    if "access_token" not in res:
        raise SystemExit(f"token refresh failed: {res.get('error')}: {res.get('error_description')}")
    return res["access_token"]


def _item_url(remote: str) -> str:
    return f"{GRAPH}/{urllib.parse.quote(remote)}:/content"


def download(local: Path, remote: str) -> None:
    req = urllib.request.Request(_item_url(remote), headers={"Authorization": f"Bearer {access_token()}"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = resp.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            print(f"{remote}: not found, starting without it")
            return
        raise
    local.parent.mkdir(parents=True, exist_ok=True)
    local.write_bytes(data)
    print(f"downloaded {remote} ({len(data)} bytes)")


def upload(local: Path, remote: str) -> None:
    req = urllib.request.Request(
        _item_url(remote), data=local.read_bytes(), method="PUT",
        headers={"Authorization": f"Bearer {access_token()}", "Content-Type": "application/octet-stream"},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        resp.read()
    print(f"uploaded {remote}")


def auth() -> None:
    client_id = os.environ["MS_CLIENT_ID"]
    dc = _post(f"{AUTHORITY}/devicecode", {"client_id": client_id, "scope": SCOPE})
    print(dc["message"], flush=True)
    while True:
        time.sleep(int(dc.get("interval", 5)))
        res = _post(f"{AUTHORITY}/token", {
            "client_id": client_id,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            "device_code": dc["device_code"],
        })
        if "refresh_token" in res:
            print("\nMS_REFRESH_TOKEN (keep secret):\n" + res["refresh_token"])
            return
        if res.get("error") != "authorization_pending":
            raise SystemExit(f"login failed: {res}")


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "auth":
        auth()
    elif cmd == "download" and len(sys.argv) == 4:
        download(Path(sys.argv[2]), sys.argv[3])
    elif cmd == "upload" and len(sys.argv) == 4:
        upload(Path(sys.argv[2]), sys.argv[3])
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
