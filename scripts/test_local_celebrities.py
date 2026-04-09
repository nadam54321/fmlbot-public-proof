#!/usr/bin/env python3
"""Test fml-generate-pfp PFP mode with locally-stored celebrity photos.

Uploads each local image to catbox temp host, submits to fml-generate-pfp,
polls for results, downloads, and saves comparison.

Run from repo root:  python3 scripts/test_local_celebrities.py
"""
import os, sys, time, json, requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

SUPABASE_URL = os.getenv("SUPABASE_URL")
ANON_KEY = os.getenv("SUPABASE_ANON_KEY")
SK_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY")

if not all([SUPABASE_URL, ANON_KEY, SK_KEY]):
    sys.exit("missing env")

CELEBRITIES = {
    "trump": "/tmp/trump.jpg",
    "musk": "/tmp/musk.jpg",
    "vitalik": "/tmp/vitalik.jpg",
    "obama": "/tmp/obama.jpg",
    "zuck": "/tmp/zuck.jpg",
    "ronaldo": "/tmp/ronaldo.jpg",
    "bezos": "/tmp/bezos.jpg",
}

OUT_DIR = REPO_ROOT / "previews" / "nb2_celebs"
OUT_DIR.mkdir(parents=True, exist_ok=True)


def upload_to_catbox(path: str) -> "str | None":
    with open(path, "rb") as f:
        r = requests.post(
            "https://litterbox.catbox.moe/resources/internals/api.php",
            data={"reqtype": "fileupload", "time": "24h"},
            files={"fileToUpload": (os.path.basename(path), f)},
            timeout=120,
        )
    url = r.text.strip()
    return url if url.startswith("http") else None


def submit_pfp(image_url: str) -> "str | None":
    r = requests.post(
        f"{SUPABASE_URL}/functions/v1/fml-generate-pfp",
        headers={
            "apikey": ANON_KEY,
            "Authorization": f"Bearer {ANON_KEY}",
            "Content-Type": "application/json",
        },
        json={"userImageUrl": image_url},
        timeout=30,
    )
    if r.status_code not in (200, 202):
        print(f"  submit failed: {r.status_code} {r.text[:200]}")
        return None
    return r.json().get("taskId")


def poll(task_id: str) -> dict:
    t0 = time.time()
    while True:
        if time.time() - t0 > 240:
            return {"status": "timeout"}
        time.sleep(3)
        r = requests.get(
            f"{SUPABASE_URL}/rest/v1/project_generations",
            headers={"apikey": SK_KEY, "Authorization": f"Bearer {SK_KEY}"},
            params={"task_id": f"eq.{task_id}", "select": "status,result_url,result"},
            timeout=30,
        )
        rows = r.json()
        if not rows:
            continue
        d = rows[0]
        if d["status"] in ("success", "failed"):
            return d


def main():
    submitted = {}
    for name, path in CELEBRITIES.items():
        if not os.path.exists(path):
            print(f"{name}: file missing at {path}")
            continue
        print(f"{name}: uploading {path}...")
        url = upload_to_catbox(path)
        if not url:
            print(f"  catbox upload failed")
            continue
        print(f"  -> {url}")
        task_id = submit_pfp(url)
        if not task_id:
            continue
        print(f"  -> task: {task_id}")
        submitted[name] = task_id

    print(f"\n{len(submitted)} tasks submitted, polling for results...\n")
    results = {}
    for name, tid in submitted.items():
        print(f"polling {name}...")
        result = poll(tid)
        status = result.get("status")
        if status == "success":
            url = result["result_url"]
            r = requests.get(url, timeout=60)
            out = OUT_DIR / f"{name}.jpg"
            with open(out, "wb") as f:
                f.write(r.content)
            print(f"  ✅ saved {out} ({len(r.content)//1024}KB)")
            results[name] = "success"
        elif status == "failed":
            data = (result.get("result") or {}).get("data") or {}
            fm = data.get("failMsg") or "unknown"
            print(f"  ❌ FAILED: {fm[:200]}")
            results[name] = "failed"
        else:
            print(f"  ⏱  {status}")
            results[name] = status

    print("\n=== summary ===")
    for k, v in results.items():
        print(f"  {k}: {v}")


if __name__ == "__main__":
    main()
