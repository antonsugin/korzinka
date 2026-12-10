import { voiceParser } from "./ai/index.js";
import { createBot } from "./bot/createBot.js";
import { config } from "./config.js";
import { formatSafeError } from "./utils/redact.js";

async function main(): Promise<void> {
  const bot = createBot();

  const webhookInfo = await bot.api.getWebhookInfo();
  if (webhookInfo.url) {
    console.warn(
      "[dev] Warning: Telegram webhook is currently configured. Long polling may conflict until the webhook is removed."
    );
  }

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`\n[dev] Received ${signal}, stopping bot...`);
    await bot.stop();
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await bot.start({
    allowed_updates: ["message", "callback_query"],
    onStart: (botInfo) => {
      console.log(
        `[dev] Bot @${botInfo.username} started in long-polling mode (AI_PROVIDER=${config.AI_PROVIDER}, parser=${voiceParser.name}, GEMINI_MODEL=${config.GEMINI_MODEL}, GROQ_LLM_MODEL=${config.GROQ_LLM_MODEL}).`
      );
    },
  });

  console.log("[dev] Bot stopped cleanly.");
}

main().catch((err) => {
  console.error(`[dev] Fatal startup error: ${formatSafeError(err)}`);
  process.exit(1);
});
