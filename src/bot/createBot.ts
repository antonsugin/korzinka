import { Bot } from "grammy";
import { config } from "../config.js";
import { claimUpdate } from "../storage/cartRepo.js";
import { registerCallbackHandlers } from "./handlers/callbacks.js";
import { registerCommandHandlers } from "./handlers/commands.js";
import { registerInputHandlers } from "./handlers/input.js";

function sanitizeLog(input: string): string {
  const secrets = [
    config.TELEGRAM_BOT_TOKEN,
    config.GEMINI_API_KEY,
    config.GROQ_API_KEY,
    config.UPSTASH_REDIS_REST_TOKEN,
    config.WEBHOOK_SECRET_TOKEN,
  ].filter(Boolean);

  let sanitized = input;
  for (const secret of secrets) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  for (const chatId of config.ALLOWED_CHAT_IDS) {
    sanitized = sanitized.split(String(chatId)).join("[REDACTED_CHAT_ID]");
  }
  return sanitized;
}

export function createBot(): Bot {
  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
  const allowedChats = new Set<number>(config.ALLOWED_CHAT_IDS);

  // 1. Chat allowlist middleware — silently ignore updates from unlisted chats.
  bot.use(async (ctx, next) => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined || !allowedChats.has(chatId)) {
      return;
    }
    await next();
  });

  // 2. Atomic update deduplication via Upstash Redis (SET NX EX 300).
  bot.use(async (ctx, next) => {
    const claimed = await claimUpdate(ctx.update.update_id);
    if (!claimed) {
      return;
    }
    await next();
  });

  // 3. Register bot handlers.
  registerCommandHandlers(bot);
  registerCallbackHandlers(bot);
  registerInputHandlers(bot);

  // 4. Global error handler (zero secrets in logs).
  bot.catch((err) => {
    const updateId = err.ctx.update.update_id;
    const message =
      err.error instanceof Error ? err.error.message : String(err.error);
    console.error(
      `[bot] Unhandled error on update ${updateId}: ${sanitizeLog(message)}`
    );
  });

  return bot;
}
