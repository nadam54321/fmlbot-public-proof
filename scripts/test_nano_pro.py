#!/usr/bin/env python3
"""Test nano-banana-pro on any input to compare preservation vs seedream.

Run from repo root:  python3 scripts/test_nano_pro.py
"""
import os, sys, json, time, requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")
API_KEY = os.getenv("KIE_API_KEY")
BASE = "https://api.kie.ai/api/v1/jobs"

MASTER_REF = "https://litter.catbox.moe/wci74v.png"  # v4 master
PROMPT = "Recreate the person in the first image as a 3D facepalm emoji in the style and pose of the second image."

def upload(path):
    with open(path, "rb") as f:
        r = requests.post(
            "https://litterbox.catbox.moe/resources/internals/api.php",
            data={"reqtype": "fileupload", "time": "24h"},
            files={"fileToUpload": (os.path.basename(path), f)},
            timeout=60,
        )
    return r.text.strip()

def run(input_path, output_path):
    print(f"\n[nano-banana-pro] {input_path}")
    input_url = upload(input_path)
    print(f"  uploaded: {input_url}")

    payload = {
        "model": "nano-banana-pro",
        "input": {
            "prompt": PROMPT,
            "image_input": [input_url, MASTER_REF],
            "aspect_ratio": "1:1",
            "resolution": "1K",
            "output_format": "png",
        },
    }

    r = requests.post(
        f"{BASE}/createTask",
        headers={"Authorization": f"Bearer {API_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30,
    )
    resp = r.json()
    if resp.get("code") != 200:
        print(f"  ERROR: {resp}")
        return
    tid = resp["data"]["taskId"]
    print(f"  task: {tid}")

    start = time.time()
    while True:
        if time.time() - start > 300:
            print("  TIMEOUT")
            return
        r = requests.get(
            f"{BASE}/recordInfo",
            params={"taskId": tid},
            headers={"Authorization": f"Bearer {API_KEY}"},
            timeout=30,
        )
        data = r.json()["data"]
        state = data.get("state")
        print(f"  [{int(time.time() - start)}s] {state}")
        if state == "success":
            result = json.loads(data["resultJson"])
            url = result["resultUrls"][0]
            img = requests.get(url, timeout=60).content
            with open(output_path, "wb") as f:
                f.write(img)
            print(f"  SAVED: {output_path}")
            return
        if state == "fail":
            print(f"  FAILED: {data.get('failMsg')}")
            return
        time.sleep(3)

if __name__ == "__main__":
    in_path = sys.argv[1] if len(sys.argv) > 1 else str(REPO_ROOT / "previews" / "brianarmstrong_in.png")
    out_path = sys.argv[2] if len(sys.argv) > 2 else str(REPO_ROOT / "previews" / f"{Path(in_path).stem}_nanopro.png")
    run(in_path, out_path)
