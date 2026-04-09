#!/usr/bin/env python3
"""Configure rate limits, cooldowns, and access control for the fmlbot Telegram bot.

Easy way to flip settings without editing the database directly.

Run from repo root:  python3 scripts/configure_telegram_limits.py [preset]

Presets:
  open       - public, 5 req/min, allow DMs (current default)
  group_only - block DMs, must use in group chats
  strict     - 2 req/min, 60s cooldown, max 1 pending, group only
  whitelist  - only specific users (edit WHITELIST below)
  show       - just print current settings without changing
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
BOT_IDENTIFIER = "telegram:fmlbot"

if not SUPABASE_URL or not SERVICE_ROLE_KEY:
    sys.exit("ERROR: missing Supabase env vars")

HEADERS = {
    "apikey": SERVICE_ROLE_KEY,
    "Authorization": f"Bearer {SERVICE_ROLE_KEY}",
    "Content-Type": "application/json",
    "Prefer": "return=representation",
}

# Whitelisted users bypass ALL rate limits, cooldowns, and pending caps -
# they can use the bot unlimited. The whitelist is purely for bypass,
# never for restriction. To restrict access use allowed_chat_ids or
# allow_private_chats=false instead.
# Add Telegram usernames (without @) or numeric user ids.
WHITELIST = [
    "botondev",
    "botonmancer",
]

# Edit this list when you want to allow only specific group chats
ALLOWED_CHAT_IDS = [
    # "-1001234567890",
]

# Production policy: 1 generation per minute per user, 25 per hour max,
# enforced via cooldown (1/min) + rate limit (25/hour) + pending cap (1).
STANDARD_LIMITS = {
    "default_rate_limit_max": 25,
    "default_rate_limit_window_seconds": 3600,
    "default_user_cooldown_seconds": 60,
    "max_pending_tasks": 1,
}

# Testing policy: 5 generations per minute per user, 25 per hour max,
# enforced via cooldown (~5/min via 12s gap) + rate limit (25/hour).
TESTING_LIMITS = {
    "default_rate_limit_max": 25,
    "default_rate_limit_window_seconds": 3600,
    "default_user_cooldown_seconds": 12,
    "max_pending_tasks": 2,
}

PRESETS = {
    "open": {
        **STANDARD_LIMITS,
        "allow_private_chats": True,
        "allowed_chat_ids": [],
        "whitelist_usernames": WHITELIST,
        "blacklist_usernames": [],
    },
    "testing": {
        **TESTING_LIMITS,
        "allow_private_chats": True,
        "allowed_chat_ids": [],
        "whitelist_usernames": WHITELIST,
        "blacklist_usernames": [],
    },
    "group_only": {
        **STANDARD_LIMITS,
        "allow_private_chats": False,
        "allowed_chat_ids": ALLOWED_CHAT_IDS,
        "whitelist_usernames": WHITELIST,
        "blacklist_usernames": [],
    },
    "strict": {
        # tighter than standard: also block DMs and require allowed groups
        "default_rate_limit_max": 10,
        "default_rate_limit_window_seconds": 3600,
        "default_user_cooldown_seconds": 120,
        "max_pending_tasks": 1,
        "allow_private_chats": False,
        "allowed_chat_ids": ALLOWED_CHAT_IDS,
        "whitelist_usernames": WHITELIST,
        "blacklist_usernames": [],
    },
    "whitelist": {
        # generous limits for whitelisted users only
        "default_rate_limit_max": 100,
        "default_rate_limit_window_seconds": 3600,
        "default_user_cooldown_seconds": 0,
        "max_pending_tasks": 3,
        "allow_private_chats": True,
        "allowed_chat_ids": [],
        "whitelist_usernames": WHITELIST,
        "blacklist_usernames": [],
    },
}


def show_current():
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/telegram_bots",
        headers=HEADERS,
        params={"bot_identifier": f"eq.{BOT_IDENTIFIER}", "select": "*"},
        timeout=30,
    )
    r.raise_for_status()
    rows = r.json()
    if not rows:
        sys.exit("Bot row not found")
    bot = rows[0]
    print(f"\n=== {BOT_IDENTIFIER} current settings ===")
    for k in (
        "is_enabled",
        "allow_private_chats",
        "default_rate_limit_max",
        "default_rate_limit_window_seconds",
        "default_user_cooldown_seconds",
        "max_pending_tasks",
        "allowed_chat_ids",
        "whitelist_usernames",
        "blacklist_usernames",
    ):
        print(f"  {k}: {bot.get(k)}")


def apply_preset(preset_name):
    preset = PRESETS.get(preset_name)
    if not preset:
        sys.exit(f"Unknown preset '{preset_name}'. Available: {', '.join(PRESETS.keys())}")

    print(f"\nApplying preset '{preset_name}'...")
    r = requests.patch(
        f"{SUPABASE_URL}/rest/v1/telegram_bots",
        headers=HEADERS,
        params={"bot_identifier": f"eq.{BOT_IDENTIFIER}"},
        json=preset,
        timeout=30,
    )
    if not r.ok:
        sys.exit(f"ERROR: {r.status_code} {r.text}")
    print("Applied successfully.")
    show_current()


def main():
    if len(sys.argv) < 2 or sys.argv[1] == "show":
        show_current()
        return
    preset = sys.argv[1]
    apply_preset(preset)


if __name__ == "__main__":
    main()
