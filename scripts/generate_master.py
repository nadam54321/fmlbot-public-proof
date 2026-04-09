#!/usr/bin/env python3
"""One-off: evolve the master reference image.

Run from repo root:  python3 scripts/generate_master.py
"""

import os, sys, json, time, requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")
KIE_API_KEY = os.getenv("KIE_API_KEY")
BASE_URL = "https://api.kie.ai/api/v1/jobs"

# Upload LOL converted image to catbox first
def upload(path):
    with open(path, "rb") as f:
        r = requests.post(
            "https://litterbox.catbox.moe/resources/internals/api.php",
            data={"reqtype": "fileupload", "time": "24h"},
            files={"fileToUpload": (os.path.basename(path), f)},
            timeout=60,
        )
    return r.text.strip()

print("Uploading current master reference...")
facepalm_url = upload(str(REPO_ROOT / "references" / "master_v4.png"))
print(f"Master -> {facepalm_url}")

# Regenerate master with proper facepalm emotion - frustrated/disappointed/sad expression
payload = {
    "model": "seedream/4.5-edit",
    "input": {
        "prompt": "Keep the yellow 3D emoji character, the hand covering the face, the blue sweater, and the purple-blue gradient background exactly the same. Change the facial expression to a proper frustrated facepalm: frowning mouth, downturned lips, tired disappointed look. The face should clearly convey exasperation and disappointment, not a neutral expression.",
        "image_urls": [facepalm_url],
        "aspect_ratio": "1:1",
        "quality": "basic",
    },
}

print("Submitting to seedream...")
r = requests.post(
    f"{BASE_URL}/createTask",
    headers={"Authorization": f"Bearer {KIE_API_KEY}", "Content-Type": "application/json"},
    json=payload,
    timeout=30,
)
task_id = r.json()["data"]["taskId"]
print(f"Task: {task_id}")

# Poll
while True:
    r = requests.get(
        f"{BASE_URL}/recordInfo",
        params={"taskId": task_id},
        headers={"Authorization": f"Bearer {KIE_API_KEY}"},
        timeout=30,
    )
    data = r.json()["data"]
    state = data.get("state")
    print(f"  {state}")
    if state == "success":
        result = json.loads(data["resultJson"])
        url = result["resultUrls"][0]
        print(f"Downloading -> {url}")
        img = requests.get(url, timeout=60).content
        out = str(REPO_ROOT / "references" / f"master_v{int(time.time())}.png")
        with open(out, "wb") as f:
            f.write(img)
        print(f"Saved: {out}")
        break
    elif state == "fail":
        print(f"FAILED: {data.get('failMsg')}")
        sys.exit(1)
    time.sleep(3)
