#!/usr/bin/env python3
"""Insert telegram_bots and project_bot_triggers rows for fmlbot.

Run from repo root:  python3 scripts/setup_telegram_bot.py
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

if not SUPABASE_URL or not SERVICE_ROLE_KEY:
    sys.exit("ERROR: missing Supabase env vars")

HEADERS = {
    "apikey": SERVICE_ROLE_KEY,
    "Authorization": f"Bearer {SERVICE_ROLE_KEY}",
    "Content-Type": "application/json",
    "Prefer": "return=representation",
}

BOT_IDENTIFIER = "telegram:fmlbot"
SECRET_NAME = "TELEGRAM_BOT_TOKEN_FMLBOT"
TRIGGER_WORD = "/random"
REFERENCE_LABEL = "facepalm"
DEFAULT_ACK = "🤦 Generating your facepalm. ~15-30 seconds..."


def get_or_create_bot():
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/telegram_bots",
        headers=HEADERS,
        params={"bot_identifier": f"eq.{BOT_IDENTIFIER}", "select": "*"},
        timeout=30,
    )
    r.raise_for_status()
    existing = r.json()
    if existing:
        print(f"Bot already exists: {existing[0]['id']}")
        return existing[0]

    print(f"Creating telegram_bots row for {BOT_IDENTIFIER}...")
    body = {
        "bot_identifier": BOT_IDENTIFIER,
        "secret_name": SECRET_NAME,
        "default_ack_message": DEFAULT_ACK,
        "default_rate_limit_max": 5,
        "default_rate_limit_window_seconds": 60,
        "is_enabled": True,
        "allow_private_chats": True,
        "default_user_cooldown_seconds": 0,
    }
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/telegram_bots",
        headers=HEADERS,
        json=body,
        timeout=30,
    )
    if not r.ok:
        print(f"ERROR: {r.status_code} {r.text}")
        r.raise_for_status()
    created = r.json()[0]
    print(f"Created bot: {created['id']}")
    return created


def get_fmlbot_project():
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/projects",
        headers=HEADERS,
        params={"slug": "eq.fmlbot", "select": "*"},
        timeout=30,
    )
    r.raise_for_status()
    rows = r.json()
    if not rows:
        sys.exit("ERROR: fmlbot project not found - run setup_fmlbot_project.py first")
    return rows[0]


def get_or_create_trigger(project_id, bot_id):
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/project_bot_triggers",
        headers=HEADERS,
        params={
            "project_id": f"eq.{project_id}",
            "telegram_bot_id": f"eq.{bot_id}",
            "trigger_word": f"eq.{TRIGGER_WORD}",
            "select": "*",
        },
        timeout=30,
    )
    r.raise_for_status()
    existing = r.json()
    if existing:
        print(f"Trigger already exists: {existing[0]['id']}")
        return existing[0]

    print(f"Creating project_bot_triggers row...")
    body = {
        "project_id": project_id,
        "telegram_bot_id": bot_id,
        "trigger_word": TRIGGER_WORD,
        "reference_label": REFERENCE_LABEL,
        "is_active": True,
    }
    r = requests.post(
        f"{SUPABASE_URL}/rest/v1/project_bot_triggers",
        headers=HEADERS,
        json=body,
        timeout=30,
    )
    if not r.ok:
        print(f"ERROR: {r.status_code} {r.text}")
        r.raise_for_status()
    created = r.json()[0]
    print(f"Created trigger: {created['id']}")
    return created


def main():
    bot = get_or_create_bot()
    project = get_fmlbot_project()
    trigger = get_or_create_trigger(project["id"], bot["id"])

    print("\n=== FMLBOT Telegram setup complete ===")
    print(f"bot.id              = {bot['id']}")
    print(f"bot.bot_identifier  = {bot['bot_identifier']}")
    print(f"bot.secret_name     = {bot['secret_name']}")
    print(f"project.id          = {project['id']}")
    print(f"trigger.id          = {trigger['id']}")
    print(f"trigger.trigger_word= {trigger['trigger_word']}")


if __name__ == "__main__":
    main()
