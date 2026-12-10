import type { Bot } from "grammy";
import { getState } from "../../storage/cartRepo.js";
import { resendPinnedList, syncPinnedList } from "../ui/renderList.js";

const WELCOME_TEXT =
  "👋 Привет! Я Корзинка — общий список покупок.\nОтправляй голосовое, текст или фото, чтобы добавить товары, убрать лишнее или подобрать ингредиенты для блюда.";

export function registerCommandHandlers(bot: Bot): void {
  bot.command("start", async (ctx) => {
    const chatId = ctx.chat.id;
    await ctx.reply(WELCOME_TEXT);
    const state = await getState(chatId);
    await syncPinnedList(ctx.api, chatId, state);
  });

  bot.command("list", async (ctx) => {
    const chatId = ctx.chat.id;
    const state = await getState(chatId);
    await resendPinnedList(ctx.api, chatId, state);
  });
}
