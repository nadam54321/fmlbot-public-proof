#!/usr/bin/env python3
"""Create fmlbot project row + reference set + reference asset in shared Supabase tables.

Run from repo root:  python3 scripts/setup_fmlbot_project.py
"""
import os
import sys
import json
import requests
from pathlib import Path
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

SUPABASE_URL = os.getenv("SUPABASE_URL")
SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
FML_MASTER_URL = os.getenv("FML_MASTER_URL")

if not all([SUPABASE_URL, SERVICE_ROLE_KEY, FML_MASTER_URL]):
    sys.exit("ERROR: missing Supabase or master URL env vars")

HEADERS = {
    "apikey": SERVICE_ROLE_KEY,
    "Authorization": f"Bearer {SERVICE_ROLE_KEY}",
    "Content-Type": "application/json",
    "Prefer": "return=representation",
}

PROJECT_SLUG = "fmlbot"
REFERENCE_LABEL = "facepalm"
STORAGE_KEY = "reference/fmlbot/facepalm/master_v4.png"

# The base system prompt we landed on after all the iteration.
# Using {prompt} placeholder so generate-image can substitute the user/LLM prompt.
BASE_SYSTEM_PROMPT = (
    "Apply the facepalm pose from the reference image to the character described below. "
    "Keep the character's art style exactly as described, do not copy the reference image's style. "
    "Use a clean solid or gradient background suitable for a PFP. "
    "Prompt: {prompt}"
)


def get_or_create_project():
    # Check if fmlbot already exists
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/projects",
        headers=HEADERS,
        params={"slug": f"eq.{PROJECT_SLUG}", "select": "*"},
        timeout=30,
    )
    r.raise_for_status()
    existing = r.json()
    if existing:
        print(f"Project '{PROJECT_SLUG}' already exists: {existing[0]['id']}")
        return existing[0]

    print(f"Creating project '{PROJECT_SLUG}'...")
    body = {
        "slug": PROJECT_SLUG,
        "name": "FML Bot",
        "description": "Facepalm emoji PFP generator for fmlnews.co.uk",
        "default_model": "seedream/4.5-edit",
        "base_system_prompt": BASE_SYSTEM_PROMPT,
    }
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/projects",
        headers=HEADERS,
        json=body,
        timeout=30,
    )
    r.raise_for_status()
    created = r.json()[0]
    print(f"Created project: {created['id']}")
    return created


def get_or_create_reference_set(project_id):
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/project_reference_sets",
        headers=HEADERS,
        params={
            "project_id": f"eq.{project_id}",
            "label": f"eq.{REFERENCE_LABEL}",
            "select": "*",
        },
        timeout=30,
    )
    r.raise_for_status()
    existing = r.json()
    if existing:
        print(f"Reference set '{REFERENCE_LABEL}' already exists: {existing[0]['id']}")
        return existing[0]

    print(f"Creating reference set '{REFERENCE_LABEL}'...")
    body = {
        "project_id": project_id,
        "label": REFERENCE_LABEL,
        "is_active": True,
        "notes": "Facepalm master reference (master_v4.png) with gradient background and frustrated expression",
    }
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/project_reference_sets",
        headers=HEADERS,
        json=body,
        timeout=30,
    )
    r.raise_for_status()
    created = r.json()[0]
    print(f"Created reference set: {created['id']}")
    return created


def get_or_create_reference_asset(reference_set_id):
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/project_reference_assets",
        headers=HEADERS,
        params={
            "reference_set_id": f"eq.{reference_set_id}",
            "position": "eq.1",
            "select": "*",
        },
        timeout=30,
    )
    r.raise_for_status()
    existing = r.json()
    if existing:
        print(f"Reference asset already exists at position 1: {existing[0]['id']}")
        return existing[0]

    print(f"Creating reference asset (position 1)...")
    body = {
        "reference_set_id": reference_set_id,
        "position": 1,
        "source_url": FML_MASTER_URL,
        "storage_key": STORAGE_KEY,
        "metadata": {
            "version": "v4",
            "description": "Facepalm emoji master with soft purple-blue gradient and frustrated expression",
        },
    }
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/project_reference_assets",
        headers=HEADERS,
        json=body,
        timeout=30,
    )
    r.raise_for_status()
    created = r.json()[0]
    print(f"Created reference asset: {created['id']}")
    return created


def main():
    project = get_or_create_project()
    ref_set = get_or_create_reference_set(project["id"])
    ref_asset = get_or_create_reference_asset(ref_set["id"])

    print("\n=== FMLBOT project setup complete ===")
    print(f"project.id         = {project['id']}")
    print(f"project.slug       = {project['slug']}")
    print(f"reference_set.id   = {ref_set['id']}")
    print(f"reference_set.label= {ref_set['label']}")
    print(f"reference_asset.id = {ref_asset['id']}")
    print(f"reference_asset.url= {ref_asset['source_url']}")


if __name__ == "__main__":
    main()
