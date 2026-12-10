# SPEC.md — Technical Specification for `korzinka` Telegram Bot

## 1. Purpose
A family Telegram bot for managing a shared grocery list inside a dedicated shopping group chat.
Core user flows:
- Add, remove, or rename items via voice (mixed Russian + English code-switching in a single utterance), text, or photo (with optional caption).
- Single auto-bumped live list at the bottom of the chat (no message pinning): previous list message is deleted and a fresh list with the latest echo is sent at the bottom on cart updates.
- Folder-based supermarket department navigation (driven by customizable `config/catalog.json`): main view lists only active departments with item counts; tapping a department opens its checkboxes, and checked items move under a local divider and into a global `✅ Куплено` view.
- Quick item selection from frequent purchases and dish-to-ingredients lookup via one shared checkbox picker UI.
- 100% free serverless stack ($0 forever, no credit card required).

## 2. Architecture & Tech Stack
- **Bot Engine:** TypeScript + `grammy`.
  - Local development: long polling (`src/dev.ts`).
  - Production: Vercel Serverless Function (`api/webhook.ts`) via Telegram Webhook.
- **Database:** `@upstash/redis` (HTTP REST API; no SQL migrations or connection pools).
- **Customizable Catalog:** `config/catalog.json` + `src/catalog.ts` (Zod-validated departments and item-level `{ department, emoji }` overrides).
- **AI Layer:** unified `VoiceParser` interface with two providers and resilient fallback:
  - `GeminiProvider` (default, `@google/genai`) — direct multimodal parsing of audio (`.ogg`), images (`image/jpeg`), and text returning strict JSON (`thinkingConfig: { thinkingBudget: 0 }`, 8s audio/text timeout, 12s image timeout, 1 retry on immediate 503).
  - `GroqProvider` (fallback) — `whisper-large-v3-turbo` for audio transcription + `openai/gpt-oss-120b` for text-to-JSON parsing (for photos, throws `UnsupportedMediaError` advising Gemini).
  - `FallbackVoiceParser` (`src/ai/index.ts`) — on ANY Gemini failure for audio/text (except `UnsupportedMediaError`), automatically falls back to Groq; sets a 180s Redis cooldown (`ai:gemini:cooldown`) on Gemini timeout, `429`, or `503` so subsequent audio/text requests route straight to Groq; enforces a 22s shared overall deadline across primary + fallback.
  - Switchable via `AI_PROVIDER=gemini|groq` in `.env`.

## 3. Repository Structure
    korzinka/
    ├── AGENTS.md
    ├── SPEC.md
    ├── TASKS.md
    ├── REPORT.md
    ├── README.md
    ├── .env.example
    ├── .gitignore
    ├── package.json
    ├── tsconfig.json
    ├── vercel.json
    ├── config/
    │   └── catalog.json
    ├── api/
    │   └── webhook.ts
    ├── scripts/
    │   ├── verify-stage0.ts
    │   ├── test-ai-text.ts
    │   └── set-webhook.ts
    └── src/
        ├── config.ts
        ├── catalog.ts
        ├── dev.ts
        ├── utils/
        │   └── redact.ts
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
1. **Webhook Secret:** `WEBHOOK_SECRET_TOKEN` MUST match `/^[A-Za-z0-9_-]{1,256}$/`. `api/webhook.ts` MUST verify `x-telegram-bot-api-secret-token` using `crypto.timingSafeEqual` and return `401 Unauthorized` immediately on mismatch.
2. **Chat Allowlist:** middleware in `createBot.ts` checks `ctx.chat?.id` against `ALLOWED_CHAT_IDS` (parsed number array from `.env`). Silently ignore updates from any unlisted chat.
3. **Update Deduplication (`update_id`):** before processing an update, perform an atomic Redis write:
   `SET dedup:update:{updateId} "1" NX EX 300`.
   If the key already exists, drop the update immediately (prevents duplicate items on Telegram webhook retries).
4. **Vercel `waitUntil` & `bot.init()`:** in `api/webhook.ts`, initialize the bot via `await bot.init()` before `handleUpdate`, wrap `bot.handleUpdate(update).catch(redactedLog)` inside `waitUntil(...)` from `@vercel/functions`, configure explicit `maxDuration` in `vercel.json`, and return HTTP `200 OK` immediately.
5. **Secret Redaction:** all logs route through `src/utils/redact.ts` so tokens, API keys, and chat IDs are never printed to stdout/stderr.

## 5. Upstash Redis Key Schema
- `dedup:update:{updateId}` — string `"1"`, TTL 300s.
- `ai:gemini:cooldown` — string `"1"`, TTL 180s. Set when Gemini times out or returns HTTP `429` / `503`.
- `cart:{chatId}:listMsgId` — integer message ID of the single active list message at the bottom of the chat (stored separately from `CartState` to prevent race conditions).
- `cart:{chatId}:state` — JSON `CartState` (mutated atomically via optimistic locking `version` + Redis Lua `EVAL`, up to 5 retries):
  - `version: number`
  - `items: CartItem[]` (capped at 80 active items)
  - `lastEcho: string | null`
  - `updatedAt: number`
  Where `CartItem`:
  - `id: string` (random 6-char `[a-z0-9]` ID for compact `callback_data`)
  - `name: string` (display name)
  - `department: string` (catalog department ID matching `/^[a-z0-9_]{1,20}$/`)
  - `emoji: string` (individual Unicode emoji resolved via catalog override → AI emoji → department fallback)
  - `checked: boolean`
  - `addedAt: number` (Unix timestamp in ms)
  *(Legacy items stored with numeric `category: 1..6` are migrated gracefully on read via `src/catalog.ts`.)*
- `cart:{chatId}:backup` — JSON `CartItem[]`, TTL 86400s (24 hours). Saved prior to full list clear for `Undo`. `restoreBackup` refuses restore if the active list is non-empty.
- `cart:{chatId}:freq` — Redis Sorted Set (`ZINCRBY` by +1 using normalized lowercase keys prefixed with `i:`, trimmed to top 100 entries via `ZREMRANGEBYRANK`; score transferred on rename).
- `cart:{chatId}:meta` — Redis Hash (`HSET`, field = `i:<lowercase>`, value = JSON `{ name, department, emoji }`), enabling the frequent-items picker without calling AI and preventing Upstash auto-deserialization bugs on numeric item names.
- `cart:{chatId}:picker:{userId}` — JSON `PickerSession`, TTL 900s (15 minutes):
  - `mode: "frequent" | "recipe"`
  - `title: string`
  - `messageId?: number` (bound to the sent picker message to prevent stale picker clicks)
  - `activeDepartment?: string | null` (for folder navigation inside `mode === "frequent"`)
  - `options: Array<{ name: string, department: string, emoji: string, selected: boolean }>`

## 6. Store Departments & Customizable Catalog (`config/catalog.json`)
`config/catalog.json` defines:
1. `departments`: ordered array of `{ id, name, emoji, order, hints }`:
   1. `produce` — `🥬` Овощи и фрукты
   2. `bakery` — `🍞` Хлеб и выпечка
   3. `dairy` — `🥛` Молочка и сыры
   4. `pasta_grains` — `🍝` Крупы и паста
   5. `spices_pantry` — `🧂` Специи и бакалея
   6. `frozen_other` — `❄️` Заморозка и прочее
   7. `household` — `🧴` Бытовое
2. `overrides`: map of normalized lowercase item names (RU & EN) → `{ department, emoji }`. Overrides ALWAYS take priority over AI-assigned department/emoji.

## 7. AI Contract (`VoiceParser`) & Language Rules
### Input: `ParseInput`
- `media`: `{ kind: "audio", buffer: Buffer, mimeType: string }` | `{ kind: "image", buffer: Buffer, mimeType: string, caption?: string }` | `{ kind: "text", text: string }`
- `currentItems`: `Array<{ id: string, name: string, checked: boolean }>`
- `deadlineAt?: number` (shared 22s overall deadline timestamp across primary + fallback)

### Output: `ParseResult` (resilient Zod validation)
- `intent`: `"update_cart" | "recipe"`
- `add`: `Array<{ name: string, department: string, emoji: string }>` (max 50)
- `removeIds`: `string[]` (max 50)
- `editItems`: `Array<{ id: string, newName: string }>` (max 50)
- `recipe`: `{ dishName: string, ingredients: Array<{ name: string, department: string, emoji: string }> } | null`

### Mandatory System Prompt Rules
1. **Language Preservation (Code-Switching):**
   - Words spoken in English stay in English, capitalized (`Potatoes`, `Bananas`, `Oat milk`). Do NOT translate standalone English items into Russian.
   - Words spoken in Russian stay in Russian, capitalized (`Яблоки`, `Молоко`, `Сыр`).
   - Strip filler words ("купить", "надо бы", "там", "ещё", "и всё такое", "buy", "some", "please").
2. **Duplicate Merging (Russian Priority on Conflict):**
   - If synonyms or a Russian–English pair for the same product appear in one utterance (e.g., `"помидоры"`, `"томаты"`, `"tomatoes"`), merge them into ONE item in **Russian** (`Помидоры`).
   - If an item already exists in `currentItems` (in either language, e.g., `Помидоры` or `Tomatoes`) and the user mentions it again:
     - If it is currently unchecked (`checked: false`) — do not create a duplicate. If the existing item is in English (`Tomatoes`) and the user said Russian (`помидоры`), emit an entry in `editItems` to switch it to Russian (`Помидоры`).
     - If it is currently checked (`checked: true`) — include it in `add` using the canonical name (Russian on conflict); the repository will uncheck it and move it back to active items.
3. **Individual Emojis & Dynamic Departments:**
   - Assign `department` using ONLY the department IDs dynamically generated from `config/catalog.json`.
   - Assign a single relevant Unicode `emoji` per item (e.g., `🍅` for Помидоры, `🍌` for Bananas, `🥛` for Молоко).
4. **Quantities:** no dedicated weight/unit logic. If the user explicitly says a quantity (e.g., `"2 пачки творога"`), keep it as part of `name`; never invent quantities on your own.
5. **Recipes:** set `intent: "recipe"` ONLY when the user clearly wants to cook a dish or asks for ingredients (e.g., `"хочу салат оливье"`, `"что нужно на борщ"`, `"ingredients for guacamole"`). Buying a single ready-made item (`"купи салат"`, `"buy soup"`) is `update_cart`. Return recipe ingredients in the language of the request (Russian for Russian requests).

## 8. Telegram UI (UX v2) & `callback_data`
NOTE: Telegram enforces a hard 64-byte limit on `callback_data`. NEVER put item names inside `callback_data`; use only short codes, department IDs (<=20 chars), and 6-char item IDs. Truncate button labels to 40 characters.
User-facing Telegram UI labels below are intentionally in Russian for the family group chat.

### Screen 1: Single Auto-Bumped Live List (`renderList.ts`)
- **No Pinning:** do NOT pin or unpin messages. Maintain ONE active list message ID in `cart:{chatId}:listMsgId`.
- **Auto-Bump:** on cart-modifying input (voice/text/photo), `/start`, or `/list`, delete the previous `listMsgId` (`try/catch`), send ONE fresh Main Folders view at the bottom of the chat (with `💬 <lastEcho>` in the header), and persist the new `listMsgId`. Do NOT send a separate text reply echo when the list is bumped.
- **In-Place Navigation & Toggles:** folder navigation and checkbox taps edit the active list message in place. If a user taps a button on a stale message (`clickedMsgId !== activeListMsgId`), replace that stale message with `"⏳ Этот список устарел — актуальный ниже."` and an empty keyboard without mutating state.
- **View 1 — Main Folders View (`v:home`):**
  - Header:
    - With items: `🛒 Список покупок — осталось X из Y` (when `X === 0`: `🎉 Всё куплено! (Y из Y)`).
    - When empty: `🛒 Список покупок пуст — отправь голосовое, текст или фото.`
    - Optional second line (when `lastEcho` is present): `💬 <lastEcho>`
  - Folder buttons (only departments with `uncheckedCount > 0`, sorted by catalog `order`):
    - `<deptEmoji> <deptName> (<count>)` → `v:d:<deptId>`
  - If checked items exist (`checkedCount > 0`):
    - `✅ Куплено (<N>)` → `v:done`
  - Bottom control row:
    - `[📋 Частые]` (`a:freq`) | `[🧹 Убрать ✅]` (`a:clean`) | `[🗑 Новый]` (`a:clear`)
    - When list is empty and `backup` exists in Redis: extra row button `[↩️ Вернуть прошлый]` (`a:undo`)
- **View 2 — Department View (`v:d:<deptId>`):**
  - Header: `<deptEmoji> <deptName> — осталось X из Y` (or `✅ <deptEmoji> <deptName> — всё куплено!`)
  - Unchecked items in this department (sorted by `addedAt` asc): `⬜ <emoji> <name>` → `t:<id>:<deptId>`
  - If this department has checked items: divider `─── Куплено здесь (<N>) ───` → `noop`, followed by checked items `✅ <emoji> <name>` → `t:<id>:<deptId>`
  - Bottom button: `[⬅️ Все отделы]` (`v:home`)
- **View 3 — Global Checked View (`v:done`):**
  - Header: `✅ Куплено (<N>)`
  - All checked items (capped at 50 buttons): `✅ <emoji> <name>` → `t:<id>:done`
  - Bottom row: `[🧹 Убрать ✅]` (`a:clean`) | `[⬅️ Все отделы]` (`v:home`)
- **Input Feedback (voice / text / photo):**
  - Reject voice messages longer than 60s with a polite short Russian reply.
  - Immediately set a `👀` reaction (`try/catch`) and send `sendChatAction("typing")` (`try/catch`).
  - On success: update reaction to `👍` (`try/catch`) and auto-bump the single list at the bottom (or open the recipe picker).
  - If text input has 0 recognized items (casual chat): set reaction to `🤷` (`try/catch`) without posting a noisy text reply.

### Screen 2: Shared Picker UI (`renderPicker.ts`)
Rendered with `parse_mode: "HTML"` (with all dynamic names HTML-escaped) and Telegram `<blockquote>` headers so pickers are visually unmistakable from the main shopping list. Reused by two workflows:
1. **Frequent Items (`mode === "frequent"`, folder-based):** tapping `[📋 Частые]` loads up to 50 most frequent items from `cart:{chatId}:freq` + `meta` (excluding items already unchecked in the active list), all initially `selected: false`:
   - **Folders View (`activeDepartment` null):**
     - Header: `<blockquote><b>📚 БАЗА ЧАСТЫХ ПОКУПОК</b>\nВыбери отделы и отметь нужное (выбрано: <b>N</b>)</blockquote>`
     - Department buttons (only departments with options, sorted by catalog `order`): `🔷 <deptEmoji> <deptName> (<total>)` (or `(<total> • 🟢<selectedCount>)`) → `pf:d:<deptId>`
     - Bottom row: `[🟢 Добавить в список (N)]` (`p:apply`) | `[❌ Закрыть базу]` (`p:cancel`)
   - **Department View (`activeDepartment === deptId`):**
     - Header: `<blockquote><b>📚 БАЗА ЧАСТЫХ · <deptEmoji> <deptName></b>\nВыбрано всего: <b>N</b></blockquote>`
     - Option buttons (1 per row): `➕ <emoji> <name>` (unselected) or `🟢 <emoji> <name>` (selected) → `p:<index>`
     - Bottom row 1: `[⬅️ К отделам базы]` (`pf:home`)
     - Bottom row 2: `[🟢 Добавить в список (N)]` (`p:apply`) | `[❌ Закрыть базу]` (`p:cancel`)
2. **Recipe Ingredients (`mode === "recipe"`, flat list):** AI response with `intent === "recipe"` displays the dish's ingredients, all initially `selected: true`:
   - Header: `<blockquote><b>🍳 РЕЦЕПТ: <dishName></b>\nСними галочки с того, что уже есть дома (выбрано: <b>N</b>)</blockquote>`
   - 1 option per row: `[☑️ <emoji> <name>]` or `[⬜ <emoji> <name>]` → `p:<index>`
   - Bottom row: `[➕ Добавить выбранное]` (`p:apply`) | `[❌ Отмена]` (`p:cancel`)
- **Message Binding:** store `messageId` in `PickerSession` immediately after sending; ignore `p:*` and `pf:*` clicks where `clickedMsgId !== session.messageId`.
- On `p:apply`: atomically add selected options to the active list, delete the picker message (`try/catch`), and auto-bump the single live list to the bottom. On `p:cancel`: delete the picker session and picker message.

### Commands
- `/start` — welcome message and send a fresh live list at the bottom (deleting any previous list message).
- `/list` — delete any previous list message and send a fresh live list at the bottom of the chat.
