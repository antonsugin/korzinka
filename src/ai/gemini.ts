import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { config } from "../config.js";
import {
  buildMediaUserPrompt,
  buildTextUserPrompt,
  SYSTEM_PROMPT,
} from "./prompt.js";
import {
  isTransientAiError,
  parseAndValidateResult,
  TransientAiError,
  type ParseInput,
  type ParseResult,
  type VoiceParser,
} from "./types.js";

const AUDIO_TEXT_TIMEOUT_MS = 8_000;
const IMAGE_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 500;

const itemSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    category: { type: Type.INTEGER },
  },
  required: ["name", "category"],
};

const parseResultResponseSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: ["update_cart", "recipe"],
    },
    add: {
      type: Type.ARRAY,
      items: itemSchema,
    },
    removeIds: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    editItems: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          newName: { type: Type.STRING },
        },
        required: ["id", "newName"],
      },
    },
    recipe: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        dishName: { type: Type.STRING },
        ingredients: {
          type: Type.ARRAY,
          items: itemSchema,
        },
      },
      required: ["dishName", "ingredients"],
    },
  },
  required: ["intent", "add", "removeIds", "editItems", "recipe"],
};

function sanitizeGeminiError(err: unknown, apiKey: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return apiKey ? raw.split(apiKey).join("[REDACTED]") : raw;
}

function is503Error(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return false;
  const withStatus = err as Error & { status?: unknown };
  if (withStatus.status === 503) return true;
  const msg = err.message.toLowerCase();
  return msg.includes("503") || msg.includes("unavailable");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GeminiProvider implements VoiceParser {
  public readonly name = "gemini";
  private readonly ai: GoogleGenAI;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(options?: { apiKey?: string; model?: string }) {
    this.apiKey = options?.apiKey ?? config.GEMINI_API_KEY;
    this.model = options?.model ?? config.GEMINI_MODEL;
    this.ai = new GoogleGenAI({ apiKey: this.apiKey });
  }

  public async parse(input: ParseInput): Promise<ParseResult> {
    const parts = this.buildParts(input);
    const timeoutMs =
      input.media.kind === "image" ? IMAGE_TIMEOUT_MS : AUDIO_TEXT_TIMEOUT_MS;

    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: [{ role: "user", parts }],
          config: {
            systemInstruction: SYSTEM_PROMPT,
            responseMimeType: "application/json",
            responseSchema: parseResultResponseSchema,
            thinkingConfig: {
              thinkingBudget: 0,
            },
            abortSignal: AbortSignal.timeout(timeoutMs),
          },
        });

        const text = (response.text ?? "").trim();
        if (!text) {
          throw new Error("Gemini returned an empty response");
        }
        return parseAndValidateResult(text);
      } catch (err) {
        lastError = err;
        if (attempt === 1 && is503Error(err)) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        break;
      }
    }

    const sanitized = sanitizeGeminiError(lastError, this.apiKey);
    if (isTransientAiError(lastError)) {
      const status =
        lastError instanceof Error &&
        typeof (lastError as Error & { status?: unknown }).status === "number"
          ? ((lastError as Error & { status?: number }).status)
          : undefined;
      throw new TransientAiError(`Gemini transient error: ${sanitized}`, status);
    }
    throw new Error(`Gemini request failed: ${sanitized}`);
  }

  private buildParts(
    input: ParseInput
  ): Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
    const { media, currentItems } = input;
    if (media.kind === "text") {
      return [{ text: buildTextUserPrompt(media.text, currentItems) }];
    }

    return [
      { text: buildMediaUserPrompt(media.kind, currentItems) },
      {
        inlineData: {
          mimeType: media.mimeType,
          data: media.buffer.toString("base64"),
        },
      },
    ];
  }
}
