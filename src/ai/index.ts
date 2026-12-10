import { config } from "../config.js";
import { redis } from "../storage/redis.js";
import { formatSafeError } from "../utils/redact.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import {
  shouldTriggerGeminiCooldown,
  UnsupportedMediaError,
  type ParseInput,
  type ParseResult,
  type VoiceParser,
} from "./types.js";

export const GEMINI_COOLDOWN_KEY = "ai:gemini:cooldown";
const GEMINI_COOLDOWN_TTL_SECONDS = 180;
const TOTAL_DEADLINE_MS = 22_000;

async function isGeminiInCooldown(): Promise<boolean> {
  try {
    const exists = await redis.exists(GEMINI_COOLDOWN_KEY);
    return exists === 1;
  } catch {
    return false;
  }
}

async function activateGeminiCooldown(): Promise<void> {
  try {
    await redis.set(GEMINI_COOLDOWN_KEY, "1", {
      ex: GEMINI_COOLDOWN_TTL_SECONDS,
    });
  } catch {
    // Ignore Redis cooldown write errors.
  }
}

class FallbackVoiceParser implements VoiceParser {
  public readonly name: string;

  constructor(
    private readonly primary: VoiceParser,
    private readonly fallback: VoiceParser
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  public async parse(input: ParseInput): Promise<ParseResult> {
    const deadlineAt = input.deadlineAt ?? Date.now() + TOTAL_DEADLINE_MS;
    const boundedInput: ParseInput = { ...input, deadlineAt };

    if (input.media.kind !== "image" && (await isGeminiInCooldown())) {
      console.warn(
        `[ai] Gemini cooldown active (${GEMINI_COOLDOWN_TTL_SECONDS}s); routing ${input.media.kind} directly to "${this.fallback.name}".`
      );
      return this.fallback.parse(boundedInput);
    }

    try {
      return await this.primary.parse(boundedInput);
    } catch (err) {
      if (err instanceof UnsupportedMediaError) {
        throw err;
      }

      if (shouldTriggerGeminiCooldown(err)) {
        await activateGeminiCooldown();
      }

      if (input.media.kind === "image") {
        throw err;
      }

      console.warn(
        `[ai] Primary provider "${this.primary.name}" failed (${formatSafeError(err)}); falling back to "${this.fallback.name}".`
      );
      return this.fallback.parse(boundedInput);
    }
  }
}

export function createVoiceParser(): VoiceParser {
  if (config.AI_PROVIDER === "groq") {
    return new GroqProvider();
  }

  const gemini = new GeminiProvider();
  if (config.GROQ_API_KEY.trim().length > 0) {
    return new FallbackVoiceParser(gemini, new GroqProvider());
  }
  return gemini;
}

export const voiceParser: VoiceParser = createVoiceParser();

export { GeminiProvider } from "./gemini.js";
export { GroqProvider } from "./groq.js";
export {
  shouldTriggerGeminiCooldown,
  TransientAiError,
  UnsupportedMediaError,
  type CurrentCartItem,
  type ParseInput,
  type ParseMedia,
  type ParseResult,
  type VoiceParser,
} from "./types.js";
