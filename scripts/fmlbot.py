#!/usr/bin/env python3
"""
FML Bot - Transforms any person's photo into the facepalm emoji style.
Uses kie.ai's seedream image-to-image edit model.

Run from repo root:  python3 scripts/fmlbot.py <input> -o <output>
"""

import os
import sys
import json
import time
import argparse
import requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

# --- Config ---
KIE_API_KEY = os.getenv("KIE_API_KEY")
BASE_URL = "https://api.kie.ai/api/v1/jobs"

# Master reference image. Resolved at runtime by get_master_reference_url():
#   1. FML_MASTER_URL env (the production R2-hosted copy), or
#   2. upload the checked-in references/master_v4.png to a temp host.
MASTER_REFERENCE_FILE = REPO_ROOT / "references" / "master_v4.png"
_master_reference_url_cache: "str | None" = None

STYLE_PROMPT = """Apply the facepalm pose from the second image to the character in the first image. Keep the first image's art style exactly. Use a clean solid or gradient background suitable for a PFP."""

MODEL = "seedream/5-lite-image-to-image"
POLL_INTERVAL = 3  # seconds
MAX_POLL_TIME = 300  # 5 minutes max


def upload_local_image(file_path: str) -> str:
    """Upload a local image to get a public URL. Tries multiple hosts."""
    print(f"  Uploading local file: {file_path}")

    # Try catbox.moe (litterbox for temp files)
    try:
        with open(file_path, "rb") as f:
            resp = requests.post(
                "https://litterbox.catbox.moe/resources/internals/api.php",
                data={"reqtype": "fileupload", "time": "24h"},
                files={"fileToUpload": (Path(file_path).name, f)},
                timeout=60,
            )
        resp.raise_for_status()
        url = resp.text.strip()
        if url.startswith("http"):
            print(f"  Uploaded -> {url}")
            return url
    except Exception as e:
        print(f"  catbox failed: {e}")

    # Fallback: file.io
    try:
        with open(file_path, "rb") as f:
            resp = requests.post(
                "https://file.io",
                files={"file": (Path(file_path).name, f)},
                timeout=60,
            )
        resp.raise_for_status()
        data = resp.json()
        if data.get("success"):
            url = data["link"]
            print(f"  Uploaded -> {url}")
            return url
    except Exception as e:
        print(f"  file.io failed: {e}")

    print("ERROR: Could not upload image. Provide a public URL instead.")
    sys.exit(1)


def get_image_url(image_input: str) -> str:
    """Resolve an image input to a public URL. Handles URLs and local paths."""
    if image_input.startswith(("http://", "https://")):
        return image_input
    path = Path(image_input).expanduser().resolve()
    if not path.exists():
        raise FileNotFoundError(f"Image not found: {path}")
    return upload_local_image(str(path))


def get_master_reference_url() -> str:
    """Resolve the master reference image to a public URL.

    Prefers FML_MASTER_URL (production R2 copy); otherwise uploads the
    checked-in references/master_v4.png to a temp host once per run.
    """
    global _master_reference_url_cache
    if _master_reference_url_cache:
        return _master_reference_url_cache
    env_url = os.getenv("FML_MASTER_URL")
    if env_url:
        _master_reference_url_cache = env_url
        return env_url
    if not MASTER_REFERENCE_FILE.exists():
        print(f"ERROR: master reference not found at {MASTER_REFERENCE_FILE}")
        print("       Set FML_MASTER_URL or restore references/master_v4.png")
        sys.exit(1)
    print(f"  Uploading master reference: {MASTER_REFERENCE_FILE.name}")
    _master_reference_url_cache = upload_local_image(str(MASTER_REFERENCE_FILE))
    return _master_reference_url_cache


def create_task(input_image_url: str, reference_url: "str | None" = None) -> str:
    """Submit a style-transfer task to kie.ai. Returns the task ID."""
    if reference_url is None:
        reference_url = get_master_reference_url()
    if not KIE_API_KEY or KIE_API_KEY == "your_kie_api_key_here":
        print("ERROR: Set KIE_API_KEY in .env file.")
        print("Get your API key at: https://kie.ai/api-key")
        sys.exit(1)

    headers = {
        "Authorization": f"Bearer {KIE_API_KEY}",
        "Content-Type": "application/json",
    }

    payload = {
        "model": MODEL,
        "input": {
            "prompt": STYLE_PROMPT,
            "image_urls": [input_image_url, reference_url],
            "aspect_ratio": "1:1",
            "quality": "basic",
            "nsfw_checker": False,
        },
    }

    print(f"  Submitting task to kie.ai ({MODEL})...")
    resp = requests.post(f"{BASE_URL}/createTask", headers=headers, json=payload, timeout=30)
    resp.raise_for_status()
    data = resp.json()

    if data.get("code") != 200:
        print(f"ERROR: API returned {data}")
        sys.exit(1)

    task_id = data["data"]["taskId"]
    print(f"  Task created: {task_id}")
    return task_id


def poll_task(task_id: str) -> dict:
    """Poll until the task completes or fails. Returns the result data."""
    headers = {"Authorization": f"Bearer {KIE_API_KEY}"}
    start = time.time()

    while True:
        elapsed = time.time() - start
        if elapsed > MAX_POLL_TIME:
            print(f"ERROR: Timed out after {MAX_POLL_TIME}s")
            sys.exit(1)

        try:
            resp = requests.get(
                f"{BASE_URL}/recordInfo",
                params={"taskId": task_id},
                headers=headers,
                timeout=30,
            )
            resp.raise_for_status()
            data = resp.json()["data"]
        except requests.exceptions.RequestException:
            time.sleep(POLL_INTERVAL)
            continue
        state = data.get("state", "unknown")

        print(f"  [{int(elapsed)}s] Status: {state}")

        if state == "success":
            result = json.loads(data["resultJson"])
            return result
        elif state == "fail":
            print(f"ERROR: Task failed - {data.get('failMsg', 'unknown error')}")
            sys.exit(1)

        time.sleep(POLL_INTERVAL)


def download_result(result: dict, output_path: str) -> str:
    """Download the generated image(s) from the result URLs."""
    urls = result.get("resultUrls", [])
    if not urls:
        print("ERROR: No result URLs in response")
        sys.exit(1)

    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)

    for i, url in enumerate(urls):
        if len(urls) > 1:
            base, ext = os.path.splitext(output_path)
            path = f"{base}_{i}{ext}"
        else:
            path = output_path

        print(f"  Downloading result -> {path}")
        resp = requests.get(url, timeout=60)
        resp.raise_for_status()
        with open(path, "wb") as f:
            f.write(resp.content)

    return output_path


def facepalm(input_image: str, output_path: str = None) -> str:
    """Main pipeline: take an input image and produce a facepalm-style version."""
    print(f"\n[FML Bot] Converting to facepalm style...")
    print(f"  Input: {input_image}")

    # Resolve input image to a public URL
    input_url = get_image_url(input_image)

    # Resolve master reference (FML_MASTER_URL env or upload checked-in file)
    master_url = get_master_reference_url()
    print(f"  Reference: {master_url}")

    # Determine output path
    if output_path is None:
        name = Path(input_image).stem if not input_image.startswith("http") else "result"
        output_path = str(REPO_ROOT / "previews" / f"{name}_out.png")

    # Create task
    task_id = create_task(input_url, master_url)

    # Poll for result
    print("  Waiting for generation...")
    result = poll_task(task_id)

    # Download
    download_result(result, output_path)
    print(f"\n  Done! Output saved to: {output_path}\n")
    return output_path


def main():
    parser = argparse.ArgumentParser(
        description="FML Bot - Transform any photo into facepalm emoji style",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""Examples:
  python fmlbot.py photo.jpg
  python fmlbot.py https://example.com/photo.jpg
  python fmlbot.py photo.jpg -o my_facepalm.png
  python fmlbot.py images/test_input.jpg""",
    )
    parser.add_argument("input", help="Input image (local path or URL)")
    parser.add_argument("-o", "--output", help="Output file path (default: output/<name>_facepalm.png)")

    args = parser.parse_args()
    facepalm(args.input, args.output)


if __name__ == "__main__":
    main()
