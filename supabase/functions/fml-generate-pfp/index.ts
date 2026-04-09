// FMLBot edge function — handles both PFP (i2i) and Random modes.
//
// POST with:
//   {userImageUrl}              → PFP mode: apply facepalm pose to user's image
//   {}  or  {prompt}            → Random mode: LLM generates creative prompt, applies to master only
//   {prompt, userImageUrl}      → PFP mode with custom user prompt (override default facepalm instruction)
//
// Always uses the fmlbot project row in Supabase and its master reference asset.
// Delegates async result handling to the existing kie-callback function.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

// ---------- types ----------

type ReferenceAsset = {
  position: number;
  source_url: string;
};

type Project = {
  id: string;
  slug: string;
  default_model: string | null;
  base_system_prompt: string | null;
};

type IncomingPayload = {
  userImageUrl?: string;
  prompt?: string;
  theme?: string;
  referenceLabel?: string;
  imageSize?: string;
  metadata?: Record<string, unknown> | null;
};

// ---------- env ----------

const SUPABASE_URL = Deno.env.get("INTERNAL_SUPABASE_URL") ??
  Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("INTERNAL_SUPABASE_SERVICE_ROLE_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const KIE_API_KEY = Deno.env.get("KIE_API_KEY");
// fmlbot uses its own callback (fml-kie-callback) instead of the shared
// kie-callback so we can compress the result before delivering it.
const FUNCTIONS_URL = (() => {
  if (!SUPABASE_URL) return null;
  const ref = new URL(SUPABASE_URL).hostname.split(".")[0];
  return `https://${ref}.functions.supabase.co`;
})();
const FML_CALLBACK_URL = `${FUNCTIONS_URL}/fml-kie-callback`;
const KIE_CALLBACK_TOKEN = Deno.env.get("KIE_CALLBACK_TOKEN");
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
const OPENAI_MODEL = Deno.env.get("OPENAI_MODEL") ?? "gpt-5.4-mini";

const FML_PROJECT_SLUG = "fmlbot";
const FML_REFERENCE_LABEL = "facepalm";
const FML_MODEL = "nano-banana-2";
const FML_RESOLUTION = "1K";

const DEFAULT_IMAGE_SIZE = "1:1";
const ALLOWED_IMAGE_SIZES = new Set([
  "1:1",
  "9:16",
  "16:9",
  "3:4",
  "4:3",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
  "auto",
]);

// Fixed prompt for PFP mode - applies facepalm pose to user's photo while preserving their style.
const PFP_MODE_PROMPT =
  "Apply the facepalm pose from the second image to the character in the first image. " +
  "Keep the first image's art style exactly. " +
  "Use a clean solid or gradient background suitable for a PFP.";

// Fixed wrapper for random mode - enforces viral PFP composition around the LLM's character idea.
// The character string includes the subject (real name OR archetype) AND outfit, so the model
// can render the actual person's face when a real name is given.
function buildRandomPrompt(characterDescription: string): string {
  return (
    `Generate a viral facepalm PFP using the reference image's art style: ${characterDescription}, ` +
    "doing the facepalm pose with one hand covering the face, frustrated and tired expression. " +
    "Render in the same 3D Pixar-like cartoon style as the reference image: smooth shading, " +
    "polished, slightly stylized but the subject must remain clearly recognizable. " +
    "Tight head and shoulders portrait crop, character fills the frame, " +
    "soft purple-to-blue gradient background, no scenery or environment, " +
    "no props beyond what is worn or held close to the body."
  );
}

// OpenAI meta-prompt for random mode.
// Returns JSON: {"title": "...", "character": "...", "is_real_person": bool}.
// - title: short label shown to user as Telegram caption
// - character: archetype + outfit description for the image model
// - is_real_person: true if the user theme names a real person/celebrity.
//   When true, the edge function rejects the request and asks the user
//   to upload a photo via PFP mode instead, because the image model's
//   content policy blocks generating real-person likenesses from text alone.
const RANDOM_PROMPT_SYSTEM_INSTRUCTION =
  "You design a viral facepalm PFP character. Return JSON only.\n\n" +
  "OUTPUT FORMAT (strict JSON):\n" +
  '{"title": "<1-3 word display name>", "character": "<archetype + outfit>", "is_real_person": <true|false>}\n\n' +
  "RULES:\n" +
  "1. is_real_person: true if the user theme names a SPECIFIC real human " +
  "(politician, celebrity, crypto founder, athlete, musician, historical figure, etc.). " +
  "false for archetypes / occupations / fictional characters / generic descriptions.\n" +
  "2. If is_real_person is true, set title to the person's name (e.g., 'Elon Musk', " +
  "'Saylor', 'Vitalik') and set character to an empty string. We will reject the " +
  "request before calling the image model.\n" +
  "3. If is_real_person is false:\n" +
  "   - title: a short 1-3 word name (e.g., 'Samurai', 'Crypto Trader', 'Pirate Captain')\n" +
  "   - character: archetype + outfit, format: '[a/an] [archetype] wearing [outfit]'\n" +
  "   - character examples:\n" +
  "     'a samurai warrior wearing red lacquer armor with a topknot'\n" +
  "     'a grumpy cowboy wearing a leather hat, dusty bandana, and brown vest'\n" +
  "     'a frustrated crypto trader wearing a black hoodie with a gold Bitcoin chain'\n" +
  "     'a roman gladiator wearing bronze armor and a red plume helmet'\n" +
  "     'a tired chef wearing a stained white apron and crumpled toque'\n" +
  "   - character must NEVER mention facepalm, scene, background, environment, " +
  "lighting, render style, art style, color of skin - the wrapper adds those.\n" +
  "4. If the user theme is generic ('something cool', 'random'), pick a creative " +
  "archetype yourself.\n" +
  "5. Return ONLY the JSON object - no preamble, no markdown fences";

if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !KIE_API_KEY || !FUNCTIONS_URL) {
  console.error("Missing required environment variables");
  throw new Error("fml-generate-pfp misconfigured");
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
  global: { headers: { "X-Client-Info": "fmlbot-edge" } },
});

// ---------- db helpers ----------

async function fetchProject(slug: string): Promise<Project> {
  const { data, error } = await supabase
    .from("projects")
    .select("id, slug, default_model, base_system_prompt")
    .eq("slug", slug)
    .maybeSingle<Project>();

  if (error) {
    console.error("Failed to load project", error);
    throw new Error("project_lookup_failed");
  }
  if (!data) throw new Error("project_not_found");
  return data;
}

async function fetchReferenceSet(projectId: string, label: string) {
  const { data, error } = await supabase
    .from("project_reference_sets")
    .select("id, label, project_reference_assets(position, source_url)")
    .eq("project_id", projectId)
    .eq("label", label)
    .eq("is_active", true)
    .limit(1);

  if (error) {
    console.error("Failed to load reference set", error);
    throw new Error("reference_set_lookup_failed");
  }

  const record = data?.[0];
  if (!record) throw new Error("reference_set_not_found");

  const assets = ((record.project_reference_assets as ReferenceAsset[]) ?? [])
    .slice()
    .sort((a, b) => a.position - b.position);

  if (assets.length === 0) throw new Error("reference_assets_missing");

  return {
    id: record.id as string,
    label: record.label as string,
    assets,
  };
}

// ---------- OpenAI prompt generation (random mode) ----------

type RandomCharacter = { title: string; character: string; is_real_person: boolean };

async function generateRandomCharacter(theme?: string): Promise<RandomCharacter> {
  if (!OPENAI_API_KEY) {
    // Fallback static character if OpenAI isn't configured
    return {
      title: "Cowboy",
      character: "a grumpy cowboy wearing a leather hat, dusty bandana, and brown vest",
      is_real_person: false,
    };
  }

  const userPrompt = theme
    ? `Theme: ${theme.trim()}. Return JSON.`
    : "Theme: surprise me with something creative. Return JSON.";

  const body = {
    model: OPENAI_MODEL,
    messages: [
      { role: "system", content: RANDOM_PROMPT_SYSTEM_INSTRUCTION },
      { role: "user", content: userPrompt },
    ],
    response_format: { type: "json_object" },
    max_completion_tokens: 200,
  };

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const text = await response.text();
    console.error("OpenAI error", response.status, text);
    throw new Error("openai_prompt_generation_failed");
  }

  const data = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("openai_empty_response");

  try {
    const parsed = JSON.parse(content) as Partial<RandomCharacter>;
    const title = (parsed.title ?? "").trim();
    const character = (parsed.character ?? "").trim();
    const isRealPerson = parsed.is_real_person === true;
    if (!title) {
      throw new Error("openai_missing_fields");
    }
    // For real-person themes the character can be empty (we reject before
    // calling the image model anyway). For archetypes character is required.
    if (!isRealPerson && !character) {
      throw new Error("openai_missing_fields");
    }
    return { title, character, is_real_person: isRealPerson };
  } catch (err) {
    console.error("Failed to parse OpenAI JSON", content, err);
    throw new Error("openai_invalid_json");
  }
}

// Build a clean Telegram caption template based on mode + LLM output.
function buildSuccessTemplate(
  mode: "pfp" | "random",
  character: RandomCharacter | null,
  userTheme: string | null,
): string {
  if (mode === "pfp") {
    return "🤦 Your facepalm PFP";
  }
  // random mode
  const title = character?.title ?? "Random";
  if (userTheme && userTheme.trim()) {
    return `🤦 *${title}*\n_(theme: ${userTheme.trim()})_`;
  }
  return `🤦 *${title}*`;
}

// ---------- kie.ai seedream call ----------

function getCallbackUrl(): string {
  if (!KIE_CALLBACK_TOKEN) return FML_CALLBACK_URL;
  return `${FML_CALLBACK_URL}?token=${encodeURIComponent(KIE_CALLBACK_TOKEN)}`;
}

async function createKieTask(
  prompt: string,
  imageUrls: string[],
  imageSize: string,
  callBackUrl: string,
) {
  const payload = {
    model: FML_MODEL,
    callBackUrl,
    input: {
      prompt,
      image_input: imageUrls,
      aspect_ratio: imageSize,
      resolution: FML_RESOLUTION,
      output_format: "jpg",
    },
  };

  const response = await fetch(
    "https://api.kie.ai/api/v1/jobs/createTask",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${KIE_API_KEY}`,
      },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    const text = await response.text();
    console.error("KIE createTask failed", response.status, text);
    throw new Error("kie_create_task_failed");
  }

  const body = await response.json() as {
    code: number;
    msg?: string;
    data?: { taskId?: string };
  };

  if (body.code !== 200 || !body.data?.taskId) {
    console.error("Unexpected KIE payload", body);
    throw new Error("kie_create_task_invalid_response");
  }

  return { taskId: body.data.taskId, payload };
}

async function createKieTaskWithRetry(params: {
  prompt: string;
  imageUrls: string[];
  imageSize: string;
  callBackUrl: string;
  attempts?: number;
}) {
  const { prompt, imageUrls, imageSize, callBackUrl, attempts = 2 } = params;
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    try {
      return await createKieTask(prompt, imageUrls, imageSize, callBackUrl);
    } catch (err) {
      lastError = err;
      console.warn(`KIE attempt ${i + 1} failed; retrying`, err);
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  throw lastError ?? new Error("kie_create_task_failed");
}

// ---------- db logging ----------

async function logQueuedGeneration(params: {
  projectId: string;
  referenceSetId: string;
  prompt: string;
  taskId: string;
  payload: unknown;
  metadata?: Record<string, unknown> | null;
}) {
  const { error } = await supabase.from("project_generations").insert({
    project_id: params.projectId,
    reference_set_id: params.referenceSetId,
    prompt: params.prompt,
    task_id: params.taskId,
    status: "processing",
    payload: params.payload,
    metadata: params.metadata ?? {},
  });

  if (error) {
    console.error("Failed to log generation", error);
  }
}

// ---------- request handler ----------

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let body: IncomingPayload;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "invalid_json" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const userImageUrl = body.userImageUrl?.trim();
  const customPrompt = body.prompt?.trim();
  const theme = body.theme?.trim();
  const referenceLabel = (body.referenceLabel ?? FML_REFERENCE_LABEL).trim();
  const requestedImageSize = body.imageSize?.trim();
  const imageSize = requestedImageSize && ALLOWED_IMAGE_SIZES.has(requestedImageSize)
    ? requestedImageSize
    : DEFAULT_IMAGE_SIZE;
  const metadata = (body.metadata && typeof body.metadata === "object")
    ? body.metadata
    : null;

  const mode: "pfp" | "random" = userImageUrl ? "pfp" : "random";

  try {
    // 1. Load project + master reference from DB
    const project = await fetchProject(FML_PROJECT_SLUG);
    const referenceSet = await fetchReferenceSet(project.id, referenceLabel);
    const masterUrls = referenceSet.assets.map((a) => a.source_url);

    // 2. Build imageUrls and prompt based on mode
    let imageUrls: string[];
    let finalPrompt: string;

    let randomCharacter: RandomCharacter | null = null;

    if (mode === "pfp") {
      imageUrls = [userImageUrl!, ...masterUrls];
      finalPrompt = customPrompt || PFP_MODE_PROMPT;
    } else {
      imageUrls = masterUrls;
      // Random mode: LLM returns {title, character, is_real_person}.
      if (customPrompt) {
        randomCharacter = { title: "Custom", character: customPrompt, is_real_person: false };
      } else {
        randomCharacter = await generateRandomCharacter(theme);
      }

      // Reject real-person themes early. The image model's content policy
      // blocks text-only generation of real people. Tell the user to upload
      // a photo via PFP mode instead.
      if (randomCharacter.is_real_person) {
        return new Response(
          JSON.stringify({
            error: "real_person_in_random_mode",
            title: randomCharacter.title,
            message:
              `I can't generate '${randomCharacter.title}' from a name alone. ` +
              "To facepalm a real person, send their photo with /fmlpfp as the caption.",
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        );
      }

      finalPrompt = buildRandomPrompt(randomCharacter.character);
    }

    // Build the Telegram caption template - this is what the user sees,
    // not the long seedream prompt.
    const successTemplate = buildSuccessTemplate(mode, randomCharacter, theme ?? null);

    // 3. Call kie.ai
    const callBackUrl = getCallbackUrl();
    const { taskId, payload } = await createKieTaskWithRetry({
      prompt: finalPrompt,
      imageUrls,
      imageSize,
      callBackUrl,
    });

    // 4. Log to DB
    // Inject success_template into metadata.telegram so kie-callback
    // shows our clean caption instead of the long seedream prompt.
    // Also override metadata.prompt with empty so the fallback is harmless.
    const incomingTelegram = (metadata && typeof metadata === "object" && "telegram" in metadata)
      ? (metadata as { telegram?: Record<string, unknown> }).telegram ?? {}
      : {};
    const enrichedTelegram = { ...incomingTelegram, success_template: successTemplate };

    await logQueuedGeneration({
      projectId: project.id,
      referenceSetId: referenceSet.id,
      prompt: finalPrompt,
      taskId,
      payload,
      metadata: {
        ...metadata,
        telegram: enrichedTelegram,
        prompt: "", // hide long seedream prompt from kie-callback fallback
        success_template: successTemplate,
        mode,
        user_image_url: userImageUrl ?? null,
        theme: theme ?? null,
        random_title: randomCharacter?.title ?? null,
        random_character: randomCharacter?.character ?? null,
        generated_by: "fml-generate-pfp",
      },
    });

    // 5. Return taskId to caller
    return new Response(
      JSON.stringify({
        status: "queued",
        taskId,
        mode,
        project: FML_PROJECT_SLUG,
        referenceLabel,
        imageSize,
        title: randomCharacter?.title ?? null,
        successTemplate,
        message: "Generation queued",
      }),
      {
        status: 202,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    console.error("Edge function error", err);
    const message = err instanceof Error ? err.message : "unknown_error";
    const statusCode = message === "project_not_found" ||
        message === "reference_set_not_found"
      ? 404
      : 400;

    return new Response(JSON.stringify({ error: message }), {
      status: statusCode,
      headers: { "Content-Type": "application/json" },
    });
  }
});
