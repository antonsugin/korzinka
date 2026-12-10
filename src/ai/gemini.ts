import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { DEPARTMENT_IDS } from "../catalog.js";
import { config } from "../config.js";
import { formatSafeError } from "../utils/redact.js";
import {
  buildMediaUserPrompt,
  buildTextUserPrompt,
  SYSTEM_PROMPT,
} from "./prompt.js";
import {
  extractStatusCode,
  isTimeoutError,
  parseAndValidateResult,
  TransientAiError,
  type ParseInput,
  type ParseResult,
  type VoiceParser,
} from "./types.js";

const AUDIO_TEXT_TIMEOUT_MS = 8_000;
const IMAGE_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 500;
const FAST_503_RETRY_THRESHOLD_MS = 2_000;

const itemSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    department: { type: Type.STRING, enum: [...DEPARTMENT_IDS] },
    emoji: { type: Type.STRING },
  },
  required: ["name", "department", "emoji"],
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

function is503Error(err: unknown): boolean {
  if (isTimeoutError(err)) return false;
  const status = extractStatusCode(err);
  if (status === 503) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return msg.includes("503") || msg.includes("unavailable");
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GeminiProvider implements VoiceParser {
  public readonly name = "gemini";
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  constructor(options?: { apiKey?: string; model?: string }) {
    const apiKey = options?.apiKey ?? config.GEMINI_API_KEY;
    this.model = options?.model ?? config.GEMINI_MODEL;
    this.ai = new GoogleGenAI({ apiKey });
  }

  public async parse(input: ParseInput): Promise<ParseResult> {
    const parts = this.buildParts(input);
    const baseTimeoutMs =
      input.media.kind === "image" ? IMAGE_TIMEOUT_MS : AUDIO_TEXT_TIMEOUT_MS;

    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const timeoutMs = this.computeAttemptTimeout(baseTimeoutMs, input.deadlineAt);
      if (timeoutMs <= 0) {
        throw new TransientAiError("Gemini skipped: shared AI deadline exceeded", {
          isTimeout: true,
        });
      }

      const attemptStartedAt = Date.now();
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
        const elapsedMs = Date.now() - attemptStartedAt;
        const allow503Retry =
          input.media.kind === "image" ||
          elapsedMs < FAST_503_RETRY_THRESHOLD_MS;

        if (attempt === 1 && is503Error(err) && allow503Retry) {
          const remaining = input.deadlineAt
            ? input.deadlineAt - Date.now()
            : baseTimeoutMs;
          if (remaining > RETRY_DELAY_MS + 1_000) {
            await sleep(RETRY_DELAY_MS);
            continue;
          }
        }
        break;
      }
    }

    const sanitized = formatSafeError(lastError);
    const statusCode = extractStatusCode(lastError);
    const timedOut = isTimeoutError(lastError);

    if (timedOut || statusCode === 503 || statusCode === 429 || statusCode === 408) {
      throw new TransientAiError(`Gemini transient error: ${sanitized}`, {
        statusCode,
        isTimeout: timedOut,
      });
    }
    throw new Error(`Gemini request failed: ${sanitized}`);
  }

  private computeAttemptTimeout(
    baseTimeoutMs: number,
    deadlineAt?: number
  ): number {
    if (deadlineAt === undefined) return baseTimeoutMs;
    return Math.min(baseTimeoutMs, deadlineAt - Date.now());
  }

  private buildParts(
    input: ParseInput
  ): Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
    const { media, currentItems } = input;
    if (media.kind === "text") {
      return [{ text: buildTextUserPrompt(media.text, currentItems) }];
    }

    const caption = media.kind === "image" ? media.caption : undefined;
    return [
      { text: buildMediaUserPrompt(media.kind, currentItems, caption) },
      {
        inlineData: {
          mimeType: media.mimeType,
          data: media.buffer.toString("base64"),
        },
      },
    ];
  }
}
