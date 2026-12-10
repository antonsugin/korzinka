import type { Bot, Context } from "grammy";
import {
  UnsupportedMediaError,
  voiceParser,
  type ParseMedia,
} from "../../ai/index.js";
import { config } from "../../config.js";
import {
  addItems,
  editItems,
  getState,
  removeItems,
  savePicker,
  saveState,
} from "../../storage/cartRepo.js";
import type { PickerSession } from "../../storage/types.js";
import { syncPinnedList } from "../ui/renderList.js";
import { renderPicker } from "../ui/renderPicker.js";

const FILE_DOWNLOAD_TIMEOUT_MS = 10_000;

async function setEyesReaction(
  ctx: Context,
  chatId: number,
  messageId: number
): Promise<void> {
  try {
    await ctx.api.setMessageReaction(chatId, messageId, [
      { type: "emoji", emoji: "👀" },
    ]);
  } catch {
    // Ignore reaction errors (unsupported chat or missing permissions).
  }
}

async function downloadTelegramFile(ctx: Context): Promise<Buffer> {
  const file = await ctx.getFile();
  if (!file.file_path) {
    throw new Error("Telegram getFile() returned no file_path");
  }

  const url = `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FILE_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Telegram file download failed with HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function truncateEcho(text: string): string {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const secrets = [
    config.TELEGRAM_BOT_TOKEN,
    config.GEMINI_API_KEY,
    config.GROQ_API_KEY,
    config.UPSTASH_REDIS_REST_TOKEN,
    config.WEBHOOK_SECRET_TOKEN,
  ].filter(Boolean);

  let cleaned = raw;
  for (const secret of secrets) {
    cleaned = cleaned.split(secret).join("[REDACTED]");
  }
  for (const id of config.ALLOWED_CHAT_IDS) {
    cleaned = cleaned.split(String(id)).join("[REDACTED_CHAT_ID]");
  }
  return cleaned;
}

async function processMediaInput(
  ctx: Context,
  chatId: number,
  messageId: number,
  userId: number,
  media: ParseMedia
): Promise<void> {
  try {
    const initialState = await getState(chatId);
    const result = await voiceParser.parse({
      media,
      currentItems: initialState.items.map((item) => ({
        id: item.id,
        name: item.name,
        checked: item.checked,
      })),
    });

    if (result.intent === "recipe" && result.recipe) {
      const session: PickerSession = {
        mode: "recipe",
        title: `🍳 ${result.recipe.dishName}`,
        options: result.recipe.ingredients.map((ing) => ({
          name: ing.name,
          category: ing.category,
          selected: true,
        })),
      };

      await savePicker(chatId, userId, session);
      const { text, reply_markup } = renderPicker(session);
      await ctx.reply(text, {
        reply_markup,
        reply_parameters: { message_id: messageId },
      });
      return;
    }

    let latestState = initialState;
    const removedNames: string[] = [];
    const editedDescriptions: string[] = [];
    const addedNames: string[] = [];
    const skippedDuplicates: string[] = [];

    if (result.removeIds.length > 0) {
      const removedRes = await removeItems(chatId, result.removeIds);
      latestState = removedRes.state;
      for (const item of removedRes.removed) {
        removedNames.push(item.name);
      }
    }

    if (result.editItems.length > 0) {
      const editRes = await editItems(chatId, result.editItems);
      latestState = editRes.state;
      for (const edit of editRes.edited) {
        editedDescriptions.push(`${edit.oldName} → ${edit.newName}`);
      }
    }

    if (result.add.length > 0) {
      const addRes = await addItems(chatId, result.add);
      latestState = addRes.state;
      for (const item of [...addRes.added, ...addRes.unchecked]) {
        addedNames.push(item.name);
      }
      skippedDuplicates.push(...addRes.skippedDuplicates);
    }

    const echoParts: string[] = [];
    if (addedNames.length > 0) {
      echoParts.push(`➕ ${addedNames.join(", ")}`);
    }
    if (removedNames.length > 0) {
      echoParts.push(`🗑 Убрано: ${removedNames.join(", ")}`);
    }
    if (editedDescriptions.length > 0) {
      echoParts.push(`✏️ ${editedDescriptions.join(", ")}`);
    }

    if (echoParts.length === 0) {
      if (skippedDuplicates.length > 0) {
        await ctx.reply(`👍 Уже в списке: ${skippedDuplicates.join(", ")}`, {
          reply_parameters: { message_id: messageId },
        });
      } else {
        await ctx.reply("🤷 Не удалось распознать товары.", {
          reply_parameters: { message_id: messageId },
        });
      }
      return;
    }

    const replyEcho = echoParts.join("\n");
    const listEcho = truncateEcho(echoParts.join(" • "));

    latestState = await saveState(chatId, {
      ...latestState,
      lastEcho: listEcho,
    });

    await syncPinnedList(ctx.api, chatId, latestState);
    await ctx.reply(replyEcho, {
      reply_parameters: { message_id: messageId },
    });
  } catch (err) {
    if (err instanceof UnsupportedMediaError) {
      await ctx.reply(err.userMessage, {
        reply_parameters: { message_id: messageId },
      });
      return;
    }

    console.error(`[input] Failed to process ${media.kind}: ${sanitizeErrorMessage(err)}`);
    await ctx.reply("⚠️ Не удалось обработать сообщение, попробуй ещё раз.", {
      reply_parameters: { message_id: messageId },
    });
  }
}

export function registerInputHandlers(bot: Bot): void {
  bot.on("message:voice", async (ctx) => {
    if (ctx.from?.is_bot) return;

    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;

    await setEyesReaction(ctx, chatId, messageId);

    let audioBuffer: Buffer;
    try {
      audioBuffer = await downloadTelegramFile(ctx);
    } catch (err) {
      console.error(`[input] Failed to download voice message: ${sanitizeErrorMessage(err)}`);
      await ctx.reply("⚠️ Не удалось скачать голосовое сообщение, попробуй ещё раз.", {
        reply_parameters: { message_id: messageId },
      });
      return;
    }

    const mimeType = ctx.message.voice.mime_type ?? "audio/ogg";
    await processMediaInput(ctx, chatId, messageId, userId, {
      kind: "audio",
      buffer: audioBuffer,
      mimeType,
    });
  });

  bot.on("message:text", async (ctx) => {
    if (ctx.from?.is_bot) return;

    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) {
      return;
    }

    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;

    await setEyesReaction(ctx, chatId, messageId);

    await processMediaInput(ctx, chatId, messageId, userId, {
      kind: "text",
      text,
    });
  });
}
