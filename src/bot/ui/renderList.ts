import { type Api, InlineKeyboard } from "grammy";
import { DEPARTMENTS, getDepartment } from "../../catalog.js";
import {
  getActiveListMessageId,
  hasBackup,
  setActiveListMessageId,
} from "../../storage/cartRepo.js";
import type { CartItem, CartState } from "../../storage/types.js";
import { isMessageNotModifiedError } from "../../utils/redact.js";

export const MAX_BUTTON_LABEL_LENGTH = 40;
const MAX_DONE_BUTTONS = 50;

export type ListView =
  | { kind: "home" }
  | { kind: "department"; departmentId: string }
  | { kind: "done" };

export interface RenderedMessage {
  text: string;
  reply_markup: InlineKeyboard;
}

export function truncateButtonLabel(
  label: string,
  maxLength = MAX_BUTTON_LABEL_LENGTH
): string {
  const chars = Array.from(label);
  if (chars.length <= maxLength) {
    return label;
  }
  return `${chars.slice(0, maxLength - 1).join("")}…`;
}

function sortByAddedAt(items: CartItem[]): CartItem[] {
  return [...items].sort((a, b) => a.addedAt - b.addedAt);
}

function renderHomeView(
  state: CartState,
  backupExists: boolean
): RenderedMessage {
  const unchecked = state.items.filter((item) => !item.checked);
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

  const countsByDept = new Map<string, number>();
  for (const item of unchecked) {
    countsByDept.set(item.department, (countsByDept.get(item.department) ?? 0) + 1);
  }

  for (const dept of DEPARTMENTS) {
    const count = countsByDept.get(dept.id) ?? 0;
    if (count > 0) {
      kb.text(
        truncateButtonLabel(`${dept.emoji} ${dept.name} (${count})`),
        `v:d:${dept.id}`
      ).row();
    }
  }

  if (checked.length > 0) {
    kb.text(`✅ Куплено (${checked.length})`, "v:done").row();
  }

  kb.text("📋 Частые", "a:freq")
    .text("🧹 Убрать ✅", "a:clean")
    .text("🗑 Новый", "a:clear");

  if (total === 0 && backupExists) {
    kb.row().text("↩️ Вернуть прошлый", "a:undo");
  }

  return { text, reply_markup: kb };
}

function renderDepartmentView(
  state: CartState,
  departmentId: string
): RenderedMessage {
  const dept = getDepartment(departmentId);
  const deptItems = state.items.filter((item) => item.department === dept.id);
  const unchecked = sortByAddedAt(deptItems.filter((item) => !item.checked));
  const checked = sortByAddedAt(deptItems.filter((item) => item.checked));
  const total = deptItems.length;

  let text: string;
  if (total === 0) {
    text = `${dept.emoji} ${dept.name} — пусто`;
  } else if (unchecked.length === 0) {
    text = `✅ ${dept.emoji} ${dept.name} — всё куплено! (${total} из ${total})`;
  } else {
    text = `${dept.emoji} ${dept.name} — осталось ${unchecked.length} из ${total}`;
  }

  const kb = new InlineKeyboard();

  for (const item of unchecked) {
    kb.text(
      truncateButtonLabel(`⬜ ${item.emoji} ${item.name}`),
      `t:${item.id}:${dept.id}`
    ).row();
  }

  if (checked.length > 0) {
    kb.text(`─── Куплено здесь (${checked.length}) ───`, "noop").row();
    for (const item of checked) {
      kb.text(
        truncateButtonLabel(`✅ ${item.emoji} ${item.name}`),
        `t:${item.id}:${dept.id}`
      ).row();
    }
  }

  kb.text("⬅️ Все отделы", "v:home");

  return { text, reply_markup: kb };
}

function renderDoneView(state: CartState): RenderedMessage {
  const checked = sortByAddedAt(state.items.filter((item) => item.checked));
  const shown = checked.slice(0, MAX_DONE_BUTTONS);

  let text: string;
  if (checked.length === 0) {
    text = "✅ Купленных товаров пока нет.";
  } else if (checked.length > MAX_DONE_BUTTONS) {
    text = `✅ Куплено (${checked.length}, показаны первые ${MAX_DONE_BUTTONS})`;
  } else {
    text = `✅ Куплено (${checked.length})`;
  }

  const kb = new InlineKeyboard();

  for (const item of shown) {
    kb.text(
      truncateButtonLabel(`✅ ${item.emoji} ${item.name}`),
      `t:${item.id}:done`
    ).row();
  }

  kb.text("🧹 Убрать ✅", "a:clean").text("⬅️ Все отделы", "v:home");

  return { text, reply_markup: kb };
}

export function renderList(
  state: CartState,
  view: ListView,
  backupExists: boolean
): RenderedMessage {
  if (view.kind === "department") {
    return renderDepartmentView(state, view.departmentId);
  }
  if (view.kind === "done") {
    return renderDoneView(state);
  }
  return renderHomeView(state, backupExists);
}

export async function bumpListMessage(
  api: Api,
  chatId: number,
  state: CartState
): Promise<number> {
  const previousMsgId = await getActiveListMessageId(chatId);
  const backupExists = state.items.length === 0 ? await hasBackup(chatId) : false;
  const { text, reply_markup } = renderList(state, { kind: "home" }, backupExists);

  // Send and persist the new list message first to minimize Telegram scroll-jump.
  const sent = await api.sendMessage(chatId, text, { reply_markup });
  await setActiveListMessageId(chatId, sent.message_id);

  if (previousMsgId !== null && previousMsgId !== sent.message_id) {
    try {
      await api.deleteMessage(chatId, previousMsgId);
    } catch {
      // Ignore if previous list message was already deleted or is too old.
    }
  }

  return sent.message_id;
}

export async function editActiveListMessage(
  api: Api,
  chatId: number,
  messageId: number,
  state: CartState,
  view: ListView
): Promise<void> {
  const backupExists =
    view.kind === "home" && state.items.length === 0
      ? await hasBackup(chatId)
      : false;
  const { text, reply_markup } = renderList(state, view, backupExists);

  try {
    await api.editMessageText(chatId, messageId, text, { reply_markup });
  } catch (err) {
    if (!isMessageNotModifiedError(err)) {
      throw err;
    }
  }
}
