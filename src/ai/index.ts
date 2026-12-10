import { config } from "../config.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import {
  isTransientAiError,
  type ParseInput,
  type ParseResult,
  type VoiceParser,
} from "./types.js";

class FallbackVoiceParser implements VoiceParser {
  public readonly name: string;

  constructor(
    private readonly primary: VoiceParser,
    private readonly fallback: VoiceParser
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  public async parse(input: ParseInput): Promise<ParseResult> {
    try {
      return await this.primary.parse(input);
    } catch (err) {
      const canFallback =
        input.media.kind !== "image" && isTransientAiError(err);
      if (!canFallback) {
        throw err;
      }

      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[ai] Primary provider "${this.primary.name}" failed with transient error (${reason}); falling back to "${this.fallback.name}".`
      );
      return this.fallback.parse(input);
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
  isTransientAiError,
  TransientAiError,
  UnsupportedMediaError,
  type CurrentCartItem,
  type ParseInput,
  type ParseMedia,
  type ParseResult,
  type VoiceParser,
} from "./types.js";
