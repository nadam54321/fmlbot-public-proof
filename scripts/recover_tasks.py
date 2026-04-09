#!/usr/bin/env python3
"""Recover previously generated images from kie.ai using task IDs.

Run from repo root:  python3 scripts/recover_tasks.py
"""
import os, requests, json
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

API_KEY = os.getenv("KIE_API_KEY")
BASE = "https://api.kie.ai/api/v1/jobs"

# Task IDs from earlier successful crypto KOL batch (with new viral master)
TASKS = {
    "vitalik_recovered": "c7fbc1ffe325478436bba068e6e9098c",
    "cz_recovered":       "c4dda8cf87dbc5deb808d982c4d76c5d",
    "balajis_recovered":  "56b6782ff759a07c9e91a557c8934b57",
    "cobie_recovered":    "e59bca39c3dafa8e656fbf4fd45f27f2",
    "saylor_recovered":   "9364a89ec80bcde53c645631ad3a0bd8",
    # Also the good Doc Holliday + SRK from the new master tests
    "docholli_recovered": "6d658be66e179d4ac4536f3825708eb7",
    "srk_recovered":      "ab7ceee901b58e86b066644cce303cf2",
    # Alon v1 (before I messed up the prompt) - the one with the pool background preserved
    "alon_v1":            "e3ec40ea5886dbfca04d6ff0176ffc7f",
    # Alon v2 with gradient
    "alon_v2":            "3bdeba7ebf7675396178e0f6aeb37e21",
}

OUT_DIR = REPO_ROOT / "previews" / "recovered"
OUT_DIR.mkdir(parents=True, exist_ok=True)

for name, tid in TASKS.items():
    try:
        r = requests.get(
            f"{BASE}/recordInfo",
            params={"taskId": tid},
            headers={"Authorization": f"Bearer {API_KEY}"},
            timeout=30,
        )
        data = r.json().get("data") or {}
        state = data.get("state")
        print(f"{name} [{tid}] -> {state}")
        if state != "success":
            print(f"  ! not success, msg={data.get('failMsg','')}")
            continue
        result = json.loads(data["resultJson"])
        urls = result.get("resultUrls", [])
        if not urls:
            print(f"  ! no urls in resultJson")
            continue
        url = urls[0]
        img = requests.get(url, timeout=60)
        if img.status_code != 200:
            print(f"  ! url expired ({img.status_code})")
            continue
        out = str(OUT_DIR / f"{name}.png")
        with open(out, "wb") as f:
            f.write(img.content)
        print(f"  OK -> {out} ({len(img.content)//1024}KB)")
    except Exception as e:
        print(f"{name} FAILED: {e}")
