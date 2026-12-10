import { config } from "../config.js";
import { buildTextUserPrompt, SYSTEM_PROMPT } from "./prompt.js";
import {
  parseAndValidateResult,
  TransientAiError,
  UnsupportedMediaError,
  type ParseInput,
  type ParseResult,
  type VoiceParser,
} from "./types.js";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const REQUEST_TIMEOUT_MS = 15_000;
const WHISPER_BILINGUAL_HINT =
  "Помидоры, potatoes, молоко, bananas, хлеб, сыр, оливье, убери.";

interface GroqTranscriptionResponse {
  text?: string;
}

interface GroqChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

function sanitizeGroqError(raw: string, apiKey: string): string {
  return apiKey ? raw.split(apiKey).join("[REDACTED]") : raw;
}

function extensionForMime(mimeType: string): string {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "mp3";
  if (mimeType.includes("wav")) return "wav";
  if (mimeType.includes("mp4") || mimeType.includes("m4a")) return "m4a";
  return "ogg";
}

export class GroqProvider implements VoiceParser {
  public readonly name = "groq";
  private readonly apiKey: string;
  private readonly whisperModel: string;
  private readonly llmModel: string;

  constructor(options?: {
    apiKey?: string;
    whisperModel?: string;
    llmModel?: string;
  }) {
    this.apiKey = options?.apiKey ?? config.GROQ_API_KEY;
    this.whisperModel = options?.whisperModel ?? config.GROQ_WHISPER_MODEL;
    this.llmModel = options?.llmModel ?? config.GROQ_LLM_MODEL;
  }

  public async parse(input: ParseInput): Promise<ParseResult> {
    if (input.media.kind === "image") {
      throw new UnsupportedMediaError(
        "📷 Распознавание фото доступно только через Gemini (AI_PROVIDER=gemini)."
      );
    }

    const text =
      input.media.kind === "audio"
        ? await this.transcribeAudio(input.media.buffer, input.media.mimeType)
        : input.media.text;

    return this.parseTextToJson(text, input.currentItems);
  }

  private async transcribeAudio(
    buffer: Buffer,
    mimeType: string
  ): Promise<string> {
    const form = new FormData();
    const ext = extensionForMime(mimeType);
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
    form.append("file", blob, `voice.${ext}`);
    form.append("model", this.whisperModel);
    form.append("response_format", "json");
    form.append("prompt", WHISPER_BILINGUAL_HINT);

    let response: Response;
    try {
      response = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = sanitizeGroqError(
        err instanceof Error ? err.message : String(err),
        this.apiKey
      );
      throw new TransientAiError(`Groq Whisper network/timeout error: ${msg}`);
    }

    if (!response.ok) {
      const body = sanitizeGroqError(await response.text(), this.apiKey);
      if (response.status === 503 || response.status === 429 || response.status === 504) {
        throw new TransientAiError(
          `Groq Whisper HTTP ${response.status}: ${body}`,
          response.status
        );
      }
      throw new Error(`Groq Whisper HTTP ${response.status}: ${body}`);
    }

    const payload = (await response.json()) as GroqTranscriptionResponse;
    const transcript = (payload.text ?? "").trim();
    if (!transcript) {
      throw new Error("Groq Whisper returned an empty transcript");
    }
    return transcript;
  }

  private async parseTextToJson(
    text: string,
    currentItems: ParseInput["currentItems"]
  ): Promise<ParseResult> {
    let response: Response;
    try {
      response = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.llmModel,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: buildTextUserPrompt(text, currentItems) },
          ],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = sanitizeGroqError(
        err instanceof Error ? err.message : String(err),
        this.apiKey
      );
      throw new TransientAiError(`Groq LLM network/timeout error: ${msg}`);
    }

    if (!response.ok) {
      const body = sanitizeGroqError(await response.text(), this.apiKey);
      if (response.status === 503 || response.status === 429 || response.status === 504) {
        throw new TransientAiError(
          `Groq LLM HTTP ${response.status}: ${body}`,
          response.status
        );
      }
      throw new Error(`Groq LLM HTTP ${response.status}: ${body}`);
    }

    const payload = (await response.json()) as GroqChatCompletionResponse;
    const content = (payload.choices?.[0]?.message?.content ?? "").trim();
    if (!content) {
      throw new Error("Groq LLM returned an empty completion");
    }
    return parseAndValidateResult(content);
  }
}
