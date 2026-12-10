import { InlineKeyboard } from "grammy";
import { DEPARTMENTS, getDepartment, isValidDepartmentId } from "../../catalog.js";
import type { PickerSession } from "../../storage/types.js";
import { truncateButtonLabel, type RenderedMessage } from "./renderList.js";

export interface RenderedPickerMessage extends RenderedMessage {
  parse_mode: "HTML";
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderFrequentPicker(session: PickerSession): RenderedPickerMessage {
  const selectedTotal = session.options.filter((opt) => opt.selected).length;
  const activeDeptId =
    session.activeDepartment && isValidDepartmentId(session.activeDepartment)
      ? session.activeDepartment
      : null;

  const kb = new InlineKeyboard();

  if (activeDeptId) {
    const dept = getDepartment(activeDeptId);
    const text =
      `<blockquote><b>📚 БАЗА ЧАСТЫХ · ${escapeHtml(dept.emoji)} ${escapeHtml(dept.name)}</b>\n` +
      `Выбрано всего: <b>${selectedTotal}</b></blockquote>`;

    session.options.forEach((opt, index) => {
      if (opt.department !== dept.id) return;
      const marker = opt.selected ? "🟢" : "➕";
      kb.text(
        truncateButtonLabel(`${marker} ${opt.emoji} ${opt.name}`),
        `p:${index}`
      ).row();
    });

    kb.text("⬅️ К отделам базы", "pf:home").row();
    kb.text(`🟢 Добавить в список (${selectedTotal})`, "p:apply").text(
      "❌ Закрыть базу",
      "p:cancel"
    );

    return { text, reply_markup: kb, parse_mode: "HTML" };
  }

  const text =
    `<blockquote><b>📚 БАЗА ЧАСТЫХ ПОКУПОК</b>\n` +
    `Выбери отделы и отметь нужное (выбрано: <b>${selectedTotal}</b>)</blockquote>`;

  const counts = new Map<string, { total: number; selected: number }>();
  for (const opt of session.options) {
    const prev = counts.get(opt.department) ?? { total: 0, selected: 0 };
    prev.total += 1;
    if (opt.selected) prev.selected += 1;
    counts.set(opt.department, prev);
  }

  for (const dept of DEPARTMENTS) {
    const stat = counts.get(dept.id);
    if (!stat || stat.total === 0) continue;

    const label =
      stat.selected > 0
        ? `🔷 ${dept.emoji} ${dept.name} (${stat.total} • 🟢${stat.selected})`
        : `🔷 ${dept.emoji} ${dept.name} (${stat.total})`;

    kb.text(truncateButtonLabel(label), `pf:d:${dept.id}`).row();
  }

  kb.text(`🟢 Добавить в список (${selectedTotal})`, "p:apply").text(
    "❌ Закрыть базу",
    "p:cancel"
  );

  return { text, reply_markup: kb, parse_mode: "HTML" };
}

function renderRecipePicker(session: PickerSession): RenderedPickerMessage {
  const selectedCount = session.options.filter((opt) => opt.selected).length;
  const cleanDishName = session.title.replace(/^🍳\s*/, "").trim() || session.title;
  const text =
    `<blockquote><b>🍳 РЕЦЕПТ: ${escapeHtml(cleanDishName)}</b>\n` +
    `Сними галочки с того, что уже есть дома (выбрано: <b>${selectedCount}</b>)</blockquote>`;

  const kb = new InlineKeyboard();
  session.options.forEach((opt, index) => {
    const marker = opt.selected ? "☑️" : "⬜";
    kb.text(
      truncateButtonLabel(`${marker} ${opt.emoji} ${opt.name}`),
      `p:${index}`
    ).row();
  });

  kb.text("➕ Добавить выбранное", "p:apply").text("❌ Отмена", "p:cancel");

  return { text, reply_markup: kb, parse_mode: "HTML" };
}

export function renderPicker(session: PickerSession): RenderedPickerMessage {
  if (session.mode === "frequent") {
    return renderFrequentPicker(session);
  }
  return renderRecipePicker(session);
}
