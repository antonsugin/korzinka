import { type Api, InlineKeyboard } from "grammy";
import { hasBackup, saveState } from "../../storage/cartRepo.js";
import type { CartItem, CartState, Category } from "../../storage/types.js";

export const CATEGORY_EMOJI: Record<Category, string> = {
  1: "🥬",
  2: "🍞",
  3: "🥛",
  4: "🥫",
  5: "❄️",
  6: "🧴",
};

export interface RenderedMessage {
  text: string;
  reply_markup: InlineKeyboard;
}

function sortUncheckedItems(items: CartItem[]): CartItem[] {
  return [...items].sort((a, b) => {
    if (a.category !== b.category) {
      return a.category - b.category;
    }
    return a.addedAt - b.addedAt;
  });
}

function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes("message is not modified");
}

export function renderList(
  state: CartState,
  backupExists: boolean
): RenderedMessage {
  const unchecked = sortUncheckedItems(
    state.items.filter((item) => !item.checked)
  );
  const checked = state.items.filter((item) => item.checked);
  const total = state.items.length;
  const remaining = unchecked.length;

  let header: string;
  if (total === 0) {
    header = "🛒 Список покупок пуст — отправь голосовое, текст или фото.";
  } else if (remaining === 0) {
    header = `🎉 Всё куплено! (${total} из ${total})`;
  } else {
    header = `🛒 Список покупок — осталось ${remaining} из ${total}`;
  }

  const text = state.lastEcho ? `${header}\n💬 ${state.lastEcho}` : header;

  const kb = new InlineKeyboard();

  for (const item of unchecked) {
    const emoji = CATEGORY_EMOJI[item.category] ?? "❄️";
    kb.text(`⬜ ${emoji} ${item.name}`, `t:${item.id}`).row();
  }

  if (checked.length > 0) {
    kb.text(`─── Куплено (${checked.length}) ───`, "noop").row();
    for (const item of checked) {
      kb.text(`✅ ${item.name}`, `t:${item.id}`).row();
    }
  }

  kb.text("📋 Частые", "a:freq")
    .text("🧹 Убрать ✅", "a:clean")
    .text("🗑 Новый", "a:clear");

  if (total === 0 && backupExists) {
    kb.row().text("↩️ Вернуть прошлый", "a:undo");
  }

  return { text, reply_markup: kb };
}

export async function syncPinnedList(
  api: Api,
  chatId: number,
  state: CartState
): Promise<CartState> {
  const backupExists = state.items.length === 0 ? await hasBackup(chatId) : false;
  const { text, reply_markup } = renderList(state, backupExists);

  if (state.pinnedMessageId !== null) {
    try {
      await api.editMessageText(chatId, state.pinnedMessageId, text, {
        reply_markup,
      });
      return state;
    } catch (err) {
      if (isMessageNotModifiedError(err)) {
        return state;
      }
      // Fall through to send a fresh pinned list message if edit failed (e.g. deleted).
    }
  }

  const sent = await api.sendMessage(chatId, text, { reply_markup });
  const updatedState = await saveState(chatId, {
    ...state,
    pinnedMessageId: sent.message_id,
  });

  try {
    await api.pinChatMessage(chatId, sent.message_id, {
      disable_notification: true,
    });
  } catch {
    // Ignore pin failures (e.g. bot lacks pin permission in the group).
  }

  return updatedState;
}

export async function resendPinnedList(
  api: Api,
  chatId: number,
  state: CartState
): Promise<CartState> {
  const previousPinnedId = state.pinnedMessageId;
  const backupExists = state.items.length === 0 ? await hasBackup(chatId) : false;
  const { text, reply_markup } = renderList(state, backupExists);

  const sent = await api.sendMessage(chatId, text, { reply_markup });
  const updatedState = await saveState(chatId, {
    ...state,
    pinnedMessageId: sent.message_id,
  });

  try {
    await api.pinChatMessage(chatId, sent.message_id, {
      disable_notification: true,
    });
  } catch {
    // Ignore pin failures.
  }

  if (previousPinnedId !== null && previousPinnedId !== sent.message_id) {
    try {
      await api.deleteMessage(chatId, previousPinnedId);
    } catch {
      // Ignore delete failures (e.g. already deleted or too old).
    }
  }

  return updatedState;
}
