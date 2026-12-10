import { z } from "zod";
import { resolveCatalogMeta, resolveDepartmentId } from "../catalog.js";

export type ParseMedia =
  | { kind: "audio"; buffer: Buffer; mimeType: string }
  | { kind: "image"; buffer: Buffer; mimeType: string; caption?: string }
  | { kind: "text"; text: string };

export interface CurrentCartItem {
  id: string;
  name: string;
  checked: boolean;
}

export interface ParseInput {
  media: ParseMedia;
  currentItems: CurrentCartItem[];
  deadlineAt?: number;
}

const MAX_AI_ARRAY_ITEMS = 50;

export const parsedItemSchema = z
  .object({
    name: z.coerce.string().trim().min(1),
    department: z.preprocess(
      (val) => resolveDepartmentId(val),
      z.string()
    ),
    emoji: z
      .preprocess((val) => (typeof val === "string" ? val.trim() : ""), z.string())
      .default(""),
  })
  .transform((item) => {
    const resolved = resolveCatalogMeta(item.name, item.department, item.emoji);
    return {
      name: item.name,
      department: resolved.department,
      emoji: resolved.emoji,
    };
  });

export const parsedEditSchema = z.object({
  id: z.coerce.string().trim().min(1),
  newName: z.coerce.string().trim().min(1),
});

export const parsedRecipeSchema = z.object({
  dishName: z.coerce.string().trim().min(1),
  ingredients: z.array(parsedItemSchema).max(MAX_AI_ARRAY_ITEMS).default([]),
});

const rawParseResultSchema = z.object({
  intent: z
    .preprocess(
      (val) => (val === "recipe" ? "recipe" : "update_cart"),
      z.enum(["update_cart", "recipe"])
    )
    .default("update_cart"),
  add: z.array(parsedItemSchema).max(MAX_AI_ARRAY_ITEMS).default([]),
  removeIds: z
    .array(z.coerce.string().trim().min(1))
    .max(MAX_AI_ARRAY_ITEMS)
    .default([]),
  editItems: z.array(parsedEditSchema).max(MAX_AI_ARRAY_ITEMS).default([]),
  recipe: parsedRecipeSchema.nullable().default(null),
});

export const parseResultSchema = rawParseResultSchema.transform((val) => {
  if (val.intent === "recipe") {
    if (!val.recipe || val.recipe.ingredients.length === 0) {
      return {
        intent: "update_cart" as const,
        add: val.add,
        removeIds: val.removeIds,
        editItems: val.editItems,
        recipe: null,
      };
    }
    return {
      intent: "recipe" as const,
      add: [],
      removeIds: [],
      editItems: [],
      recipe: val.recipe,
    };
  }

  return {
    intent: "update_cart" as const,
    add: val.add,
    removeIds: val.removeIds,
    editItems: val.editItems,
    recipe: null,
  };
});

export type ParseResult = z.infer<typeof parseResultSchema>;

export interface VoiceParser {
  readonly name: string;
  parse(input: ParseInput): Promise<ParseResult>;
}

export class UnsupportedMediaError extends Error {
  public readonly userMessage: string;

  constructor(userMessage: string) {
    super(userMessage);
    this.name = "UnsupportedMediaError";
    this.userMessage = userMessage;
  }
}

export class TransientAiError extends Error {
  public readonly statusCode?: number;
  public readonly isTimeout: boolean;

  constructor(
    message: string,
    options?: { statusCode?: number; isTimeout?: boolean }
  ) {
    super(message);
    this.name = "TransientAiError";
    this.statusCode = options?.statusCode;
    this.isTimeout = Boolean(options?.isTimeout);
  }
}

export function extractStatusCode(err: unknown): number | undefined {
  if (err instanceof TransientAiError && err.statusCode !== undefined) {
    return err.statusCode;
  }
  if (err instanceof Error) {
    const withStatus = err as Error & { status?: unknown; statusCode?: unknown };
    if (typeof withStatus.status === "number") return withStatus.status;
    if (typeof withStatus.statusCode === "number") return withStatus.statusCode;
  }
  return undefined;
}

export function isTimeoutError(err: unknown): boolean {
  if (err instanceof TransientAiError && err.isTimeout) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return true;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("deadline exceeded")
  );
}

export function shouldTriggerGeminiCooldown(err: unknown): boolean {
  if (isTimeoutError(err)) {
    return true;
  }
  const status = extractStatusCode(err);
  if (status === 429 || status === 503) {
    return true;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("503") ||
      msg.includes("429") ||
      msg.includes("unavailable") ||
      msg.includes("high demand") ||
      msg.includes("resource_exhausted")
    );
  }
  return false;
}

export function stripMarkdownJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function parseAndValidateResult(rawJson: string): ParseResult {
  const cleaned = stripMarkdownJsonFences(rawJson);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`AI provider returned invalid JSON: ${reason}`);
  }
  return parseResultSchema.parse(parsed);
}
