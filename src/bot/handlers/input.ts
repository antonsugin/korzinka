import type { Bot, Context } from "grammy";
import {
  UnsupportedMediaError,
  voiceParser,
  type ParseMedia,
} from "../../ai/index.js";
import { config } from "../../config.js";
import {
  applyCartMutations,
  getState,
  MAX_CART_ITEMS,
  savePicker,
} from "../../storage/cartRepo.js";
import type { PickerSession } from "../../storage/types.js";
import { formatSafeError } from "../../utils/redact.js";
import { bumpListMessage } from "../ui/renderList.js";
import { renderPicker } from "../ui/renderPicker.js";

const FILE_DOWNLOAD_TIMEOUT_MS = 10_000;
const MAX_VOICE_DURATION_SECONDS = 60;
const MAX_PHOTO_DIMENSION_PX = 1280;

type ReactionEmoji = "👀" | "👍" | "🤷";

async function setReaction(
  ctx: Context,
  chatId: number,
  messageId: number,
  emoji: ReactionEmoji
): Promise<void> {
  try {
    await ctx.api.setMessageReaction(chatId, messageId, [
      { type: "emoji", emoji },
    ]);
  } catch {
    // Ignore reaction errors (unsupported chat or missing permissions).
  }
}

async function sendTyping(ctx: Context, chatId: number): Promise<void> {
  try {
    await ctx.api.sendChatAction(chatId, "typing");
  } catch {
    // Ignore chat action errors.
  }
}

async function downloadFileById(ctx: Context, fileId: string): Promise<Buffer> {
  const file = await ctx.api.getFile(fileId);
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

function selectPhotoFileId(
  photos: Array<{ file_id: string; width: number; height: number }>
): string {
  // Telegram sorts PhotoSize smallest -> largest. Prefer the largest photo <= 1280px.
  const withinCap = photos.filter(
    (p) => Math.max(p.width, p.height) <= MAX_PHOTO_DIMENSION_PX
  );
  if (withinCap.length > 0) {
    return withinCap[withinCap.length - 1].file_id;
  }
  if (photos.length >= 2) {
    return photos[photos.length - 2].file_id;
  }
  return photos[photos.length - 1].file_id;
}

async function replySafe(
  ctx: Context,
  messageId: number,
  text: string
): Promise<void> {
  await ctx.reply(text, {
    reply_parameters: {
      message_id: messageId,
      allow_sending_without_reply: true,
    },
  });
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
        title: result.recipe.dishName,
        options: result.recipe.ingredients.map((ing) => ({
          name: ing.name,
          department: ing.department,
          emoji: ing.emoji,
          selected: true,
        })),
      };

      const { text, reply_markup, parse_mode } = renderPicker(session);
      const sent = await ctx.reply(text, {
        reply_markup,
        parse_mode,
        reply_parameters: {
          message_id: messageId,
          allow_sending_without_reply: true,
        },
      });
      await savePicker(chatId, userId, {
        ...session,
        messageId: sent.message_id,
      });
      await setReaction(ctx, chatId, messageId, "👍");
      return;
    }

    const mutation = await applyCartMutations(chatId, {
      add: result.add,
      removeIds: result.removeIds,
      editItems: result.editItems,
      lastEcho: ({ added, unchecked, removed, edited, skippedCap }) => {
        const parts: string[] = [];
        const addedNames = [
          ...added.map((i) => i.name),
          ...unchecked.map((i) => i.name),
        ];
        if (addedNames.length > 0) {
          parts.push(`➕ ${addedNames.join(", ")}`);
        }
        if (removed.length > 0) {
          parts.push(`🗑 Убрано: ${removed.map((i) => i.name).join(", ")}`);
        }
        if (edited.length > 0) {
          parts.push(
            `✏️ ${edited.map((e) => `${e.oldName} → ${e.newName}`).join(", ")}`
          );
        }
        if (parts.length === 0) return undefined;
        const suffix =
          skippedCap.length > 0 ? ` (лимит ${MAX_CART_ITEMS})` : "";
        return truncateEcho(`${parts.join(" • ")}${suffix}`);
      },
    });

    const totalChanged =
      mutation.added.length +
      mutation.unchecked.length +
      mutation.removed.length +
      mutation.edited.length;

    if (totalChanged === 0) {
      if (mutation.skippedCap.length > 0) {
        await setReaction(ctx, chatId, messageId, "🤷");
        await replySafe(
          ctx,
          messageId,
          `⚠️ В списке максимум ${MAX_CART_ITEMS} товаров. Сначала убери купленные или очисти список.`
        );
      } else if (mutation.skippedDuplicates.length > 0) {
        await setReaction(ctx, chatId, messageId, "👍");
      } else if (media.kind === "text") {
        // Casual chat text with no grocery items: quiet shrug reaction, no noisy reply.
        await setReaction(ctx, chatId, messageId, "🤷");
      } else {
        await setReaction(ctx, chatId, messageId, "🤷");
        await replySafe(ctx, messageId, "🤷 Не удалось распознать товары.");
      }
      return;
    }

    await setReaction(ctx, chatId, messageId, "👍");
    await bumpListMessage(ctx.api, chatId, mutation.state);
  } catch (err) {
    if (err instanceof UnsupportedMediaError) {
      await setReaction(ctx, chatId, messageId, "🤷");
      await replySafe(ctx, messageId, err.userMessage);
      return;
    }

    console.error(
      `[input] Failed to process ${media.kind}: ${formatSafeError(err)}`
    );
    await setReaction(ctx, chatId, messageId, "🤷");
    await replySafe(
      ctx,
      messageId,
      "⚠️ Не удалось обработать сообщение, попробуй ещё раз."
    );
  }
}

export function registerInputHandlers(bot: Bot): void {
  bot.on("message:voice", async (ctx) => {
    if (ctx.from?.is_bot) return;

    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;

    if (ctx.message.voice.duration > MAX_VOICE_DURATION_SECONDS) {
      await replySafe(
        ctx,
        messageId,
        `⏱ Голосовое слишком длинное (максимум ${MAX_VOICE_DURATION_SECONDS} сек). Пожалуйста, запиши покороче.`
      );
      return;
    }

    await Promise.all([
      setReaction(ctx, chatId, messageId, "👀"),
      sendTyping(ctx, chatId),
    ]);

    let audioBuffer: Buffer;
    try {
      audioBuffer = await downloadFileById(ctx, ctx.message.voice.file_id);
    } catch (err) {
      console.error(
        `[input] Failed to download voice message: ${formatSafeError(err)}`
      );
      await setReaction(ctx, chatId, messageId, "🤷");
      await replySafe(
        ctx,
        messageId,
        "⚠️ Не удалось скачать голосовое сообщение, попробуй ещё раз."
      );
      return;
    }

    const mimeType = ctx.message.voice.mime_type ?? "audio/ogg";
    await processMediaInput(ctx, chatId, messageId, userId, {
      kind: "audio",
      buffer: audioBuffer,
      mimeType,
    });
  });

  bot.on("message:photo", async (ctx) => {
    if (ctx.from?.is_bot) return;

    const photos = ctx.message.photo;
    if (photos.length === 0) return;

    const chatId = ctx.chat.id;
    const messageId = ctx.message.message_id;
    const userId = ctx.from?.id ?? 0;

    await Promise.all([
      setReaction(ctx, chatId, messageId, "👀"),
      sendTyping(ctx, chatId),
    ]);

    let imageBuffer: Buffer;
    try {
      const fileId = selectPhotoFileId(photos);
      imageBuffer = await downloadFileById(ctx, fileId);
    } catch (err) {
      console.error(
        `[input] Failed to download photo: ${formatSafeError(err)}`
      );
      await setReaction(ctx, chatId, messageId, "🤷");
      await replySafe(
        ctx,
        messageId,
        "⚠️ Не удалось скачать фото, попробуй ещё раз."
      );
      return;
    }

    await processMediaInput(ctx, chatId, messageId, userId, {
      kind: "image",
      buffer: imageBuffer,
      mimeType: "image/jpeg",
      caption: ctx.message.caption,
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

    await Promise.all([
      setReaction(ctx, chatId, messageId, "👀"),
      sendTyping(ctx, chatId),
    ]);

    await processMediaInput(ctx, chatId, messageId, userId, {
      kind: "text",
      text,
    });
  });
}
