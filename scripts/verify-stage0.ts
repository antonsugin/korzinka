import { GoogleGenAI } from "@google/genai";
import { Redis } from "@upstash/redis";
import { Bot } from "grammy";
import { config } from "../src/config.js";

const SECRET_VALUES = [
  config.TELEGRAM_BOT_TOKEN,
  config.GEMINI_API_KEY,
  config.GROQ_API_KEY,
  config.UPSTASH_REDIS_REST_TOKEN,
  config.WEBHOOK_SECRET_TOKEN,
].filter((value) => value.length > 0);

function redactSecrets(input: string): string {
  let sanitized = input;
  for (const secret of SECRET_VALUES) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  for (const chatId of config.ALLOWED_CHAT_IDS) {
    sanitized = sanitized.split(String(chatId)).join("[REDACTED_CHAT_ID]");
  }
  return sanitized;
}

function formatError(err: unknown): string {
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

async function verifyRedis(): Promise<void> {
  console.log("[1/4] Checking Upstash Redis connectivity...");
  const startedAt = Date.now();
  const redis = new Redis({
    url: config.UPSTASH_REDIS_REST_URL,
    token: config.UPSTASH_REDIS_REST_TOKEN,
  });

  const testKey = `stage0:healthcheck:${Date.now()}`;
  const expectedValue = "korzinka-ok";

  await redis.set(testKey, expectedValue, { ex: 60 });
  const fetched = await redis.get<string>(testKey);
  await redis.del(testKey);

  if (fetched !== expectedValue) {
    throw new Error(`Redis round-trip mismatch: expected "${expectedValue}", got "${String(fetched)}"`);
  }

  const latencyMs = Date.now() - startedAt;
  console.log(`  PASS: Upstash Redis SET/GET/DEL succeeded (${latencyMs} ms)`);
}

interface GroqModelsResponse {
  data?: Array<{ id?: string; active?: boolean }>;
}

async function verifyGroq(): Promise<boolean> {
  console.log("[2/4] Checking Groq API connectivity and model availability...");
  const startedAt = Date.now();

  const response = await fetch("https://api.groq.com/openai/v1/models", {
    method: "GET",
    headers: {
      Authorization: `Bearer ${config.GROQ_API_KEY}`,
    },
  });

  if (!response.ok) {
    const bodyText = redactSecrets(await response.text());
    throw new Error(`Groq models endpoint returned HTTP ${response.status}: ${bodyText}`);
  }

  const payload = (await response.json()) as GroqModelsResponse;
  const sortedIds = (payload.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => Boolean(id))
    .sort();
  const modelIds = new Set(sortedIds);

  const hasWhisper = modelIds.has(config.GROQ_WHISPER_MODEL);
  const hasLlm = modelIds.has(config.GROQ_LLM_MODEL);
  const latencyMs = Date.now() - startedAt;

  console.log(`  Found ${modelIds.size} models (${latencyMs} ms)`);
  console.log(`  - ${config.GROQ_WHISPER_MODEL}: ${hasWhisper ? "AVAILABLE" : "NOT FOUND"}`);
  console.log(`  - ${config.GROQ_LLM_MODEL}: ${hasLlm ? "AVAILABLE" : "NOT FOUND"}`);

  if (!hasWhisper || !hasLlm) {
    console.log("  Available Groq models:");
    for (const id of sortedIds) {
      console.log(`    - ${id}`);
    }
    console.error("  FAIL: One or more configured Groq models were not found in the Groq model catalog");
    return false;
  }

  console.log("  PASS: Groq API connectivity and configured models verified");
  return true;
}

async function listAvailableFlashModels(ai: GoogleGenAI): Promise<void> {
  console.log("  Listing available Gemini Flash models from API...");
  try {
    const pager = await ai.models.list();
    const allModels: string[] = [];
    for await (const model of pager) {
      if (model.name) {
        allModels.push(model.name);
      }
    }

    const flashModels = allModels.filter((name) => name.toLowerCase().includes("flash"));
    if (flashModels.length > 0) {
      for (const name of flashModels) {
        console.log(`    - ${name}`);
      }
    } else {
      console.log("    No models matching 'flash' found. All returned models:");
      for (const name of allModels) {
        console.log(`    - ${name}`);
      }
    }
  } catch (listErr) {
    console.error(`  Failed to list Gemini models: ${formatError(listErr)}`);
  }
}

async function verifyGeminiText(ai: GoogleGenAI): Promise<void> {
  console.log(`[3/4] Checking Gemini API via @google/genai (model: ${config.GEMINI_MODEL})...`);
  const startedAt = Date.now();

  try {
    const response = await ai.models.generateContent({
      model: config.GEMINI_MODEL,
      contents: "Reply with exactly: OK",
      config: {
        abortSignal: AbortSignal.timeout(25_000),
      },
    });

    const latencyMs = Date.now() - startedAt;
    const text = (response.text ?? "").trim();
    console.log(`  PASS: Gemini text ping succeeded (${latencyMs} ms). Response: ${JSON.stringify(text)}`);
  } catch (err) {
    const formatted = formatError(err);
    console.error(`  FAIL: Gemini text ping failed: ${formatted}`);
    await listAvailableFlashModels(ai);
    throw err;
  }
}

const BILINGUAL_TEST_PROMPT = [
  "You are a grocery list voice parser for a bilingual Russian + English family.",
  "Listen to this audio clip and return strictly valid JSON with the shape:",
  '{ "transcript": string, "items": Array<{ "name": string, "language": "ru" | "en" }> }',
  "Rules:",
  "- Keep Russian words in Russian (capitalized) and English words in English (capitalized).",
  "- Do not translate standalone English grocery items into Russian or vice versa.",
  "- Strip filler words (e.g., 'купить', 'надо', 'please', 'some').",
].join("\n");

async function verifyLiveTelegramVoice(ai: GoogleGenAI): Promise<void> {
  console.log("[4/4] Live Telegram voice message check...");
  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);

  const me = await bot.api.getMe();
  console.log(`  Connected to Telegram bot @${me.username} (id=${me.id})`);

  const webhookInfo = await bot.api.getWebhookInfo();
  if (webhookInfo.url) {
    throw new Error(
      `Telegram bot currently has a webhook configured (${redactSecrets(webhookInfo.url)}). Remove it before running polling verification.`
    );
  }

  let handled = false;
  let capturedError: unknown = null;

  const stopBot = async (): Promise<void> => {
    try {
      await bot.stop();
    } catch {
      // Ignore stop errors during shutdown
    }
  };

  const onSignal = (): void => {
    console.log("\n  Received termination signal, stopping polling...");
    void stopBot();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  bot.on("message:voice", async (ctx) => {
    if (handled) return;

    if (!config.ALLOWED_CHAT_IDS.includes(ctx.chat.id)) {
      console.log("  Ignored voice message from unlisted chat.");
      return;
    }

    handled = true;
    const voice = ctx.message.voice;
    console.log(
      `  Received voice message in allowed chat: duration=${voice.duration}s, mime_type=${voice.mime_type ?? "unknown"}, file_size=${voice.file_size ?? "unknown"} bytes`
    );

    try {
      const file = await ctx.getFile();
      if (!file.file_path) {
        throw new Error("Telegram getFile() did not return file_path");
      }

      const downloadUrl = `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
      const downloadStartedAt = Date.now();
      const fileRes = await fetch(downloadUrl);
      if (!fileRes.ok) {
        throw new Error(`Telegram file download failed with HTTP ${fileRes.status}`);
      }
      const audioBuffer = Buffer.from(await fileRes.arrayBuffer());
      const downloadMs = Date.now() - downloadStartedAt;
      console.log(`  Downloaded ${audioBuffer.length} bytes from Telegram (${downloadMs} ms)`);

      const geminiStartedAt = Date.now();
      const response = await ai.models.generateContent({
        model: config.GEMINI_MODEL,
        config: {
          responseMimeType: "application/json",
        },
        contents: [
          {
            role: "user",
            parts: [
              { text: BILINGUAL_TEST_PROMPT },
              {
                inlineData: {
                  mimeType: "audio/ogg",
                  data: audioBuffer.toString("base64"),
                },
              },
            ],
          },
        ],
      });
      const geminiMs = Date.now() - geminiStartedAt;
      const rawText = (response.text ?? "").trim();

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }

      console.log(`  PASS: Gemini accepted audio/ogg and responded in ${geminiMs} ms`);
      if (parsedJson !== null) {
        console.log("  Parsed JSON:");
        console.log(JSON.stringify(parsedJson, null, 2));
      } else {
        console.log("  Raw response (non-JSON):");
        console.log(rawText);
      }
    } catch (err) {
      capturedError = err;
    } finally {
      await stopBot();
    }
  });

  bot.catch((err) => {
    capturedError = err.error;
    void stopBot();
  });

  await bot.start({
    drop_pending_updates: true,
    allowed_updates: ["message"],
    onStart: () => {
      console.log("  READY: Waiting for one voice message in an allowed Telegram chat...");
    },
  });

  process.removeListener("SIGINT", onSignal);
  process.removeListener("SIGTERM", onSignal);

  if (capturedError) {
    throw capturedError;
  }

  if (!handled) {
    throw new Error("Polling stopped before a voice message was received.");
  }
}

async function main(): Promise<void> {
  const ai = new GoogleGenAI({ apiKey: config.GEMINI_API_KEY });

  await verifyRedis();
  const groqOk = await verifyGroq();
  await verifyGeminiText(ai);
  await verifyLiveTelegramVoice(ai);

  if (!groqOk) {
    console.error("\nStage 0 completed with Groq model incompatibility (see above).");
    process.exit(1);
  }

  console.log("\nStage 0 verification complete.");
}

main().catch((err) => {
  console.error(`\nStage 0 verification failed: ${formatError(err)}`);
  process.exit(1);
});
