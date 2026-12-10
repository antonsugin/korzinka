import { Bot } from "grammy";
import { config } from "../src/config.js";
import { formatSafeError, redactSecrets } from "../src/utils/redact.js";

const ALLOWED_UPDATES = ["message", "callback_query"] as const;

function resolveBaseUrl(): string {
  const urlFlag = process.argv.find((arg) => arg.startsWith("--url="));
  const raw = (
    urlFlag ? urlFlag.slice("--url=".length) : (process.env.WEBHOOK_URL ?? "")
  ).trim();

  if (!raw) {
    throw new Error(
      "Missing webhook URL. Pass --url=https://<your-project>.vercel.app or set WEBHOOK_URL."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: "${redactSecrets(raw)}"`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Telegram webhooks require an https:// URL.");
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      "Webhook base URL must not contain query parameters or hash fragments."
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  let normalized = `${parsed.origin}${normalizedPath}`;
  if (normalized.endsWith("/api/webhook")) {
    normalized = normalized.slice(0, -"/api/webhook".length);
  }
  return normalized;
}

async function main(): Promise<void> {
  const baseUrl = resolveBaseUrl();
  const webhookUrl = `${baseUrl}/api/webhook`;

  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
  const me = await bot.api.getMe();

  console.log(`Registering webhook for @${me.username} -> ${redactSecrets(webhookUrl)}`);

  await bot.api.setWebhook(webhookUrl, {
    secret_token: config.WEBHOOK_SECRET_TOKEN,
    allowed_updates: [...ALLOWED_UPDATES],
  });

  const info = await bot.api.getWebhookInfo();
  const safeInfo = {
    url: info.url ? redactSecrets(info.url) : "",
    has_custom_certificate: info.has_custom_certificate,
    pending_update_count: info.pending_update_count,
    allowed_updates: info.allowed_updates ?? [],
    ip_address: info.ip_address ?? null,
    last_error_date: info.last_error_date ?? null,
    last_error_message: info.last_error_message
      ? redactSecrets(info.last_error_message)
      : null,
  };

  console.log("Webhook registered successfully. Current getWebhookInfo:");
  console.log(JSON.stringify(safeInfo, null, 2));
}

main().catch((err) => {
  console.error(`Failed to set webhook: ${formatSafeError(err)}`);
  process.exit(1);
});
