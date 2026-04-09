const TELEGRAM_MAX_ATTEMPTS = 3;
const TELEGRAM_BASE_DELAY_MS = 500;

type TelegramApiEnvelope<T = unknown> = {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: Record<string, unknown>;
};

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendTelegramRequest<T>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<TelegramApiEnvelope<T>> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = await response.json().catch(() => null) as
        | TelegramApiEnvelope<T>
        | null;

      if (response.ok && body && body.ok !== false) {
        return body;
      }

      lastError = {
        status: response.status,
        body,
      };
      console.error("Telegram API error", method, lastError);
    } catch (err) {
      lastError = err;
      console.error("Telegram request failed", method, err);
    }

    if (attempt < TELEGRAM_MAX_ATTEMPTS) {
      await delay(TELEGRAM_BASE_DELAY_MS * attempt);
    }
  }

  const serializedError = (() => {
    try {
      return JSON.stringify(lastError);
    } catch (_err) {
      return String(lastError);
    }
  })();

  throw new Error(`telegram_api_error:${method}:${serializedError}`);
}

export async function sendTelegramMessage(
  token: string,
  payload: Record<string, unknown>,
) {
  return await sendTelegramRequest(token, "sendMessage", payload);
}

export async function sendTelegramPhoto(
  token: string,
  payload: Record<string, unknown>,
) {
  return await sendTelegramRequest(token, "sendPhoto", payload);
}

export async function deleteTelegramMessage(
  token: string,
  chatId: number,
  messageId: number,
) {
  try {
    return await sendTelegramRequest(token, "deleteMessage", {
      chat_id: chatId,
      message_id: messageId,
    });
  } catch (err) {
    console.error("Telegram deleteMessage error", { chatId, messageId }, err);
    return null;
  }
}
