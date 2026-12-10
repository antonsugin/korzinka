# TASKS.md — Staged Build Plan for `korzinka`

Execute strictly one stage at a time. After completing each stage, append a report (in English) to `REPORT.md` and stop until approved.

## Stage 0: Project Scaffold & Live API Verification (No Bot Logic Yet)
Goal: before writing bot logic, verify in real life that the Gemini `AQ.` API key, Telegram OGG/Opus audio format, Upstash Redis, and Groq API key all work end-to-end.
1. Initialize `package.json` (`"type": "module"`, scripts `dev`, `typecheck`) and `tsconfig.json` (`strict: true`, ESM).
2. Install dependencies: `grammy`, `@upstash/redis`, `@google/genai`, `@vercel/functions`, `zod`, `dotenv`, `tsx`, `typescript`, `@types/node`.
3. Implement `src/config.ts` validating all `.env` variables with `zod`.
4. Create `scripts/verify-stage0.ts` to verify sequentially:
   - Upstash Redis connectivity (`SET` / `GET` / `DEL` on a test key).
   - Groq API connectivity (list/check model availability without wasting tokens).
   - Gemini connectivity via `@google/genai` (text ping on `GEMINI_MODEL`; if 404, print available Flash models from the API).
   - Live capture of **one real Telegram voice message** (short polling in the allowed chat): download the `.ogg` buffer, send it directly to Gemini as `audio/ogg` with a bilingual RU+EN test prompt, print the parsed JSON + response latency, and exit cleanly.
5. Run `npx tsc --noEmit`. Write the report to `REPORT.md`. STOP.

## Stage 1: Storage Layer (Redis) & AI Providers
1. Implement `src/storage/redis.ts`, `src/storage/types.ts`, and `src/storage/cartRepo.ts`:
   - `claimUpdate(updateId)` (`SET NX EX 300`);
   - `getState`, `saveState`, `addItems` (with deduplication, unchecking on re-add, and `freq` + `meta` updates), `toggleItem`, `removeItems`, `editItems`, `cleanChecked`, `clearWithBackup`, `restoreBackup`;
   - `getFrequentItems(chatId, limit)`, `savePicker`, `getPicker`, `deletePicker`.
2. Implement `src/ai/types.ts`, `src/ai/prompt.ts`, `src/ai/gemini.ts`, `src/ai/groq.ts`, and `src/ai/index.ts`.
   - Use structured JSON output (`responseMimeType: "application/json"` + schema for Gemini; `response_format: { type: "json_object" }` for Groq) with strict `zod` validation.
3. Create and run `scripts/test-ai-text.ts` covering 4 cases:
   - Bilingual mix + synonyms: `"купить помидоры, potatoes, bananas, томаты, яблоки"`;
   - Duplicate against existing list (verifying Russian priority on conflict and unchecking a checked item);
   - Voice removal: `"убери bananas"`;
   - Recipe intent: `"хочу салат оливье"`.
4. Run `npx tsc --noEmit`, append results to `REPORT.md`. STOP.

## Stage 2: Bot Core, List UI & Local Polling Test
1. Implement `src/bot/ui/renderList.ts` and `src/bot/ui/renderPicker.ts` (ensure all `callback_data` payloads are well under 64 bytes).
2. Implement `src/bot/handlers/commands.ts` (`/start`, `/list`), `src/bot/handlers/callbacks.ts` (`t:<id>`, `a:freq`, `a:clean`, `a:clear`, `a:undo`, `p:<idx>`, `p:apply`, `p:cancel`, `noop`), and `src/bot/handlers/input.ts` (voice + text + `👀` reaction + short reply echo + update/pin live list).
3. Implement `src/bot/createBot.ts` (allowlist middleware + `claimUpdate` + error handler) and `src/dev.ts` (long polling + graceful shutdown).
4. Run `npx tsc --noEmit`. Run a live test in the family group via `npm run dev`. Append report to `REPORT.md`. STOP.

## Stage 3: Photo-to-List, Recipe Picker & Edge-Case Hardening
1. Add photo handling (`message:photo`) to `src/bot/handlers/input.ts` (select medium/large photo size, download buffer, pass to `VoiceParser` as `image/jpeg`).
2. Verify end-to-end `intent === "recipe"` flow → picker opens with pre-selected ingredients → uncheck items already at home → `p:apply` → pinned list updates and picker message is deleted.
3. Test edge cases: bot lacks pin permission, pinned message manually deleted, duplicate tap (`message is not modified`), and switching to `AI_PROVIDER=groq`.
4. Run `npx tsc --noEmit`, append report to `REPORT.md`. STOP.

## Stage 4: Vercel Deployment (Webhook) & Production Verification
1. Implement `api/webhook.ts` (`x-telegram-bot-api-secret-token` verification → `waitUntil(bot.handleUpdate(update))` → `200 OK`) and `vercel.json`.
2. Implement `scripts/set-webhook.ts` for one-time registration of the webhook URL + `secret_token` with Telegram (and printing `getWebhookInfo`).
3. Create a clear English `README.md` covering features, commands, environment variables, AI provider switching (`gemini` / `groq`), and Vercel deployment steps.
4. Run `npx tsc --noEmit`, confirm `.env` is excluded from git, guide the user through Vercel deployment, env var setup, and running `set-webhook`.
5. Run final production verification in the group chat (voice, checkbox, frequent items, recipe, photo) with local `npm run dev` stopped. Append final report to `REPORT.md`.