#!/usr/bin/env python3
"""Quick test: does fal.ai seedream 5 lite handle celebrity names?"""
import os, sys, time, json, requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

FAL_KEY = os.getenv("FAL_KEY")
MASTER_URL = os.getenv("FML_MASTER_URL")

if not FAL_KEY or not MASTER_URL:
    sys.exit("missing keys")


def test(theme: str, prompt_text: str):
    print(f"\n=== {theme} ===")
    t0 = time.time()
    payload = {
        "prompt": prompt_text,
        "image_urls": [MASTER_URL],
        "image_size": "square",
        "num_images": 1,
        "enable_safety_checker": False,
    }
    r = requests.post(
        "https://queue.fal.run/fal-ai/bytedance/seedream/v5/lite/edit",
        headers={"Authorization": f"Key {FAL_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30,
    )
    if r.status_code not in (200, 202):
        print(f"submit failed: {r.status_code} {r.text[:300]}")
        return
    body = r.json()
    status_url = body["status_url"]
    response_url = body["response_url"]
    print(f"submitted, request_id={body.get('request_id')}")

    while True:
        if time.time() - t0 > 180:
            print("timeout")
            return
        time.sleep(2)
        sr = requests.get(status_url, headers={"Authorization": f"Key {FAL_KEY}"}, timeout=30)
        st = sr.json().get("status")
        if st == "COMPLETED":
            total = time.time() - t0
            res = requests.get(response_url, headers={"Authorization": f"Key {FAL_KEY}"}, timeout=30).json()
            url = (res.get("images") or [{}])[0].get("url")
            print(f"DONE in {total:.1f}s")
            print(f"url: {url}")
            print(f"full response: {json.dumps(res, indent=2)[:600]}")
            return
        if st in ("FAILED", "ERROR"):
            print(f"FAILED: {sr.text[:500]}")
            return


SAYLOR_PROMPT = (
    "Generate a viral facepalm PFP using the reference image's art style: "
    "Michael Saylor wearing a tailored dark suit with a Bitcoin lapel pin and a red tie, "
    "doing the facepalm pose with one hand covering the face, frustrated and tired expression. "
    "Render in the same 3D Pixar-like cartoon style as the reference image. "
    "Tight head and shoulders portrait crop, soft purple-to-blue gradient background."
)

ELON_PROMPT = (
    "Generate a viral facepalm PFP using the reference image's art style: "
    "Elon Musk wearing a black t-shirt with a SpaceX logo, "
    "doing the facepalm pose with one hand covering the face, frustrated and tired expression. "
    "Render in the same 3D Pixar-like cartoon style as the reference image. "
    "Tight head and shoulders portrait crop, soft purple-to-blue gradient background."
)

TRUMP_PROMPT = (
    "Generate a viral facepalm PFP using the reference image's art style: "
    "Donald Trump wearing a navy blue suit with a long red tie, "
    "doing the facepalm pose with one hand covering the face, frustrated and tired expression. "
    "Render in the same 3D Pixar-like cartoon style as the reference image. "
    "Tight head and shoulders portrait crop, soft purple-to-blue gradient background."
)

if __name__ == "__main__":
    test("Saylor", SAYLOR_PROMPT)
    test("Elon", ELON_PROMPT)
    test("Trump", TRUMP_PROMPT)
