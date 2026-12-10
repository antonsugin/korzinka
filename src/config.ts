import "dotenv/config";
import { z } from "zod";

const allowedChatIdsSchema = z
  .string()
  .min(1, "ALLOWED_CHAT_IDS must contain at least one Telegram chat ID")
  .transform((raw, ctx): number[] => {
    const parts = raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    if (parts.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "ALLOWED_CHAT_IDS must contain at least one numeric chat ID",
      });
      return z.NEVER;
    }

    const ids: number[] = [];
    for (const part of parts) {
      if (!/^-?\d+$/.test(part)) {
        ctx.addIssue({
          code: "custom",
          message: "ALLOWED_CHAT_IDS must be a comma-separated list of integer chat IDs",
        });
        return z.NEVER;
      }

      const parsed = Number(part);
      if (!Number.isSafeInteger(parsed)) {
        ctx.addIssue({
          code: "custom",
          message: "ALLOWED_CHAT_IDS contains an out-of-range integer",
        });
        return z.NEVER;
      }

      ids.push(parsed);
    }

    return ids;
  });

const envSchema = z.object({
  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN is required"),
  ALLOWED_CHAT_IDS: allowedChatIdsSchema,
  WEBHOOK_SECRET_TOKEN: z
    .string()
    .regex(
      /^[A-Za-z0-9_-]{1,256}$/,
      "WEBHOOK_SECRET_TOKEN must be 1–256 characters matching [A-Za-z0-9_-]"
    ),

  // AI Providers
  AI_PROVIDER: z.enum(["gemini", "groq"]).default("gemini"),
  GEMINI_API_KEY: z.string().min(1, "GEMINI_API_KEY is required"),
  GEMINI_MODEL: z.string().min(1).default("gemini-3.5-flash"),
  GROQ_API_KEY: z.string().min(1, "GROQ_API_KEY is required"),
  GROQ_WHISPER_MODEL: z.string().min(1).default("whisper-large-v3-turbo"),
  GROQ_LLM_MODEL: z.string().min(1).default("openai/gpt-oss-120b"),

  // Upstash Redis
  UPSTASH_REDIS_REST_URL: z.string().url("UPSTASH_REDIS_REST_URL must be a valid URL"),
  UPSTASH_REDIS_REST_TOKEN: z.string().min(1, "UPSTASH_REDIS_REST_TOKEN is required"),
});

export type AppConfig = z.infer<typeof envSchema>;

function loadConfig(): AppConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}

export const config: AppConfig = loadConfig();
