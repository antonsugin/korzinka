import { Bot } from "grammy";
import { config } from "../config.js";
import { claimUpdate } from "../storage/cartRepo.js";
import { formatSafeError } from "../utils/redact.js";
import { registerCallbackHandlers } from "./handlers/callbacks.js";
import { registerCommandHandlers } from "./handlers/commands.js";
import { registerInputHandlers } from "./handlers/input.js";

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

  // 4. Global error handler (all logs routed through secret redactor).
  bot.catch((err) => {
    const updateId = err.ctx.update.update_id;
    console.error(
      `[bot] Unhandled error on update ${updateId}: ${formatSafeError(err.error)}`
    );
  });

  return bot;
}
