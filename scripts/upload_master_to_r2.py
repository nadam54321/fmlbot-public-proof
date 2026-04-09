#!/usr/bin/env python3
"""Upload FML master reference image to Cloudflare R2.

Run from repo root:  python3 scripts/upload_master_to_r2.py
"""
import os
import sys
from pathlib import Path
from dotenv import load_dotenv
import boto3
from botocore.config import Config

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

ENDPOINT = os.getenv("CLOUDFLARE_R2_ENDPOINT")
ACCESS_KEY = os.getenv("CLOUDFLARE_R2_ACCESS_KEY")
SECRET_KEY = os.getenv("CLOUDFLARE_R2_SECRET_KEY")
BUCKET = os.getenv("R2_BUCKET_GENERATIONS", "bloblet-user-generations")
PUBLIC_BASE = os.getenv("R2_PUBLIC_URL", "")

if not all([ENDPOINT, ACCESS_KEY, SECRET_KEY, BUCKET]):
    sys.exit("ERROR: missing R2 env vars")

MASTER_FILE = REPO_ROOT / "references" / "master_v4.png"
if not MASTER_FILE.exists():
    sys.exit(f"ERROR: master file not found at {MASTER_FILE}")

# Match the existing meme-gen-service reference asset layout:
#   reference/<project-slug>/<label>/<filename>
STORAGE_KEY = "reference/fmlbot/facepalm/master_v4.png"

s3 = boto3.client(
    "s3",
    endpoint_url=ENDPOINT,
    aws_access_key_id=ACCESS_KEY,
    aws_secret_access_key=SECRET_KEY,
    region_name="auto",
    config=Config(signature_version="s3v4"),
)

print(f"Uploading {MASTER_FILE} -> r2://{BUCKET}/{STORAGE_KEY}")
with open(MASTER_FILE, "rb") as f:
    s3.put_object(
        Bucket=BUCKET,
        Key=STORAGE_KEY,
        Body=f.read(),
        ContentType="image/png",
    )

public_url = f"{PUBLIC_BASE}/{STORAGE_KEY}"
print(f"\nUploaded successfully.")
print(f"Storage key: {STORAGE_KEY}")
print(f"Public URL:  {public_url}")
