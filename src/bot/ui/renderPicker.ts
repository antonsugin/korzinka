import { InlineKeyboard } from "grammy";
import type { PickerSession } from "../../storage/types.js";
import { CATEGORY_EMOJI, type RenderedMessage } from "./renderList.js";

export function renderPicker(session: PickerSession): RenderedMessage {
  const selectedCount = session.options.filter((opt) => opt.selected).length;
  const subtitle =
    session.mode === "recipe"
      ? `Сними галочки с того, что уже есть дома (${selectedCount} из ${session.options.length}):`
      : `Отметь нужные товары (${selectedCount} из ${session.options.length}):`;

  const text = `${session.title}\n${subtitle}`;
  const kb = new InlineKeyboard();

  session.options.forEach((opt, index) => {
    const marker = opt.selected ? "☑️" : "⬜";
    const emoji = CATEGORY_EMOJI[opt.category] ?? "❄️";
    kb.text(`${marker} ${emoji} ${opt.name}`, `p:${index}`).row();
  });

  kb.text("➕ Добавить выбранное", "p:apply").text("❌ Отмена", "p:cancel");

  return { text, reply_markup: kb };
}
