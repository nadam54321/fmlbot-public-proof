#!/usr/bin/env python3
"""Benchmark seedream 5 lite edit on kie.ai vs fal.ai - same prompt, time it.

Run from repo root:  python3 scripts/benchmark_kie_vs_fal.py
"""
import os
import sys
import time
import json
import threading
import requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

KIE_KEY = os.getenv("KIE_API_KEY")
FAL_KEY = os.getenv("FAL_KEY")
MASTER_URL = os.getenv("FML_MASTER_URL")

if not all([KIE_KEY, FAL_KEY, MASTER_URL]):
    sys.exit("ERROR: missing KIE_API_KEY / FAL_KEY / FML_MASTER_URL")

PROMPT = (
    "Generate a viral facepalm PFP using the reference image's art style: "
    "a samurai warrior wearing red lacquer armor with a topknot, "
    "doing the facepalm pose with one hand covering the face, frustrated and tired expression. "
    "Render in the same 3D Pixar-like cartoon style as the reference image. "
    "Tight head and shoulders portrait crop, character fills the frame, "
    "soft purple-to-blue gradient background, no scenery."
)


def bench_kie():
    label = "kie.ai"
    t0 = time.time()
    payload = {
        "model": "seedream/5-lite-image-to-image",
        "input": {
            "prompt": PROMPT,
            "image_urls": [MASTER_URL],
            "aspect_ratio": "1:1",
            "quality": "basic",
            "nsfw_checker": False,
        },
    }
    r = requests.post(
        "https://api.kie.ai/api/v1/jobs/createTask",
        headers={"Authorization": f"Bearer {KIE_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30,
    )
    if r.status_code != 200 or r.json().get("code") != 200:
        print(f"[{label}] createTask failed: {r.status_code} {r.text[:200]}")
        return
    task_id = r.json()["data"]["taskId"]
    submit_t = time.time() - t0
    print(f"[{label}] submitted in {submit_t:.1f}s, taskId={task_id}")

    # Poll
    while True:
        if time.time() - t0 > 300:
            print(f"[{label}] TIMEOUT")
            return
        time.sleep(2)
        r = requests.get(
            "https://api.kie.ai/api/v1/jobs/recordInfo",
            params={"taskId": task_id},
            headers={"Authorization": f"Bearer {KIE_KEY}"},
            timeout=30,
        )
        data = r.json().get("data") or {}
        state = data.get("state")
        if state == "success":
            total = time.time() - t0
            result = json.loads(data["resultJson"])
            url = result["resultUrls"][0]
            cost = data.get("costTime")
            print(f"[{label}] DONE in {total:.1f}s (kie costTime={cost}s)")
            print(f"[{label}] url: {url}")
            return total
        if state == "fail":
            print(f"[{label}] FAILED: {data.get('failMsg')}")
            return


def bench_nb2():
    label = "kie nb2"
    t0 = time.time()
    payload = {
        "model": "nano-banana-2",
        "input": {
            "prompt": PROMPT,
            "image_input": [MASTER_URL],
            "aspect_ratio": "1:1",
            "resolution": "1K",
            "output_format": "jpg",
        },
    }
    r = requests.post(
        "https://api.kie.ai/api/v1/jobs/createTask",
        headers={"Authorization": f"Bearer {KIE_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30,
    )
    if r.status_code != 200 or r.json().get("code") != 200:
        print(f"[{label}] createTask failed: {r.status_code} {r.text[:300]}")
        return
    task_id = r.json()["data"]["taskId"]
    submit_t = time.time() - t0
    print(f"[{label}] submitted in {submit_t:.1f}s, taskId={task_id}")

    while True:
        if time.time() - t0 > 300:
            print(f"[{label}] TIMEOUT")
            return
        time.sleep(2)
        r = requests.get(
            "https://api.kie.ai/api/v1/jobs/recordInfo",
            params={"taskId": task_id},
            headers={"Authorization": f"Bearer {KIE_KEY}"},
            timeout=30,
        )
        data = r.json().get("data") or {}
        state = data.get("state")
        if state == "success":
            total = time.time() - t0
            result = json.loads(data["resultJson"])
            url = result["resultUrls"][0]
            print(f"[{label}] DONE in {total:.1f}s")
            print(f"[{label}] url: {url}")
            return total
        if state == "fail":
            print(f"[{label}] FAILED: {data.get('failMsg')}")
            return


def bench_fal():
    label = "fal.ai"
    t0 = time.time()
    payload = {
        "prompt": PROMPT,
        "image_urls": [MASTER_URL],
        "image_size": "square",
        "num_images": 1,
        "enable_safety_checker": False,
    }
    # Submit to queue
    r = requests.post(
        "https://queue.fal.run/fal-ai/bytedance/seedream/v5/lite/edit",
        headers={"Authorization": f"Key {FAL_KEY}", "Content-Type": "application/json"},
        json=payload,
        timeout=30,
    )
    if r.status_code not in (200, 202):
        print(f"[{label}] submit failed: {r.status_code} {r.text[:300]}")
        return
    body = r.json()
    request_id = body.get("request_id")
    status_url = body.get("status_url")
    response_url = body.get("response_url")
    submit_t = time.time() - t0
    print(f"[{label}] submitted in {submit_t:.1f}s, request_id={request_id}")

    # Poll status
    while True:
        if time.time() - t0 > 300:
            print(f"[{label}] TIMEOUT")
            return
        time.sleep(2)
        r = requests.get(
            status_url,
            headers={"Authorization": f"Key {FAL_KEY}"},
            timeout=30,
        )
        if r.status_code != 200:
            print(f"[{label}] status err {r.status_code}")
            continue
        status = r.json().get("status")
        if status == "COMPLETED":
            total = time.time() - t0
            r2 = requests.get(
                response_url,
                headers={"Authorization": f"Key {FAL_KEY}"},
                timeout=30,
            )
            result = r2.json()
            url = (result.get("images") or [{}])[0].get("url")
            print(f"[{label}] DONE in {total:.1f}s")
            print(f"[{label}] url: {url}")
            return total
        if status in ("FAILED", "ERROR"):
            print(f"[{label}] FAILED: {r.text[:300]}")
            return


def main():
    print(f"Master ref: {MASTER_URL}\n")
    print("Firing both providers in parallel...\n")
    results = {}

    def run(name, fn):
        results[name] = fn()

    t1 = threading.Thread(target=run, args=("kie_seedream", bench_kie))
    t2 = threading.Thread(target=run, args=("fal_seedream", bench_fal))
    t3 = threading.Thread(target=run, args=("kie_nb2", bench_nb2))
    t1.start(); t2.start(); t3.start()
    t1.join(); t2.join(); t3.join()

    print("\n=== summary ===")
    for k, v in results.items():
        print(f"  {k}: {v:.1f}s" if v else f"  {k}: failed")


if __name__ == "__main__":
    main()
