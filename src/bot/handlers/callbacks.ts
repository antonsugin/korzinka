import { type Bot, type Context, InlineKeyboard } from "grammy";
import { isValidDepartmentId } from "../../catalog.js";
import {
  applyCartMutations,
  cleanChecked,
  clearWithBackup,
  deletePicker,
  getActiveListMessageId,
  getFrequentItems,
  getPicker,
  getState,
  restoreBackup,
  savePicker,
  toggleItem,
} from "../../storage/cartRepo.js";
import type { PickerSession } from "../../storage/types.js";
import { isMessageNotModifiedError } from "../../utils/redact.js";
import {
  bumpListMessage,
  editActiveListMessage,
  type ListView,
} from "../ui/renderList.js";
import { renderPicker } from "../ui/renderPicker.js";

const STALE_LIST_TEXT = "⏳ Этот список устарел — актуальный ниже.";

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

async function markStaleListMessage(
  ctx: Context,
  chatId: number,
  messageId: number
): Promise<void> {
  try {
    await ctx.api.editMessageText(chatId, messageId, STALE_LIST_TEXT, {
      reply_markup: new InlineKeyboard(),
    });
  } catch {
    // Ignore edit errors on already-deleted or unmodified stale messages.
  }
}

function truncateEcho(text: string): string {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function registerCallbackHandlers(bot: Bot): void {
  bot.on("callback_query:data", async (ctx) => {
    let toast: string | undefined;

    try {
      const chatId = ctx.chat?.id;
      const userId = ctx.from?.id;
      if (chatId === undefined || userId === undefined) {
        return;
      }

      const data = ctx.callbackQuery.data;
      const clickedMsgId = ctx.callbackQuery.message?.message_id;

      // Picker callbacks (`p:*` and `pf:*`) are bound to their own picker session + messageId.
      if (data.startsWith("p:") || data.startsWith("pf:")) {
        const session = await getPicker(chatId, userId);
        if (
          !session ||
          (session.messageId !== undefined && clickedMsgId !== session.messageId)
        ) {
          toast = "Меню устарело или открыто другим участником";
          return;
        }

        if (data === "p:cancel") {
          await deletePicker(chatId, userId);
          await safeDeleteMessage(ctx);
          toast = "Отменено";
          return;
        }

        if (data === "p:apply") {
          const selected = session.options.filter((opt) => opt.selected);
          if (selected.length === 0) {
            toast = "Ничего не выбрано";
            return;
          }

          const mutation = await applyCartMutations(chatId, {
            add: selected.map((opt) => ({
              name: opt.name,
              department: opt.department,
              emoji: opt.emoji,
            })),
            lastEcho: ({ added, unchecked, skippedCap }) => {
              const names = [
                ...added.map((i) => i.name),
                ...unchecked.map((i) => i.name),
              ];
              if (names.length === 0) return undefined;
              const suffix =
                skippedCap.length > 0 ? " (лимит 80)" : "";
              return truncateEcho(`➕ ${names.join(", ")}${suffix}`);
            },
          });

          const changedCount =
            mutation.added.length + mutation.unchecked.length;

          await deletePicker(chatId, userId);
          await safeDeleteMessage(ctx);

          if (changedCount > 0) {
            await bumpListMessage(ctx.api, chatId, mutation.state);
            toast = `➕ Добавлено: ${changedCount}`;
          } else if (mutation.skippedCap.length > 0) {
            toast = "Список заполнен (максимум 80 товаров)";
          } else {
            toast = "Всё уже есть в списке";
          }
          return;
        }

        if (data === "pf:home") {
          session.activeDepartment = null;
          await savePicker(chatId, userId, session);
          const { text, reply_markup, parse_mode } = renderPicker(session);

          try {
            await ctx.editMessageText(text, { reply_markup, parse_mode });
          } catch (err) {
            if (!isMessageNotModifiedError(err)) {
              throw err;
            }
          }
          return;
        }

        if (data.startsWith("pf:d:")) {
          const deptId = data.slice(5);
          session.activeDepartment = isValidDepartmentId(deptId)
            ? deptId
            : null;
          await savePicker(chatId, userId, session);
          const { text, reply_markup, parse_mode } = renderPicker(session);

          try {
            await ctx.editMessageText(text, { reply_markup, parse_mode });
          } catch (err) {
            if (!isMessageNotModifiedError(err)) {
              throw err;
            }
          }
          return;
        }

        const idx = Number(data.slice(2));
        if (!Number.isInteger(idx) || idx < 0 || idx >= session.options.length) {
          return;
        }

        session.options[idx].selected = !session.options[idx].selected;
        await savePicker(chatId, userId, session);
        const { text, reply_markup, parse_mode } = renderPicker(session);

        try {
          await ctx.editMessageText(text, { reply_markup, parse_mode });
        } catch (err) {
          if (!isMessageNotModifiedError(err)) {
            throw err;
          }
        }
        return;
      }

      // All remaining callbacks belong to the active live list message.
      const activeListMsgId = await getActiveListMessageId(chatId);
      if (
        clickedMsgId === undefined ||
        activeListMsgId === null ||
        clickedMsgId !== activeListMsgId
      ) {
        if (clickedMsgId !== undefined) {
          await markStaleListMessage(ctx, chatId, clickedMsgId);
        }
        toast = "Список устарел";
        return;
      }

      if (data === "noop") {
        return;
      }

      if (data === "v:home") {
        const state = await getState(chatId);
        await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
          kind: "home",
        });
        return;
      }

      if (data === "v:done") {
        const state = await getState(chatId);
        await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
          kind: "done",
        });
        return;
      }

      if (data.startsWith("v:d:")) {
        const deptId = data.slice(4);
        const state = await getState(chatId);
        const view: ListView = isValidDepartmentId(deptId)
          ? { kind: "department", departmentId: deptId }
          : { kind: "home" };
        await editActiveListMessage(
          ctx.api,
          chatId,
          activeListMsgId,
          state,
          view
        );
        return;
      }

      if (data.startsWith("t:")) {
        const parts = data.split(":");
        const itemId = parts[1] ?? "";
        const scope = parts[2] ?? "";

        const { state, item } = await toggleItem(chatId, itemId);
        let nextView: ListView = { kind: "home" };
        if (scope === "done") {
          nextView = state.items.some((i) => i.checked)
            ? { kind: "done" }
            : { kind: "home" };
        } else if (isValidDepartmentId(scope)) {
          const hasDeptItems = state.items.some((i) => i.department === scope);
          nextView = hasDeptItems
            ? { kind: "department", departmentId: scope }
            : { kind: "home" };
        }

        await editActiveListMessage(
          ctx.api,
          chatId,
          activeListMsgId,
          state,
          nextView
        );

        if (!item) {
          toast = "Товар уже удалён";
        }
        return;
      }

      if (data === "a:freq") {
        const frequent = await getFrequentItems(chatId, 50);
        if (frequent.length === 0) {
          toast = "Пока нет частых покупок";
          return;
        }

        const session: PickerSession = {
          mode: "frequent",
          title: "БАЗА ЧАСТЫХ ПОКУПОК",
          activeDepartment: null,
          options: frequent.map((item) => ({
            name: item.name,
            department: item.department,
            emoji: item.emoji,
            selected: false,
          })),
        };

        const { text, reply_markup, parse_mode } = renderPicker(session);
        const sent = await ctx.reply(text, { reply_markup, parse_mode });
        await savePicker(chatId, userId, {
          ...session,
          messageId: sent.message_id,
        });
        return;
      }

      if (data === "a:clean") {
        const { state, removedCount } = await cleanChecked(chatId);
        if (removedCount === 0) {
          toast = "Нет купленных товаров";
          return;
        }
        await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
          kind: "home",
        });
        toast = `🧹 Убрано: ${removedCount}`;
        return;
      }

      if (data === "a:clear") {
        const { state, backedUpCount } = await clearWithBackup(chatId);
        if (backedUpCount === 0) {
          toast = "Список уже пуст";
          return;
        }
        await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
          kind: "home",
        });
        toast = "🗑 Список очищен";
        return;
      }

      if (data === "a:undo") {
        const { state, restored, reason } = await restoreBackup(chatId);
        if (!restored) {
          if (reason === "not_empty") {
            await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
              kind: "home",
            });
            toast = "Список уже не пуст";
          } else {
            toast = "Бэкап не найден или истёк";
          }
          return;
        }
        await editActiveListMessage(ctx.api, chatId, activeListMsgId, state, {
          kind: "home",
        });
        toast = "↩️ Список восстановлен";
        return;
      }
    } finally {
      await safeAnswerCallback(ctx, toast);
    }
  });
}
