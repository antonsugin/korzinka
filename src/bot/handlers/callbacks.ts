import type { Bot, Context } from "grammy";
import {
  addItems,
  cleanChecked,
  clearWithBackup,
  deletePicker,
  getFrequentItems,
  getPicker,
  restoreBackup,
  savePicker,
  saveState,
  toggleItem,
} from "../../storage/cartRepo.js";
import type { PickerSession } from "../../storage/types.js";
import { syncPinnedList } from "../ui/renderList.js";
import { renderPicker } from "../ui/renderPicker.js";

async function safeAnswerCallback(
  ctx: Context,
  text?: string
): Promise<void> {
  try {
    await ctx.answerCallbackQuery(text ? { text } : undefined);
  } catch {
    // Ignore expired or already-answered callback queries.
  }
}

async function safeDeleteMessage(ctx: Context): Promise<void> {
  try {
    await ctx.deleteMessage();
  } catch {
    // Ignore if message was already deleted or lacks permission.
  }
}

function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes("message is not modified");
}

function formatEcho(prefix: string, names: string[]): string {
  const joined = `${prefix} ${names.join(", ")}`;
  return joined.length > 120 ? `${joined.slice(0, 117)}...` : joined;
}

export function registerCallbackHandlers(bot: Bot): void {
  bot.on("callback_query:data", async (ctx) => {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (chatId === undefined || userId === undefined) {
      await safeAnswerCallback(ctx);
      return;
    }

    const data = ctx.callbackQuery.data;

    if (data === "noop") {
      await safeAnswerCallback(ctx);
      return;
    }

    if (data.startsWith("t:")) {
      const itemId = data.slice(2);
      const { state, item } = await toggleItem(chatId, itemId);
      await syncPinnedList(ctx.api, chatId, state);
      if (!item) {
        await safeAnswerCallback(ctx, "Товар уже удалён");
      } else {
        await safeAnswerCallback(ctx);
      }
      return;
    }

    if (data === "a:freq") {
      const frequent = await getFrequentItems(chatId, 15);
      if (frequent.length === 0) {
        await safeAnswerCallback(ctx, "Пока нет частых покупок");
        return;
      }

      const session: PickerSession = {
        mode: "frequent",
        title: "📋 Частые покупки",
        options: frequent.map((item) => ({
          name: item.name,
          category: item.category,
          selected: false,
        })),
      };

      await savePicker(chatId, userId, session);
      const { text, reply_markup } = renderPicker(session);
      await ctx.reply(text, { reply_markup });
      await safeAnswerCallback(ctx);
      return;
    }

    if (data === "a:clean") {
      const { state, removedCount } = await cleanChecked(chatId);
      if (removedCount === 0) {
        await safeAnswerCallback(ctx, "Нет купленных товаров");
        return;
      }
      await syncPinnedList(ctx.api, chatId, state);
      await safeAnswerCallback(ctx, `🧹 Убрано: ${removedCount}`);
      return;
    }

    if (data === "a:clear") {
      const { state, backedUpCount } = await clearWithBackup(chatId);
      if (backedUpCount === 0) {
        await safeAnswerCallback(ctx, "Список уже пуст");
        return;
      }
      await syncPinnedList(ctx.api, chatId, state);
      await safeAnswerCallback(ctx, "🗑 Список очищен");
      return;
    }

    if (data === "a:undo") {
      const { state, restored } = await restoreBackup(chatId);
      if (!restored) {
        await safeAnswerCallback(ctx, "Бэкап не найден или истёк");
        return;
      }
      await syncPinnedList(ctx.api, chatId, state);
      await safeAnswerCallback(ctx, "↩️ Список восстановлен");
      return;
    }

    if (data === "p:cancel") {
      await deletePicker(chatId, userId);
      await safeDeleteMessage(ctx);
      await safeAnswerCallback(ctx, "Отменено");
      return;
    }

    if (data === "p:apply") {
      const session = await getPicker(chatId, userId);
      if (!session) {
        await safeAnswerCallback(ctx, "Меню устарело или открыто другим участником");
        return;
      }

      const selected = session.options.filter((opt) => opt.selected);
      if (selected.length === 0) {
        await safeAnswerCallback(ctx, "Ничего не выбрано");
        return;
      }

      const addRes = await addItems(
        chatId,
        selected.map((opt) => ({ name: opt.name, category: opt.category }))
      );

      const changedNames = [
        ...addRes.added.map((i) => i.name),
        ...addRes.unchecked.map((i) => i.name),
      ];
      let nextState = addRes.state;
      if (changedNames.length > 0) {
        nextState = await saveState(chatId, {
          ...nextState,
          lastEcho: formatEcho("➕", changedNames),
        });
      }

      await deletePicker(chatId, userId);
      await syncPinnedList(ctx.api, chatId, nextState);
      await safeDeleteMessage(ctx);
      await safeAnswerCallback(
        ctx,
        changedNames.length > 0
          ? `➕ Добавлено: ${changedNames.length}`
          : "Всё уже есть в списке"
      );
      return;
    }

    if (data.startsWith("p:")) {
      const idx = Number(data.slice(2));
      const session = await getPicker(chatId, userId);
      if (!session) {
        await safeAnswerCallback(ctx, "Меню устарело или открыто другим участником");
        return;
      }

      if (!Number.isInteger(idx) || idx < 0 || idx >= session.options.length) {
        await safeAnswerCallback(ctx);
        return;
      }

      session.options[idx].selected = !session.options[idx].selected;
      await savePicker(chatId, userId, session);
      const { text, reply_markup } = renderPicker(session);

      try {
        await ctx.editMessageText(text, { reply_markup });
      } catch (err) {
        if (!isMessageNotModifiedError(err)) {
          throw err;
        }
      }
      await safeAnswerCallback(ctx);
      return;
    }

    await safeAnswerCallback(ctx);
  });
}
