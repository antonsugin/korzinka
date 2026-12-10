import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import type { Update } from "grammy/types";
import { createBot } from "../src/bot/createBot.js";
import { config } from "../src/config.js";
import { formatSafeError } from "../src/utils/redact.js";

const SECRET_HEADER = "x-telegram-bot-api-secret-token";

const bot = createBot();
let botInitPromise: Promise<void> | null = null;

function ensureBotInitialized(): Promise<void> {
  if (!botInitPromise) {
    botInitPromise = bot.init().catch((err) => {
      botInitPromise = null;
      throw err;
    });
  }
  return botInitPromise;
}

function isValidSecretToken(provided: string | null): boolean {
  if (!provided) return false;
  const expectedBuf = Buffer.from(config.WEBHOOK_SECRET_TOKEN, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json(
        { error: "Method Not Allowed" },
        { status: 405, headers: { Allow: "POST" } }
      );
    }

    const providedSecret = request.headers.get(SECRET_HEADER);
    if (!isValidSecretToken(providedSecret)) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    let update: Update;
    try {
      const body: unknown = await request.json();
      if (
        !body ||
        typeof body !== "object" ||
        typeof (body as { update_id?: unknown }).update_id !== "number"
      ) {
        return Response.json(
          { error: "Invalid Telegram update payload" },
          { status: 400 }
        );
      }
      update = body as Update;
    } catch {
      return Response.json({ error: "Malformed JSON body" }, { status: 400 });
    }

    waitUntil(
      ensureBotInitialized()
        .then(() => bot.handleUpdate(update))
        .catch((err) => {
          console.error("[webhook] update failed:", formatSafeError(err));
        })
    );

    return Response.json({ ok: true }, { status: 200 });
  },
};
