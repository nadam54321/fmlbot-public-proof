// FMLBot kie.ai webhook receiver.
//
// kie.ai POSTs here when a generation finishes. We:
// 1. Update project_generations row with status + result_url (compressed)
// 2. Wrap the kie.ai temp URL with images.weserv.nl so the file the user
//    receives is a small JPEG (~150-300KB) usable as a PFP anywhere.
// 3. If the task came from Telegram, deliver the photo to the chat with the
//    clean caption from metadata.telegram.success_template.
// 4. Delete the ack message we sent earlier.
//
// We DO NOT touch the shared kie-callback function. fml-generate-pfp points
// at this URL via getCallbackUrl() so only fmlbot tasks come here.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { sendTelegramMessage, sendTelegramPhoto, deleteTelegramMessage } from "../_shared/telegram.ts";

// ---------- types ----------

type KieWebhookPayload = {
  code: number;
  msg: string;
  data: {
    taskId: string;
    state: "waiting" | "queuing" | "generating" | "success" | "fail";
    resultJson?: string;
    failMsg?: string | null;
  };
};

type TelegramMetadata = {
  chat_id?: number;
  message_id?: number;
  user_id?: number | null;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  ack_message_id?: number | null;
  success_template?: string | null;
};

type GenerationMetadata = Record<string, unknown> & {
  source?: string;
  telegram?: TelegramMetadata | null;
  telegram_bot_id?: string;
  success_template?: string | null;
};

type GenerationRow = {
  task_id: string;
  project_id: string;
  status: string;
  result_url: string | null;
  metadata: GenerationMetadata | null;
};

type TelegramBotRow = {
  id: string;
  bot_identifier: string;
  secret_name: string;
};

// ---------- env ----------

const SUPABASE_URL = Deno.env.get("INTERNAL_SUPABASE_URL") ??
  Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("INTERNAL_SUPABASE_SERVICE_ROLE_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const KIE_CALLBACK_TOKEN = Deno.env.get("KIE_CALLBACK_TOKEN");

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error("Missing required env vars for fml-kie-callback");
  throw new Error("fml-kie-callback misconfigured");
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
  global: { headers: { "X-Client-Info": "fml-kie-callback" } },
});

const GENERIC_FAILURE_MESSAGE =
  "Something went wrong generating your facepalm. Please try again in a bit.";

const POLICY_FAILURE_MESSAGE =
  "Couldn't generate this one — the subject was filtered out. " +
  "If you're trying a celebrity by name, send their photo with /fmlpfp caption instead.";

// Brand / vendor names that should never reach a user.
const SENSITIVE_BRANDS = [
  /\bgoogle\b/gi,
  /\bgenerative ai\b/gi,
  /\bgemini\b/gi,
  /\bnano[\s-]?banana\b/gi,
  /\bseedream\b/gi,
  /\bbytedance\b/gi,
  /\bkie\.?ai\b/gi,
  /\bkie\b/gi,
  /\bopenai\b/gi,
  /\bgpt[-\s]?\d?\.?\d?\b/gi,
  /\bsupabase\b/gi,
  /\bvercel\b/gi,
  /\bcloudflare\b/gi,
];

function sanitizeUpstreamError(text: string | null | undefined): string {
  if (!text || !text.trim()) return GENERIC_FAILURE_MESSAGE;
  const lower = text.toLowerCase();
  // Detect content-policy / safety blocks and use the friendly variant
  if (
    lower.includes("policy") ||
    lower.includes("safety") ||
    lower.includes("filtered") ||
    lower.includes("prohibited")
  ) {
    return POLICY_FAILURE_MESSAGE;
  }
  // Strip any sensitive brand names from any other failure
  let cleaned = text;
  for (const re of SENSITIVE_BRANDS) cleaned = cleaned.replace(re, "");
  cleaned = cleaned.replace(/\s{2,}/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > 200) {
    return GENERIC_FAILURE_MESSAGE;
  }
  return cleaned;
}

// ---------- helpers ----------

/** Pass-through. nano-banana-2 outputs ~570KB JPEGs natively which fit
 *  Telegram's 5MB sendPhoto-by-URL limit, so no compression needed.
 *  Also wsrv.nl was being blocked by Cloudflare on the /na2/ URL path. */
function compressUrl(rawUrl: string): string {
  return rawUrl;
}

function extractResultUrl(resultJson: string | undefined): string | null {
  if (!resultJson) return null;
  try {
    const parsed = JSON.parse(resultJson) as { resultUrls?: string[] };
    return parsed.resultUrls?.[0] ?? null;
  } catch (err) {
    console.error("Failed to parse resultJson", err);
    return null;
  }
}

function mapStateToStatus(state: string): string {
  if (state === "success") return "success";
  if (state === "fail") return "failed";
  return "processing";
}

async function fetchBotToken(botId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from("telegram_bots")
    .select("id, bot_identifier, secret_name")
    .eq("id", botId)
    .maybeSingle<TelegramBotRow>();

  if (error || !data) {
    console.error("Failed to fetch bot row", botId, error);
    return null;
  }
  return Deno.env.get(data.secret_name) ?? null;
}

async function deliverToTelegram(
  generation: GenerationRow,
  status: string,
  compressedUrl: string | null,
  failMsg: string | null,
): Promise<void> {
  const metadata = generation.metadata ?? {};
  if (metadata.source !== "telegram") return;

  const tg = metadata.telegram ?? {};
  const chatId = tg.chat_id;
  const messageId = tg.message_id;
  const ackMessageId = tg.ack_message_id;
  const botId = metadata.telegram_bot_id as string | undefined;

  if (!chatId || !botId) {
    console.warn("Missing telegram routing info", { chatId, botId });
    return;
  }

  const token = await fetchBotToken(botId);
  if (!token) {
    console.error("No token for bot", botId);
    return;
  }

  // Delete the earlier ack message
  if (typeof ackMessageId === "number") {
    await deleteTelegramMessage(token, chatId, ackMessageId);
  }

  if (status === "success" && compressedUrl) {
    const caption = (tg.success_template ?? metadata.success_template ?? "🤦").trim();
    try {
      await sendTelegramPhoto(token, {
        chat_id: chatId,
        photo: compressedUrl,
        caption: caption.length > 0 ? caption : undefined,
        parse_mode: "Markdown",
        reply_to_message_id: messageId,
        allow_sending_without_reply: true,
      });
    } catch (err) {
      console.error("sendPhoto with compressed URL failed", err);
      // Fallback: send the raw kie.ai URL (might also fail if too big, but try)
      try {
        await sendTelegramPhoto(token, {
          chat_id: chatId,
          photo: generation.result_url ?? compressedUrl,
          caption: caption.length > 0 ? caption : undefined,
          parse_mode: "Markdown",
          reply_to_message_id: messageId,
          allow_sending_without_reply: true,
        });
      } catch (fallbackErr) {
        console.error("Fallback delivery also failed", fallbackErr);
        await sendTelegramMessage(token, {
          chat_id: chatId,
          text: "Your facepalm is ready but I couldn't deliver the image. Try again.",
          reply_to_message_id: messageId,
          allow_sending_without_reply: true,
        }).catch(() => {});
      }
    }
  } else if (status === "failed") {
    const errorText = sanitizeUpstreamError(failMsg);
    await sendTelegramMessage(token, {
      chat_id: chatId,
      text: errorText,
      reply_to_message_id: messageId,
      allow_sending_without_reply: true,
    }).catch((err) => console.error("Failure msg send failed", err));
  }
}

async function updateGeneration(
  taskId: string,
  status: string,
  compressedUrl: string | null,
  payload: KieWebhookPayload,
): Promise<GenerationRow | null> {
  const update = {
    status,
    result_url: compressedUrl,
    result: payload,
    completed_at: status === "success" || status === "failed"
      ? new Date().toISOString()
      : null,
  };

  const { data, error } = await supabase
    .from("project_generations")
    .update(update)
    .eq("task_id", taskId)
    .select("task_id, project_id, status, result_url, metadata")
    .maybeSingle<GenerationRow>();

  if (error) {
    console.error("Failed to update generation", error);
    return null;
  }
  return data;
}

// ---------- handler ----------

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Verify kie.ai callback token
  if (KIE_CALLBACK_TOKEN) {
    const url = new URL(req.url);
    const token = url.searchParams.get("token");
    if (token !== KIE_CALLBACK_TOKEN) {
      console.warn("Bad callback token");
      return new Response("Unauthorized", { status: 401 });
    }
  }

  let payload: KieWebhookPayload;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "invalid_json" }), { status: 400 });
  }

  const taskId = payload.data?.taskId;
  const state = payload.data?.state;
  if (!taskId || !state) {
    return new Response(JSON.stringify({ error: "missing_task_data" }), { status: 400 });
  }

  // Only act on terminal states
  if (state !== "success" && state !== "fail") {
    return new Response(JSON.stringify({ status: "ignored", state }), { status: 200 });
  }

  const status = mapStateToStatus(state);
  const rawUrl = state === "success" ? extractResultUrl(payload.data.resultJson) : null;
  const compressedUrl = rawUrl ? compressUrl(rawUrl) : null;

  // Update DB
  const generation = await updateGeneration(taskId, status, compressedUrl, payload);
  if (!generation) {
    return new Response(JSON.stringify({ status: "not_found", taskId }), { status: 200 });
  }

  // Deliver via Telegram if applicable
  await deliverToTelegram(generation, status, compressedUrl, payload.data.failMsg ?? null);

  return new Response(
    JSON.stringify({ status: "processed", taskId, state }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});
