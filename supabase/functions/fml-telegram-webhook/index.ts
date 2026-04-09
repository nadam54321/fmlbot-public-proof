// FMLBot Telegram webhook
//
// Receives Telegram updates for the FML bot. Handles:
//   /start, /help               → static replies
//   /random [theme]             → random mode (LLM-generated character)
//   photo (with optional caption) → PFP mode (transform user's photo)
//
// On generation request:
//   1. Look up the FML bot row + active /random trigger from Supabase
//   2. Send acknowledgment message to user
//   3. Call fml-generate-pfp with full telegram metadata so the
//      existing kie-callback can deliver the result back later

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { sendTelegramMessage, deleteTelegramMessage } from "../_shared/telegram.ts";

// Edge runtime background-task helper. Lets us schedule a Telegram
// deleteMessage AFTER returning 200 to the Telegram webhook so the
// function doesn't block on the delay.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

/** Schedule a Telegram message to auto-delete after `delaySec` seconds. */
function scheduleDelete(
  token: string,
  chatId: number,
  messageId: number | undefined,
  delaySec = 30,
): void {
  if (typeof messageId !== "number") return;
  const task = (async () => {
    await new Promise((r) => setTimeout(r, delaySec * 1000));
    await deleteTelegramMessage(token, chatId, messageId).catch(() => {});
  })();
  try {
    EdgeRuntime.waitUntil(task);
  } catch {
    // EdgeRuntime not available (e.g. local tests). Run inline best-effort.
    task.catch(() => {});
  }
}

/** Send a transient bot message that auto-deletes after `delaySec` seconds. */
async function sendEphemeral(
  token: string,
  payload: Record<string, unknown>,
  delaySec = 30,
): Promise<void> {
  const resp = await sendTelegramMessage(token, payload);
  const sentId = (resp.result as { message_id?: number } | undefined)?.message_id;
  scheduleDelete(token, payload.chat_id as number, sentId, delaySec);
}

// ---------- types ----------

type TgUser = {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
};

type TgChat = { id: number; type: string };

type TgPhotoSize = { file_id: string; width: number; height: number; file_size?: number };

type TgMessage = {
  message_id: number;
  text?: string;
  caption?: string;
  photo?: TgPhotoSize[];
  chat: TgChat;
  from?: TgUser;
  date: number;
};

type TgUpdate = { update_id: number; message?: TgMessage };

type TelegramBotRow = {
  id: string;
  bot_identifier: string;
  secret_name: string;
  default_ack_message: string | null;
  is_enabled: boolean;
  allow_private_chats: boolean;
  default_rate_limit_max: number | null;
  default_rate_limit_window_seconds: number | null;
  default_user_cooldown_seconds: number | null;
  max_pending_tasks: number | null;
  allowed_chat_ids: string[] | null;
  whitelist_usernames: string[] | null;
  blacklist_usernames: string[] | null;
};

type TriggerRow = {
  id: string;
  trigger_word: string;
  reference_label: string | null;
  ack_message_override: string | null;
  is_active: boolean;
  rate_limit_max_override: number | null;
  rate_limit_window_seconds_override: number | null;
  user_cooldown_override_seconds: number | null;
};

// ---------- env ----------

const SUPABASE_URL = Deno.env.get("INTERNAL_SUPABASE_URL") ??
  Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("INTERNAL_SUPABASE_SERVICE_ROLE_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SUPABASE_FUNCTIONS_URL = (() => {
  if (!SUPABASE_URL) return null;
  const projectRef = new URL(SUPABASE_URL).hostname.split(".")[0];
  return `https://${projectRef}.functions.supabase.co`;
})();
const TELEGRAM_WEBHOOK_SECRET = Deno.env.get("FMLBOT_WEBHOOK_SECRET");
const UPSTASH_REDIS_REST_URL = Deno.env.get("UPSTASH_REDIS_REST_URL");
const UPSTASH_REDIS_REST_TOKEN = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");

const FML_BOT_IDENTIFIER = "telegram:fmlbot";
const FML_PROJECT_SLUG = "fmlbot";

if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !SUPABASE_FUNCTIONS_URL) {
  throw new Error("fml-telegram-webhook misconfigured");
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
  global: { headers: { "X-Client-Info": "fml-telegram-webhook" } },
});

// ---------- db helpers ----------

async function fetchBotWithTrigger(): Promise<
  { bot: TelegramBotRow; trigger: TriggerRow; token: string } | null
> {
  const { data: bot, error: botError } = await supabase
    .from("telegram_bots")
    .select(
      "id, bot_identifier, secret_name, default_ack_message, is_enabled, " +
        "allow_private_chats, default_rate_limit_max, default_rate_limit_window_seconds, " +
        "default_user_cooldown_seconds, max_pending_tasks, allowed_chat_ids, " +
        "whitelist_usernames, blacklist_usernames",
    )
    .eq("bot_identifier", FML_BOT_IDENTIFIER)
    .maybeSingle<TelegramBotRow>();

  if (botError || !bot || !bot.is_enabled) {
    console.error("Bot not found or disabled", botError, bot);
    return null;
  }

  const token = Deno.env.get(bot.secret_name);
  if (!token) {
    console.error(`Missing secret: ${bot.secret_name}`);
    return null;
  }

  const { data: project } = await supabase
    .from("projects")
    .select("id")
    .eq("slug", FML_PROJECT_SLUG)
    .maybeSingle<{ id: string }>();

  if (!project) {
    console.error("fmlbot project not found");
    return null;
  }

  const { data: trigger, error: trigError } = await supabase
    .from("project_bot_triggers")
    .select(
      "id, trigger_word, reference_label, ack_message_override, is_active, " +
        "rate_limit_max_override, rate_limit_window_seconds_override, " +
        "user_cooldown_override_seconds",
    )
    .eq("telegram_bot_id", bot.id)
    .eq("project_id", project.id)
    .eq("is_active", true)
    .maybeSingle<TriggerRow>();

  if (trigError || !trigger) {
    console.error("Trigger not found", trigError);
    return null;
  }

  return { bot, trigger, token };
}

// ---------- access control + rate limit helpers ----------

function normalizeStringArray(values: string[] | null | undefined): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .map((v) => (typeof v === "string" ? v : String(v ?? "")))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function normalizeUsername(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/^@+/, "");
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

function buildLookupSet(
  values: string[] | null | undefined,
  options: { lowercase?: boolean; stripAt?: boolean } = {},
): Set<string> {
  const items = normalizeStringArray(values);
  return new Set(
    items.map((item) => {
      let next = item;
      if (options.stripAt) next = next.replace(/^@+/, "");
      if (options.lowercase) next = next.toLowerCase();
      return next;
    }),
  );
}

function isUsernameInList(
  list: Set<string>,
  username: string | null,
  userId: number,
): boolean {
  if (list.size === 0) return false;
  if (list.has(String(userId))) return true;
  if (!username) return false;
  return list.has(username);
}

async function checkRateLimit(
  bot: TelegramBotRow,
  trigger: TriggerRow,
  userId: number,
): Promise<{ allowed: boolean; retryAfter?: number }> {
  const maxAttempts = trigger.rate_limit_max_override ?? bot.default_rate_limit_max;
  const windowSeconds = trigger.rate_limit_window_seconds_override ??
    bot.default_rate_limit_window_seconds;

  if (!maxAttempts || !windowSeconds) return { allowed: true };
  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) {
    console.warn("Rate limit configured but Upstash credentials missing");
    return { allowed: true };
  }

  const key = `tg:fml:rate:${trigger.id}:${userId}`;
  const commands: unknown[] = [
    ["INCR", key],
    ["PTTL", key],
    ["EXPIRE", key, String(windowSeconds), "NX"],
  ];

  try {
    const response = await fetch(`${UPSTASH_REDIS_REST_URL}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
    });
    const result = await response.json() as { result: [unknown, number, unknown] };
    const [incrRes, ttlValue] = result.result ?? [];
    const count = typeof incrRes === "number" ? incrRes : Number(incrRes);
    if (!Number.isFinite(count)) return { allowed: true };
    if (count <= maxAttempts) return { allowed: true };
    const ttlMs = typeof ttlValue === "number" && ttlValue > 0
      ? ttlValue
      : windowSeconds * 1000;
    return { allowed: false, retryAfter: Math.ceil(ttlMs / 1000) };
  } catch (err) {
    console.error("Upstash rate limit error", err);
    return { allowed: true };
  }
}

async function checkCooldown(
  bot: TelegramBotRow,
  trigger: TriggerRow,
  userId: number,
): Promise<{ allowed: boolean; retryAfter?: number }> {
  const cooldownSeconds = trigger.user_cooldown_override_seconds ??
    bot.default_user_cooldown_seconds;
  if (!cooldownSeconds || cooldownSeconds <= 0) return { allowed: true };
  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) return { allowed: true };

  const key = `tg:fml:cooldown:${trigger.id}:${userId}`;
  try {
    const response = await fetch(`${UPSTASH_REDIS_REST_URL}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([["PTTL", key]]),
    });
    const result = await response.json() as { result: [unknown] };
    const [ttlValue] = result.result ?? [];
    const ttlMs = typeof ttlValue === "number" ? ttlValue : Number(ttlValue ?? 0);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return { allowed: true };
    return { allowed: false, retryAfter: Math.ceil(ttlMs / 1000) };
  } catch (err) {
    console.error("Upstash cooldown read error", err);
    return { allowed: true };
  }
}

async function startCooldown(
  bot: TelegramBotRow,
  trigger: TriggerRow,
  userId: number,
): Promise<void> {
  const cooldownSeconds = trigger.user_cooldown_override_seconds ??
    bot.default_user_cooldown_seconds;
  if (!cooldownSeconds || cooldownSeconds <= 0) return;
  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) return;

  const key = `tg:fml:cooldown:${trigger.id}:${userId}`;
  try {
    await fetch(`${UPSTASH_REDIS_REST_URL}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([["SETEX", key, String(cooldownSeconds), "1"]]),
    });
  } catch (err) {
    console.error("Upstash cooldown write error", err);
  }
}

async function hasTooManyPendingTasks(
  bot: TelegramBotRow,
  userId: number,
): Promise<{ allowed: boolean; pendingCount: number; limit?: number }> {
  const limit = bot.max_pending_tasks;
  if (!limit || limit <= 0) return { allowed: true, pendingCount: 0 };

  const { count, error } = await supabase
    .from("project_generations")
    .select("id", { head: true, count: "exact" })
    .filter("metadata->telegram->>user_id", "eq", String(userId))
    .in("status", ["processing", "queued"]);

  if (error) {
    console.error("Failed to count pending generations", error);
    return { allowed: true, pendingCount: 0, limit };
  }
  const pending = count ?? 0;
  if (pending >= limit) return { allowed: false, pendingCount: pending, limit };
  return { allowed: true, pendingCount: pending, limit };
}

// ---------- telegram helpers ----------

async function getTelegramFileUrl(token: string, fileId: string): Promise<string | null> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
    const body = await r.json() as { ok: boolean; result?: { file_path?: string } };
    if (!body.ok || !body.result?.file_path) return null;
    return `https://api.telegram.org/file/bot${token}/${body.result.file_path}`;
  } catch (err) {
    console.error("getFile failed", err);
    return null;
  }
}

function pickLargestPhoto(photos: TgPhotoSize[]): TgPhotoSize | null {
  if (!photos.length) return null;
  return photos.reduce((best, p) => (p.width > best.width ? p : best), photos[0]);
}

// ---------- generation queueing ----------

type QueueResult =
  | { ok: true; taskId: string }
  | { ok: false; error: string; message?: string };

async function queueGeneration(
  payload: {
    userImageUrl?: string;
    theme?: string;
    metadata: Record<string, unknown>;
  },
): Promise<QueueResult> {
  try {
    const r = await fetch(`${SUPABASE_FUNCTIONS_URL}/fml-generate-pfp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify(payload),
    });

    if (r.status === 422) {
      // Friendly business-logic rejection (e.g. real person in random mode)
      const body = await r.json() as { error?: string; message?: string };
      return {
        ok: false,
        error: body.error ?? "rejected",
        message: body.message,
      };
    }

    if (!r.ok) {
      const text = await r.text();
      console.error("fml-generate-pfp failed", r.status, text);
      return { ok: false, error: "queue_failed" };
    }

    const body = await r.json() as { taskId?: string };
    return body.taskId
      ? { ok: true, taskId: body.taskId }
      : { ok: false, error: "no_task_id" };
  } catch (err) {
    console.error("queueGeneration error", err);
    return { ok: false, error: "queue_exception" };
  }
}

// ---------- request handler ----------

async function handleMessage(
  message: TgMessage,
  bot: TelegramBotRow,
  trigger: TriggerRow,
  token: string,
): Promise<void> {
  const chatId = message.chat.id;
  const messageId = message.message_id;
  const user = message.from;

  // Static commands
  const text = (message.text ?? message.caption ?? "").trim();
  if (text === "/start" || text === "/start@fmlnews_bot") {
    await sendEphemeral(token, {
      chat_id: chatId,
      reply_to_message_id: messageId,
      text:
        "🤦 *FML Bot*\n\nTwo ways to use me:\n\n" +
        "🎲 `/fmlpfp random` — invent a random facepalm character\n" +
        "📸 Send a photo with `/fmlpfp` as the caption → facepalm of that photo\n\n" +
        "Type `/help` for more.",
      parse_mode: "Markdown",
    }, 60);
    return;
  }

  if (text === "/help" || text === "/help@fmlnews_bot") {
    await sendEphemeral(token, {
      chat_id: chatId,
      reply_to_message_id: messageId,
      text:
        "*🤦 How to use FML Bot*\n\n" +
        "Just two ways to use me:\n\n" +
        "━━━━━━━━━━━━━━\n" +
        "*📸 PFP MODE — facepalm-ify any photo*\n\n" +
        "Send any photo with `/fmlpfp` as the caption.\n" +
        "Works on real photos, cartoons, NFTs, anime PFPs, memes — " +
        "anything with a recognizable subject.\n\n" +
        "*Want a facepalm of a celebrity / KOL?*\n" +
        "Find a photo of them online, send it here with `/fmlpfp` caption. " +
        "Works ~85% of the time. If it fails for one photo, try a different photo of the same person.\n\n" +
        "━━━━━━━━━━━━━━\n" +
        "*🎲 RANDOM MODE — invent a fresh character*\n\n" +
        "`/fmlpfp random` — that's the whole command. I'll invent a fun character for you (samurai, pirate, viking, astronaut, etc.).\n\n" +
        "No themes, no captions. Just `/fmlpfp random`.\n\n" +
        "━━━━━━━━━━━━━━\n" +
        "*⏳ Generation takes ~60 seconds.*\n" +
        "Result is a small JPEG you can save and use as your PFP on X, Discord, anywhere.\n\n" +
        "*🚦 Limits per user:*\n" +
        "• 5 generations per minute\n" +
        "• 25 generations per hour",
      parse_mode: "Markdown",
    }, 90);
    return;
  }

  // Build a single helper to queue generation with telegram metadata
  async function queueWithAck(
    payload: { userImageUrl?: string; theme?: string },
    ackText: string,
  ) {
    const ackResp = await sendTelegramMessage(token, {
      chat_id: chatId,
      reply_to_message_id: messageId,
      text: ackText,
    });
    const ackMessageId =
      (ackResp.result as { message_id?: number } | undefined)?.message_id ??
        null;

    const result = await queueGeneration({
      ...payload,
      metadata: {
        source: "telegram",
        telegram: {
          chat_id: chatId,
          message_id: messageId,
          user_id: user?.id ?? null,
          username: user?.username ?? null,
          first_name: user?.first_name ?? null,
          last_name: user?.last_name ?? null,
          ack_message_id: ackMessageId,
          stage: "queued",
        },
        telegram_bot_id: bot.id,
        project_bot_trigger_id: trigger.id,
        trigger_word: payload.userImageUrl ? "photo" : trigger.trigger_word,
        reference_label: trigger.reference_label,
      },
    });

    if (!result.ok) {
      // Delete the ack message since the request was rejected
      if (typeof ackMessageId === "number") {
        await deleteTelegramMessage(token, chatId, ackMessageId).catch(() => {});
      }
      const friendly = result.message ??
        "Generation failed to queue. Try again in a bit.";
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text: friendly,
      }, 30);
      return;
    }

    // Cooldown is started only after successful queueing so failed
    // attempts don't punish the user. Skipped for whitelisted users.
    if (user?.id) {
      const wlSet = buildLookupSet(bot.whitelist_usernames, { lowercase: true, stripAt: true });
      const isWl = isUsernameInList(wlSet, normalizeUsername(user.username), user.id);
      if (!isWl) {
        await startCooldown(bot, trigger, user.id);
      }
    }
  }

  // Enforce access control + rate limits before queueing.
  // Returns true if the message should proceed, false if it was blocked.
  async function enforceAccess(): Promise<boolean> {
    const userId = user?.id ?? chatId;
    const username = normalizeUsername(user?.username);
    const chatIdKey = String(chatId);

    // Whitelist & allowed-chat checks
    const whitelist = buildLookupSet(bot.whitelist_usernames, { lowercase: true, stripAt: true });
    const isWhitelisted = whitelist.size > 0 && isUsernameInList(whitelist, username, userId);
    const allowedChats = buildLookupSet(bot.allowed_chat_ids);
    const inAllowedChat = allowedChats.has(chatIdKey);

    // Allowed-chats restriction (groups only). If allowed_chat_ids is set,
    // group chats must be in the list (whitelisted users can use anywhere).
    if (
      !isWhitelisted &&
      message.chat.type !== "private" &&
      allowedChats.size > 0 &&
      !inAllowedChat
    ) {
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text: "This bot is restricted to specific groups. Ask an admin to add this chat.",
      }, 30);
      return false;
    }

    // Private chat block. If allow_private_chats=false, only whitelisted
    // users can DM the bot. Everyone else must use it in an approved group.
    if (
      !isWhitelisted &&
      message.chat.type === "private" &&
      !bot.allow_private_chats
    ) {
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text: "Please use this bot inside an approved group chat.",
      }, 30);
      return false;
    }

    // Blacklist check
    const blacklist = buildLookupSet(bot.blacklist_usernames, { lowercase: true, stripAt: true });
    if (isUsernameInList(blacklist, username, userId)) {
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text: "You are not allowed to use this bot.",
      }, 30);
      return false;
    }

    // Whitelist is purely a BYPASS list - it gives admins unlimited access
    // but never restricts other users. To restrict access, use allowed_chat_ids
    // (group restriction) or allow_private_chats=false (no DMs) instead.
    const allowGroupWithoutWhitelist = message.chat.type !== "private" && inAllowedChat;

    // Whitelisted users bypass ALL rate limits, cooldowns, and pending caps
    // (anywhere - DM, group, allowed group).
    if (isWhitelisted) return true;

    // Pending tasks limit
    const pending = await hasTooManyPendingTasks(bot, userId);
    if (!pending.allowed) {
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text:
          `You already have ${pending.pendingCount} generation(s) in progress. ` +
          "Please wait for them to finish first.",
      }, 30);
      return false;
    }

    // Rate limit + cooldown (also skipped for non-whitelisted users in allowed groups)
    if (!allowGroupWithoutWhitelist) {
      const rate = await checkRateLimit(bot, trigger, userId);
      if (!rate.allowed) {
        const retry = rate.retryAfter ?? 60;
        await sendEphemeral(token, {
          chat_id: chatId,
          reply_to_message_id: messageId,
          text: `⏳ Slow down! Please wait ${retry}s before requesting another facepalm.`,
        }, Math.min(retry, 30));
        return false;
      }

      const cooldown = await checkCooldown(bot, trigger, userId);
      if (!cooldown.allowed) {
        const wait = cooldown.retryAfter ?? 30;
        await sendEphemeral(token, {
          chat_id: chatId,
          reply_to_message_id: messageId,
          text: `⏳ Cooldown: try again in ${wait}s.`,
        }, Math.min(wait, 20));
        return false;
      }
    }

    return true;
  }

  // Two modes only:
  //   /fmlpfp           → no-op (so menu taps don't burn requests)
  //   /fmlpfp random    → random mode (LLM picks freely, no theme)
  //   photo + /fmlpfp   → PFP mode (transforms the photo)
  // Any other argument after /fmlpfp is intentionally ignored.
  const isFmlpfp = /^\/fmlpfp(@\w+)?(\s|$)/i.test(text);
  const argFromText = text.replace(/^\/fmlpfp(@\w+)?\s*/i, "").trim().toLowerCase();
  const isRandomCmd = isFmlpfp && argFromText === "random";
  const isBareFmlpfp = isFmlpfp && argFromText === "";

  // Image present → PFP mode (regardless of caption presence)
  if (message.photo && message.photo.length > 0) {
    if (!(await enforceAccess())) return;

    const largest = pickLargestPhoto(message.photo);
    if (!largest) return;

    const fileUrl = await getTelegramFileUrl(token, largest.file_id);
    if (!fileUrl) {
      await sendEphemeral(token, {
        chat_id: chatId,
        reply_to_message_id: messageId,
        text: "Couldn't download your photo. Try again.",
      }, 30);
      return;
    }

    const ackText = trigger.ack_message_override ?? bot.default_ack_message ??
      "🤦 Generating your facepalm PFP. ~60 seconds...";
    await queueWithAck({ userImageUrl: fileUrl }, ackText);
    return;
  }

  // Bare /fmlpfp or /fmlpfp <anything-not-"random"> → show usage hint, don't generate.
  if (isFmlpfp && !isRandomCmd) {
    await sendEphemeral(token, {
      chat_id: chatId,
      reply_to_message_id: messageId,
      text:
        "🤦 *FML Bot*\n\n" +
        "Two ways to use me:\n\n" +
        "🎲 `/fmlpfp random` — invent a random facepalm character\n" +
        "📸 *Send a photo* with `/fmlpfp` as the caption — facepalm-ify that photo\n\n" +
        "Type `/help` for full instructions.",
      parse_mode: "Markdown",
    }, 30);
    return;
  }

  // /fmlpfp random → random mode (LLM picks freely, no theme)
  if (isRandomCmd) {
    if (!(await enforceAccess())) return;

    const ackText = trigger.ack_message_override ?? bot.default_ack_message ??
      "🎲 Generating a random facepalm. ~60 seconds...";
    await queueWithAck({}, ackText);
    return;
  }

  // Unknown text - friendly nudge
  if (text && !text.startsWith("/")) {
    await sendEphemeral(token, {
      chat_id: chatId,
      reply_to_message_id: messageId,
      text:
        "Use `/fmlpfp random` for a random facepalm, or send a photo with `/fmlpfp` caption to PFP-ify it. `/help` for more.",
      parse_mode: "Markdown",
    }, 20);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  // Optional webhook secret verification
  if (TELEGRAM_WEBHOOK_SECRET) {
    const headerSecret = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (headerSecret !== TELEGRAM_WEBHOOK_SECRET) {
      console.warn("Webhook secret mismatch");
      return new Response("OK", { status: 200 });
    }
  }

  let update: TgUpdate;
  try {
    update = await req.json();
  } catch {
    return new Response("OK", { status: 200 });
  }

  if (!update.message) return new Response("OK", { status: 200 });

  const ctx = await fetchBotWithTrigger();
  if (!ctx) {
    console.error("Bot context not available");
    return new Response("OK", { status: 200 });
  }

  // Process in background, return 200 to Telegram immediately
  handleMessage(update.message, ctx.bot, ctx.trigger, ctx.token).catch((err) => {
    console.error("handleMessage error", err);
  });

  return new Response("OK", { status: 200 });
});
