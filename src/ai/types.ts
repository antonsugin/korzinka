import { z } from "zod";
import type { Category } from "../storage/types.js";

export type ParseMedia =
  | { kind: "audio"; buffer: Buffer; mimeType: string }
  | { kind: "image"; buffer: Buffer; mimeType: string }
  | { kind: "text"; text: string };

export interface CurrentCartItem {
  id: string;
  name: string;
  checked: boolean;
}

export interface ParseInput {
  media: ParseMedia;
  currentItems: CurrentCartItem[];
}

export const categorySchema: z.ZodType<Category> = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);

export const parsedItemSchema = z.object({
  name: z.string().trim().min(1),
  category: categorySchema,
});

export const parsedEditSchema = z.object({
  id: z.string().trim().min(1),
  newName: z.string().trim().min(1),
});

export const parsedRecipeSchema = z.object({
  dishName: z.string().trim().min(1),
  ingredients: z.array(parsedItemSchema).min(1),
});

export const parseResultSchema = z
  .object({
    intent: z.enum(["update_cart", "recipe"]),
    add: z.array(parsedItemSchema),
    removeIds: z.array(z.string().trim().min(1)),
    editItems: z.array(parsedEditSchema),
    recipe: parsedRecipeSchema.nullable(),
  })
  .superRefine((val, ctx) => {
    if (val.intent === "recipe" && val.recipe === null) {
      ctx.addIssue({
        code: "custom",
        path: ["recipe"],
        message: "recipe must be non-null when intent is 'recipe'",
      });
    }
    if (val.intent === "update_cart" && val.recipe !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["recipe"],
        message: "recipe must be null when intent is 'update_cart'",
      });
    }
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

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "TransientAiError";
    this.statusCode = statusCode;
  }
}

export function isTransientAiError(err: unknown): boolean {
  if (err instanceof TransientAiError) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }

  const withStatus = err as Error & { status?: unknown; code?: unknown };
  const status = typeof withStatus.status === "number" ? withStatus.status : undefined;
  if (status === 503 || status === 429 || status === 504) {
    return true;
  }

  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return true;
  }

  const msg = err.message.toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("aborted due to timeout")
  );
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
