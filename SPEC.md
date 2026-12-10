# SPEC.md — Technical Specification for `korzinka` Telegram Bot

## 1. Purpose
A family Telegram bot for managing a shared grocery list inside a group chat.
Core user flows:
- Add items via voice (mixed Russian + English code-switching in a single utterance), text, or photo.
- Interactive checkboxes inside a single pinned message: checked items switch to `✅` and move to the bottom under a divider.
- Silent sorting of unchecked items by supermarket department (emoji + aisle order).
- Quick item selection from frequent purchases and dish-to-ingredients lookup via one shared checkbox picker UI.
- 100% free serverless stack ($0 forever, no credit card required).

## 2. Architecture & Tech Stack
- **Bot Engine:** TypeScript + `grammy`.
  - Local development: long polling (`src/dev.ts`).
  - Production: Vercel Serverless Function (`api/webhook.ts`) via Telegram Webhook.
- **Database:** `@upstash/redis` (HTTP REST API; no SQL migrations or connection pools).
- **AI Layer:** unified `VoiceParser` interface with two providers:
  - `GeminiProvider` (default, `@google/genai`) — direct multimodal parsing of audio (`.ogg`), images, and text returning strict JSON.
  - `GroqProvider` (fallback) — `whisper-large-v3-turbo` for audio transcription + `llama-3.3-70b-versatile` for text-to-JSON parsing (for photos, return a clean message advising Gemini or use an available vision model).
  - Switchable via `AI_PROVIDER=gemini|groq` in `.env`.

## 3. Repository Structure
    korzinka/
    ├── AGENTS.md
    ├── SPEC.md
    ├── TASKS.md
    ├── REPORT.md
    ├── .env.example
    ├── .gitignore
    ├── package.json
    ├── tsconfig.json
    ├── vercel.json
    ├── api/
    │   └── webhook.ts
    ├── scripts/
    │   ├── verify-stage0.ts
    │   ├── test-ai-text.ts
    │   └── set-webhook.ts
    └── src/
        ├── config.ts
        ├── dev.ts
        ├── ai/
        │   ├── types.ts
        │   ├── prompt.ts
        │   ├── gemini.ts
        │   ├── groq.ts
        │   └── index.ts
        ├── storage/
        │   ├── redis.ts
        │   ├── types.ts
        │   └── cartRepo.ts
        └── bot/
            ├── createBot.ts
            ├── ui/
            │   ├── renderList.ts
            │   └── renderPicker.ts
            └── handlers/
                ├── commands.ts
                ├── input.ts
                └── callbacks.ts

## 4. Security & Idempotency
1. **Webhook Secret:** `api/webhook.ts` MUST verify that the `x-telegram-bot-api-secret-token` header exactly matches `WEBHOOK_SECRET_TOKEN`. Return `401 Unauthorized` immediately on mismatch.
2. **Chat Allowlist:** middleware in `createBot.ts` checks `ctx.chat?.id` against `ALLOWED_CHAT_IDS` (parsed number array from `.env`). Silently ignore updates from any unlisted chat.
3. **Update Deduplication (`update_id`):** before processing an update, perform an atomic Redis write:
   `SET dedup:update:{updateId} "1" NX EX 300`.
   If the key already exists, drop the update immediately (prevents duplicate items on Telegram webhook retries).
4. **Vercel `waitUntil`:** in `api/webhook.ts`, after validating the secret token and parsing JSON, wrap `bot.handleUpdate(update)` inside `waitUntil(...)` from `@vercel/functions` and return HTTP `200 OK` immediately. This avoids Telegram webhook timeouts during 2–4s AI calls without Vercel freezing execution mid-flight.

## 5. Upstash Redis Key Schema
- `dedup:update:{updateId}` — string `"1"`, TTL 300s.
- `cart:{chatId}:state` — JSON `CartState`:
  - `pinnedMessageId: number | null`
  - `items: CartItem[]`
  - `lastEcho: string | null`
  - `updatedAt: number`
  Where `CartItem`:
  - `id: string` (random 6-char `[a-z0-9]` ID for compact `callback_data`)
  - `name: string` (display name)
  - `category: 1 | 2 | 3 | 4 | 5 | 6`
  - `checked: boolean`
  - `addedAt: number` (Unix timestamp in ms)
- `cart:{chatId}:backup` — JSON `CartItem[]`, TTL 86400s (24 hours). Saved prior to full list clear for `Undo`.
- `cart:{chatId}:freq` — Redis Sorted Set (`ZINCRBY` by +1 per item `name` each time it is added).
- `cart:{chatId}:meta` — Redis Hash (`HSET`, field = `name`, value = `category` as `"1"`..`"6"`), enabling the frequent-items picker to show emojis and departments without calling AI.
- `cart:{chatId}:picker:{userId}` — JSON `PickerSession`, TTL 900s (15 minutes):
  - `mode: "frequent" | "recipe"`
  - `title: string`
  - `options: Array<{ name: string, category: 1|2|3|4|5|6, selected: boolean }>`

## 6. Store Departments & Sorting
Unchecked items (`checked: false`) are always sorted by `category` ascending (1 → 6), and within the same department by `addedAt` ascending. Do NOT insert separate department header buttons (keeps the list compact on mobile).
1. `🥬` — Produce (vegetables, fruits, herbs, berries, mushrooms)
2. `🍞` — Bakery (bread, pastries, pita, buns)
3. `🥛` — Dairy, cheese, butter, eggs
4. `🥫` — Pantry & dry goods (grains, pasta, canned goods, spices, sauces, tea, coffee, drinks, snacks)
5. `❄️` — Frozen, tofu, prepared foods, and other edibles
6. `🧴` — Household supplies, paper goods, bags, personal care

## 7. AI Contract (`VoiceParser`) & Language Rules
### Input: `ParseInput`
- `media`: `{ kind: "audio", buffer: Buffer, mimeType: string }` | `{ kind: "image", buffer: Buffer, mimeType: string }` | `{ kind: "text", text: string }`
- `currentItems`: `Array<{ id: string, name: string, checked: boolean }>`

### Output: `ParseResult` (strictly validated with Zod)
- `intent`: `"update_cart" | "recipe"`
- `add`: `Array<{ name: string, category: 1|2|3|4|5|6 }>` (for `update_cart`)
- `removeIds`: `string[]` (IDs from `currentItems` when the user asks to remove/delete items)
- `editItems`: `Array<{ id: string, newName: string }>` (when the user asks to rename/update an existing item)
- `recipe`: `{ dishName: string, ingredients: Array<{ name: string, category: 1|2|3|4|5|6 }> } | null` (only when `intent === "recipe"`)

### Mandatory System Prompt Rules
1. **Language Preservation (Code-Switching):**
   - Words spoken in English stay in English, capitalized (`Potatoes`, `Bananas`, `Oat milk`). Do NOT translate standalone English items into Russian.
   - Words spoken in Russian stay in Russian, capitalized (`Яблоки`, `Молоко`, `Сыр`).
   - Strip filler words ("купить", "надо бы", "там", "ещё", "и всё такое", "buy", "some", "please").
2. **Duplicate Merging (Russian Priority on Conflict):**
   - If synonyms or a Russian–English pair for the same product appear in one utterance (e.g., `"помидоры"`, `"томаты"`, `"tomatoes"`), merge them into ONE item in **Russian** (`Помидоры`).
   - If an item already exists in `currentItems` (in either language, e.g., `Помидоры` or `Tomatoes`) and the user mentions it again:
     - If it is currently unchecked (`checked: false`) — do not create a duplicate. If the existing item is in English (`Tomatoes`) and the user said Russian (`помидоры`), emit an entry in `editItems` to switch it to Russian (`Помидоры`).
     - If it is currently checked (`checked: true`) — include it in `add` using the canonical name (Russian on conflict); the repository will uncheck it and move it back to the top.
3. **Quantities:** no dedicated weight/unit logic. If the user explicitly says a quantity (e.g., `"2 пачки творога"`), keep it as part of `name`; never invent quantities on your own.
4. **Recipes:** set `intent: "recipe"` ONLY when the user clearly wants to cook a dish or asks for ingredients (e.g., `"хочу салат оливье"`, `"что нужно на борщ"`, `"ingredients for guacamole"`). Buying a single ready-made item (`"купи салат"`, `"buy soup"`) is `update_cart`. Return recipe ingredients in the language of the request (Russian for Russian requests).

## 8. Telegram UI & `callback_data`
NOTE: Telegram enforces a hard 64-byte limit on `callback_data`. NEVER put item names inside `callback_data`; use only short codes and item IDs.
User-facing Telegram UI labels below are intentionally in Russian for the family group chat.

### Screen 1: Live Grocery List (`renderList.ts`)
- **Message Text:**
  - With items: `🛒 Список покупок — осталось X из Y` (when `X === 0`: `🎉 Всё куплено! (Y из Y)`).
  - When empty: `🛒 Список покупок пуст — отправь голосовое, текст или фото.`
  - Second line (when `lastEcho` is present): `💬 <lastEcho>`
- **Inline Keyboard (1 item per row):**
  - Unchecked items (sorted by `category` 1..6, then `addedAt`): `⬜ <emoji> <name>` → `t:<id>`
  - If checked items exist: divider button `─── Куплено (N) ───` → `noop`
  - Checked items: `✅ <name>` → `t:<id>`
  - Bottom control row:
    - `[📋 Частые]` (`a:freq`) | `[🧹 Убрать ✅]` (`a:clean`) | `[🗑 Новый]` (`a:clear`)
    - When list is empty and `backup` exists in Redis: extra row button `[↩️ Вернуть прошлый]` (`a:undo`)
- **Updating & Pinning:**
  - Attempt `editMessageText` on `pinnedMessageId`. Ignore `"message is not modified"` errors.
  - If `pinnedMessageId` is null or editing fails (e.g., message was deleted), send a new message, store its ID, and call `pinChatMessage(..., { disable_notification: true })` inside `try/catch`.
- **Input Feedback (voice / text / photo):**
  - Immediately set a `👀` reaction via `setMessageReaction` inside `try/catch` (ignore failures).
  - After processing, send a short reply to the user's message, e.g., `➕ Помидоры, Bananas` or `🗑 Убрано: Bananas`, so transcription is immediately visible in a busy chat without scrolling to the pinned list.

### Screen 2: Shared Picker UI (`renderPicker.ts`)
Reused by two workflows:
1. Tapping `[📋 Частые]` — loads up to 15 most frequent items from `cart:{chatId}:freq` (excluding items already unchecked in the active list), all initially `selected: false`.
2. AI response with `intent === "recipe"` — displays the dish's ingredients, all initially `selected: true` (the user unchecks items already at home).
- **Inline Keyboard:**
  - 1 option per row: `[☑️ <emoji> <name>]` or `[⬜ <emoji> <name>]` → `p:<index>`
  - Bottom row: `[➕ Добавить выбранное]` (`p:apply`) | `[❌ Отмена]` (`p:cancel`)
- On `p:apply`: add selected options to the active list (with deduplication and `freq`/`meta` updates), refresh the pinned list, and delete the picker message (`deleteMessage` inside `try/catch`). On `p:cancel`: simply delete the picker message.

### Commands
- `/start` — welcome message and render/create the live list.
- `/list` — resend the live list to the bottom of the chat, attempt to pin it, and delete the previous pinned message (wrap pin/delete in `try/catch`).