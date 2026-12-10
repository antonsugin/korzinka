import { config } from "../config.js";

function getSecretValues(): string[] {
  return [
    config.TELEGRAM_BOT_TOKEN,
    config.GEMINI_API_KEY,
    config.GROQ_API_KEY,
    config.UPSTASH_REDIS_REST_TOKEN,
    config.WEBHOOK_SECRET_TOKEN,
  ].filter((value) => value.length > 0);
}

export function redactSecrets(input: string): string {
  let sanitized = input;
  for (const secret of getSecretValues()) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  for (const chatId of config.ALLOWED_CHAT_IDS) {
    sanitized = sanitized.split(String(chatId)).join("[REDACTED_CHAT_ID]");
  }
  return sanitized;
}

export function formatSafeError(err: unknown): string {
  if (err instanceof Error) {
    const extras = err as Error & { status?: unknown; code?: unknown };
    const meta: string[] = [];
    if (extras.status !== undefined) meta.push(`status=${String(extras.status)}`);
    if (extras.code !== undefined) meta.push(`code=${String(extras.code)}`);
    const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
    return redactSecrets(`${err.name}${suffix}: ${err.message}`);
  }
  return redactSecrets(String(err));
}

export function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes("message is not modified");
}
