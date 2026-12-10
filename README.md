# korzinka

A family Telegram bot for managing a shared grocery list inside a dedicated Telegram group chat — built on a 100% free serverless stack (Vercel Hobby + Upstash Redis + Gemini & Groq).

## Features

- **Bilingual Voice, Text & Photo Input (RU + EN):** Speak or type mixed Russian and English in a single message (e.g., *"купить помидоры, potatoes, лингвини и bananas"*). English items stay in English, Russian items stay in Russian, and synonyms/duplicates merge automatically with Russian priority on conflict.
- **Department Folder Navigation:** The live grocery list opens to a compact folder view showing only departments with unchecked items and their counts. Tapping a department reveals item checkboxes with individual product emojis (`🍅`, `🍌`, `🍝`, `🧀`); checking items moves them under a local divider and into the global `✅ Куплено` folder.
- **Single Auto-Bumped List (No Pinning):** Whenever items are added, removed, or renamed, the bot posts one fresh list at the bottom of the chat (with the latest change summary in the header) and deletes the previous list message. Stale older list messages refuse clicks and point to the active list below.
- **Frequent Purchases Picker (`📋 Частые`):** Tracks purchase frequency in Redis and opens a visually distinct (`<blockquote>` + `🔷`/`➕`/`🟢`) department-folder browser for up to 50 frequent items not currently in the active list.
- **Recipe-to-Ingredients Picker:** Say or type a dish you want to cook (e.g., *"хочу салат оливье"* or *"хочу оливье без колбасы, но с яблоком"*). The bot opens a pre-checked ingredient list so you can uncheck what is already at home and add the rest in one tap.
- **Safe Clear & Undo (`🗑 Новый` → `↩️ Вернуть прошлый`):** Clearing the list saves a 24-hour backup in Redis; Undo restores it if the active list is still empty.
- **Resilient AI Routing (Gemini → Groq Fallback):** Uses Gemini (`@google/genai`) by default for native multimodal audio, image, and text parsing. On any Gemini failure for audio/text (timeouts, HTTP 503/429, or errors), automatically falls back to Groq (`whisper-large-v3-turbo` + `openai/gpt-oss-120b`) and sets a 180-second Redis cooldown so subsequent requests route straight to Groq without waiting.
- **Atomic Concurrency & Idempotency:** Uses Upstash Redis Lua optimistic locking (`version` CAS) for concurrent checkbox taps and atomic `SET NX EX 300` update deduplication for Telegram webhook retries.

## Telegram Setup & Commands

### Group Chat Setup
1. Create a bot with `@BotFather` and copy its token into `TELEGRAM_BOT_TOKEN`.
2. **Disable Group Privacy Mode (Required):** In `@BotFather`, run `/mybots` → select your bot → **Bot Settings** → **Group Privacy** → **Turn off**. Because the bot listens to all voice, text, and photo messages in a dedicated shopping group without command prefixes, privacy mode must be disabled.
3. Add the bot to your family shopping group chat and find the group's numeric `chat_id` (negative integer, e.g. `-1001234567890`). Add it to `ALLOWED_CHAT_IDS`.
4. **Supergroup Migration Note:** If Telegram upgrades a basic group (`-123456789`) into a supergroup (`-1001234567890`), its `chat_id` changes. Update `ALLOWED_CHAT_IDS` with the new `-100...` ID (in both `.env` and Vercel Environment Variables) if the bot stops responding after a group upgrade.

### Commands & Controls
- `/start` — Sends a welcome message and posts a fresh grocery list at the bottom of the chat.
- `/list` — Moves the live grocery list to the bottom of the chat (deletes the previous list message).
- **Voice / Text / Photo:** Send any voice note (up to 60 seconds), text message, or photo (with optional caption) directly in the group. The bot reacts with `👀` while processing, then `👍` when applied (or `🤷` on casual text with no grocery items).
- **Inline Controls:**
  - Tap a department folder to check/uncheck items inside it.
  - `✅ Куплено (N)` — View or uncheck all purchased items.
  - `📋 Частые` — Open the frequent items checkbox picker.
  - `🧹 Убрать ✅` — Remove all checked items.
  - `🗑 Новый` — Clear the list (saving a 24h backup) and reveal `↩️ Вернуть прошлый`.

## Customizing Departments & Overrides (`config/catalog.json`)

Store departments and per-item overrides live in [`config/catalog.json`](config/catalog.json) and are validated at startup with Zod in [`src/catalog.ts`](src/catalog.ts):

```json
{
  "departments": [
    {
      "id": "pasta_grains",
      "name": "Крупы и паста",
      "emoji": "🍝",
      "order": 4,
      "hints": "pasta, spaghetti, linguine, rice, buckwheat, oats"
    }
  ],
  "overrides": {
    "лингвини": { "department": "pasta_grains", "emoji": "🍝" },
    "potatoes": { "department": "produce", "emoji": "🥔" }
  }
}
```

- **`departments`:** Controls folder order (`order`), Russian display name (`name`), fallback icon (`emoji`), and AI classification `hints`. Each `id` must match `/^[a-z0-9_]{1,20}$/`, and `frozen_other` must remain present as the fallback department.
- **`overrides`:** Normalized lowercase RU/EN item names mapped to `{ department, emoji }`. Overrides **always take priority** over AI-assigned departments and emojis.

## Environment Variables

Copy `.env.example` to `.env` and populate all values (never commit `.env`):

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from `@BotFather` |
| `ALLOWED_CHAT_IDS` | Yes | — | Comma-separated allowed Telegram chat IDs (e.g. `-1001234567890`) |
| `WEBHOOK_SECRET_TOKEN` | Yes | — | Random secret matching `/^[A-Za-z0-9_-]{1,256}$/` for Telegram webhook verification |
| `AI_PROVIDER` | No | `gemini` | Primary AI provider: `gemini` (auto-falls back to Groq on audio/text failures) or `groq` |
| `GEMINI_API_KEY` | Yes | — | Google Gemini API key (native `@google/genai` SDK) |
| `GEMINI_MODEL` | No | `gemini-3.5-flash` | Gemini model ID for multimodal parsing |
| `GROQ_API_KEY` | Yes | — | Groq API key for fallback/direct audio + text parsing |
| `GROQ_WHISPER_MODEL` | No | `whisper-large-v3-turbo` | Groq Whisper model for voice transcription |
| `GROQ_LLM_MODEL` | No | `openai/gpt-oss-120b` | Groq text model for JSON grocery parsing |
| `UPSTASH_REDIS_REST_URL` | Yes | — | Upstash Redis REST endpoint URL |
| `UPSTASH_REDIS_REST_TOKEN` | Yes | — | Upstash Redis REST auth token |

### Switching AI Providers
- Set `AI_PROVIDER=gemini` (default) for multimodal voice, text, and photo parsing with automatic fallback to Groq on transient Gemini outages/timeouts.
- Set `AI_PROVIDER=groq` to route all voice and text requests directly through Groq (`whisper-large-v3-turbo` + `openai/gpt-oss-120b`). Note: photo-to-list requires `AI_PROVIDER=gemini`.

## Local Development

Requires Node.js 20+.

```bash
# 1. Install dependencies
npm install

# 2. Create local .env from template and fill in your credentials
cp .env.example .env

# 3. Typecheck
npm run typecheck

# 4. Run bilingual AI parser test suite (Groq + Gemini)
npx tsx scripts/test-ai-text.ts

# 5. Start the bot in local long-polling mode
npm run dev
```

*(Note: Stop `npm run dev` before registering or testing the production Vercel webhook; Telegram does not allow polling and webhooks simultaneously.)*

## Deploying to Vercel (Production Webhook)

1. Push this repository to GitHub (verify `.env` is ignored via `git check-ignore -v .env`).
2. Import the repository in [Vercel](https://vercel.com) (Hobby free plan).
   - `api/webhook.ts` is deployed automatically as a Vercel Function with `maxDuration: 60` and `config/catalog.json` bundled via [`vercel.json`](vercel.json).
3. In Vercel Project Settings → **Environment Variables**, add every variable from `.env.example` (use a strong random `WEBHOOK_SECRET_TOKEN` matching `[A-Za-z0-9_-]{1,256}`).
4. Deploy the project and note your production URL (`https://<your-project>.vercel.app`).
5. Ensure local `npm run dev` is stopped, then register the Telegram webhook once:
   ```bash
   npm run set-webhook -- --url=https://<your-project>.vercel.app
   ```
   This registers `https://<your-project>.vercel.app/api/webhook` with your `secret_token` and `allowed_updates: ["message", "callback_query"]`, then prints `getWebhookInfo` for confirmation.
6. Test in your Telegram group chat (voice, text, folder checkboxes, `📋 Частые`, recipe picker, and photo-to-list).
