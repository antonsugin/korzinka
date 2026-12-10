# REPORT.md — Implementation Progress for `korzinka`

## Stage 0: Project Scaffold & Live API Verification

### Created / Modified Files
- `package.json` — initialized ESM (`"type": "module"`) project with `dev` and `typecheck` scripts and installed core dependencies (`grammy`, `@upstash/redis`, `@google/genai`, `@vercel/functions`, `zod`, `dotenv`) plus dev dependencies (`tsx`, `typescript`, `@types/node`).
- `package-lock.json` — generated npm lockfile.
- `tsconfig.json` — TypeScript configuration (`strict: true`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `target: "ES2022"`, `noEmit: true`).
- `src/config.ts` — Zod validation for all environment variables from `.env` (including comma-separated numeric `ALLOWED_CHAT_IDS` parsing and safe error reporting without printing secret values).
- `scripts/verify-stage0.ts` — sequential Stage 0 live verification script for Upstash Redis, Groq API model catalog, Gemini native `@google/genai` SDK text ping, and live Telegram `.ogg` voice message capture + Gemini `audio/ogg` multimodal parsing (with secret/chat ID redaction on logs).

### Commands Run & Verification Outputs
1. `npx tsc --noEmit`
   - Result: Exit code `0` (zero TypeScript errors).

2. `npx tsx scripts/verify-stage0.ts`
   - **[1/4] Upstash Redis (`SET` / `GET` / `DEL`):** **PASS** (335 ms).
   - **[2/4] Groq API (`GET /openai/v1/models`):** **MODEL INCOMPATIBILITY** (connectivity OK in 328 ms; 11 models returned).
     - `whisper-large-v3-turbo`: **AVAILABLE**
     - `llama-3.3-70b-versatile`: **NOT FOUND**
     - Full catalog returned by Groq API:
       - `allam-2-7b`
       - `canopylabs/orpheus-arabic-saudi`
       - `canopylabs/orpheus-v1-english`
       - `meta-llama/llama-prompt-guard-2-22m`
       - `meta-llama/llama-prompt-guard-2-86m`
       - `openai/gpt-oss-120b`
       - `openai/gpt-oss-20b`
       - `openai/gpt-oss-safeguard-20b`
       - `qwen/qwen3.8-27b`
       - `whisper-large-v3`
       - `whisper-large-v3-turbo`
   - **[3/4] Gemini API via `@google/genai` (`gemini-3.5-flash`):** **PASS** (2134 ms, response `"OK"`).
     - Verified that the `AQ.` API key works natively with `@google/genai` and `gemini-3.5-flash`.
   - **[4/4] Live Telegram Voice Message (`audio/ogg`) -> Gemini:** **PASS**
     - Bot connected: `@my_korzinka_2026_bot`.
     - Captured 15s Telegram voice message (`mime_type=audio/ogg`, `file_size=60322` bytes) in an allowed chat.
     - Downloaded 60,322 bytes from Telegram in 719 ms.
     - Sent directly as `inlineData` with `mimeType: "audio/ogg"` to `gemini-3.5-flash` (`responseMimeType: "application/json"`).
     - Gemini accepted raw Telegram OGG/Opus natively and returned valid JSON in 10,034 ms:
       ```json
       {
         "transcript": "Короче, я хочу купить помидоры, potatoes, макароны, лингвини, моцареллу и tomatoes.",
         "items": [
           { "name": "Помидоры", "language": "ru" },
           { "name": "Potatoes", "language": "en" },
           { "name": "Макароны", "language": "ru" },
           { "name": "Лингвини", "language": "ru" },
           { "name": "Моцарелла", "language": "ru" },
           { "name": "Tomatoes", "language": "en" }
         ]
       }
       ```
       *(Note: The Stage 0 smoke-test prompt only checked bilingual RU+EN extraction; Russian-priority deduplication of `"помидоры"` + `"tomatoes"` will be enforced by the full Stage 1 system prompt.)*

### Deviations, API Errors & Open Questions for the Architect
1. **Groq LLM model missing (`llama-3.3-70b-versatile` not found):**
   - `SPEC.md` and `.env.example` specify `GROQ_LLM_MODEL=llama-3.3-70b-versatile`, which is not present in the live Groq model catalog returned for this account (11 models total).
   - **Decision needed before Stage 1:** Which available Groq LLM should replace `llama-3.3-70b-versatile` in `GroqProvider` (and `.env.example` / `src/config.ts` default)? Candidates from the live catalog are `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, or `qwen/qwen3.8-27b`.
2. **Gemini `gemini-3.5-flash` transient 503 & voice latency (~10s):**
   - Two earlier attempts of Step 3 failed with `ApiError (status=503): {"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}`, and one run stalled until an `AbortSignal.timeout(25_000)` was added.
   - The 15-second voice message took 10.03s on `gemini-3.5-flash`.
   - **Questions for Stage 1 / Stage 4 design:**
     - Should `GeminiProvider` include a bounded request timeout + brief retry on `503 UNAVAILABLE` (or optional automatic fallback to `GroqProvider`), especially given Vercel serverless execution budgets?
     - Should we also configure `thinkingConfig` (e.g., low/minimal thinking budget if supported by `gemini-3.5-flash`) in Stage 1 to reduce audio parsing latency below 10s?

---

## Stage 1: Storage Layer (Redis) & AI Providers

### Created / Modified Files
- `SPEC.md` — updated `GroqProvider` LLM from `llama-3.3-70b-versatile` to `openai/gpt-oss-120b`.
- `TASKS.md` — added creating an English `README.md` to Stage 4.
- `.env.example` & `src/config.ts` — updated default `GROQ_LLM_MODEL` to `openai/gpt-oss-120b`.
- `src/storage/types.ts` — TypeScript interfaces for `Category`, `CartItem`, `CartState`, `PickerOption`, `PickerSession`, and repository method results.
- `src/storage/redis.ts` — Upstash Redis REST client configured from `src/config.ts`.
- `src/storage/cartRepo.ts` — full Redis repository:
  - `claimUpdate(updateId)` (`SET dedup:update:{id} "1" NX EX 300`);
  - `getState`, `saveState`, `hasBackup`;
  - `addItems` (batch + list deduplication, unchecking on re-add, pipelined `ZINCRBY` on `freq` and `HSET` on `meta`);
  - `toggleItem`, `removeItems`, `editItems` (with conflict handling + `meta` updates), `cleanChecked`, `clearWithBackup` (24h TTL), `restoreBackup`;
  - `getFrequentItems(chatId, limit)` (excludes currently unchecked items, maps categories from `meta`);
  - `savePicker`, `getPicker`, `deletePicker` (15m TTL).
- `src/ai/types.ts` — `VoiceParser`, `ParseInput`, `ParseResult`, strict Zod schemas (`parseResultSchema` with intent/recipe invariant), `TransientAiError`, `UnsupportedMediaError`, and `parseAndValidateResult`.
- `src/ai/prompt.ts` — bilingual RU+EN system prompt and user prompt builders enforcing code-switching preservation, Russian-priority duplicate merging, removals/renames, quantities, recipes, and images.
- `src/ai/gemini.ts` — `GeminiProvider` using native `@google/genai` SDK with `responseMimeType: "application/json"`, `responseSchema`, `thinkingConfig: { thinkingBudget: 0 }`, 15s `AbortSignal.timeout`, 1 short retry (750 ms) on HTTP `503 UNAVAILABLE`, and secret-redacted errors.
- `src/ai/groq.ts` — `GroqProvider` using `whisper-large-v3-turbo` (`/audio/transcriptions`) + `openai/gpt-oss-120b` (`/chat/completions` with `response_format: { type: "json_object" }`), 15s timeout, and `UnsupportedMediaError` advising Gemini on images.
- `src/ai/index.ts` — `createVoiceParser()` and `FallbackVoiceParser` wrapping `GeminiProvider` with automatic fallback to `GroqProvider` on transient `503`/timeout errors for audio/text inputs (logging a concise secret-free warning).
- `scripts/test-ai-text.ts` — 4-case test runner executing against both `GeminiProvider` and `GroqProvider`.

### Commands Run & Verification Outputs
1. `npx tsc --noEmit`
   - Result: Exit code `0` (zero TypeScript errors).

2. `cartRepo` live integration verification against Upstash Redis (isolated synthetic chat ID, all test keys deleted after run):
   - Result: **PASS** — verified `claimUpdate` (idempotent `NX`), `addItems` (dedup + `freq`/`meta` updates), `toggleItem`, re-add unchecking, `editItems`, `cleanChecked`, `getFrequentItems`, `clearWithBackup`, `hasBackup`, `restoreBackup`, `removeItems`, and `savePicker`/`getPicker`/`deletePicker`.

3. `npx tsx scripts/test-ai-text.ts`
   - **`GroqProvider` (`openai/gpt-oss-120b`):** **4/4 PASS** (avg latency: **1,466 ms**)
     - `case-1` (Bilingual mix + synonyms, 1,553 ms): **PASS** — merged `"помидоры"` + `"томаты"` into `"Помидоры"`, preserved `"Potatoes"`, `"Bananas"`, `"Яблоки"`, all category `1`.
     - `case-2` (Duplicate + RU priority + uncheck checked item, 1,453 ms): **PASS** — `editItems: [{ id: "abc111", newName: "Помидоры" }]`, `add: [{ name: "Молоко", category: 3 }, { name: "Bread", category: 2 }]`, no duplicate for `Tomatoes`/`Помидоры`.
     - `case-3` (Removal `"убери bananas"`, 883 ms): **PASS** — `removeIds: ["item02"]`, `add: []`.
     - `case-4` (Recipe `"хочу салат оливье"`, 1,973 ms): **PASS** — `intent: "recipe"`, `dishName: "Оливье"`, 9 Russian ingredients with accurate categories.
   - **`GeminiProvider` (`gemini-3.5-flash`, `thinkingConfig: { thinkingBudget: 0 }`):** **1/4 PASS, 3/4 TIMEOUT (15s)**
     - `case-1` (15,013 ms): `Gemini transient error: This operation was aborted`
     - `case-2` (15,004 ms): `Gemini transient error: This operation was aborted`
     - `case-3` (7,012 ms): **PASS** — `{"intent":"update_cart","add":[],"removeIds":["item02"],"editItems":[],"recipe":null}` (confirmed `gemini-3.5-flash` accepts `thinkingConfig: { thinkingBudget: 0 }` without schema/API error).
     - `case-4` (15,004 ms): `Gemini transient error: This operation was aborted`

4. Diagnostic benchmark of `gemini-3.5-flash` (`default` vs `thinkingBudget: 0` vs `thinkingLevel: MINIMAL`) on a minimal JSON prompt (`Return JSON: {"ok": true}`):
   - `default`: failed in 2,656 ms with HTTP `503 UNAVAILABLE` (`"This model is currently experiencing high demand..."`).
   - `thinkingBudget: 0`: aborted at 25,013 ms timeout.
   - `thinkingLevel: MINIMAL`: aborted at 25,004 ms timeout.

5. Live `FallbackVoiceParser` (`voiceParser` from `src/ai/index.ts`, `gemini+groq`) verification:
   - Gemini timed out at 15s -> logged `[ai] Primary provider "gemini" failed with transient error (Gemini transient error: This operation was aborted); falling back to "groq".` -> Groq returned valid JSON (`Молоко`, `Bananas`) in ~1s (total 16,029 ms). **PASS**.

### Deviations, API Errors & Open Questions for the Architect
1. **Persistent `gemini-3.5-flash` server-side high demand / latency spikes:**
   - Although `gemini-3.5-flash` accepts `thinkingConfig: { thinkingBudget: 0 }` (verified via `case-3` passing), the model endpoint is currently experiencing severe Google-side 503/timeout stalls (15s–25s+ even on trivial 5-token prompts regardless of `thinkingConfig`).
   - Meanwhile, `GroqProvider` (`openai/gpt-oss-120b`) passed 4/4 cases in ~1.47s avg, and `FallbackVoiceParser` automatically recovered from Gemini timeouts as designed.
   - Available Gemini Flash models currently returned by `ai.models.list()` for this key:
     - `models/gemini-2.5-flash`, `models/gemini-2.5-flash-lite`, `models/gemini-3.1-flash-lite`, `models/gemini-3.5-flash`, `models/gemini-3.5-flash-lite`, `models/gemini-3.6-flash`, `models/gemini-3.7-flash`, `models/gemini-3.8-flash`
   - **Questions before Stage 2:**
     - Should we keep `GEMINI_MODEL=gemini-3.5-flash` (relying on automatic Groq fallback during spikes), or switch `GEMINI_MODEL` to a faster/less congested Flash model (e.g. `gemini-2.5-flash` or `gemini-3.5-flash-lite`)?
     - Should we tighten the Gemini request timeout (e.g., from `15s` to `8s` or `10s`) so fallback to Groq feels responsive in Telegram (and stays comfortably within Vercel serverless limits)?

---

## Stage 2: Bot Core, List UI & Local Polling Test

### Pre-Stage 2 Tuning & Gemini Model Benchmark
- Updated `src/ai/gemini.ts`:
  - Tightened timeout to `8,000 ms` for `audio`/`text` requests and `12,000 ms` for `image` requests.
  - Kept 1 short retry (`500 ms`) strictly for immediate HTTP `503 UNAVAILABLE` responses; timeouts/aborts do not retry so `FallbackVoiceParser` falls back to Groq immediately (~9–10s total).
- Updated `scripts/test-ai-text.ts` to accept `--gemini-model=<model>` for isolated model benchmarking.
- Benchmarked newer Flash models in priority order (4 cases each, `thinkingConfig: { thinkingBudget: 0 }`, `8,000 ms` timeout):
  1. `gemini-3.8-flash`: **0/4 PASS**
     - `case-1`: timeout (`8,010 ms`, `This operation was aborted`)
     - `case-2`: timeout (`8,003 ms`, `This operation was aborted`)
     - `case-3`: immediate 503 + retry + timeout (`12,852 ms`, `This operation was aborted`)
     - `case-4`: timeout (`8,003 ms`, `This operation was aborted`)
  2. `gemini-3.7-flash`: **0/4 PASS**
     - `case-1`: immediate 503 + retry + timeout (`9,691 ms`, `This operation was aborted`)
     - `case-2`: immediate 503 + retry + timeout (`12,273 ms`, `This operation was aborted`)
     - `case-3`: timeout (`8,001 ms`, `This operation was aborted`)
     - `case-4`: timeout (`8,003 ms`, `This operation was aborted`)
  3. `gemini-3.6-flash`: **1/4 PASS**
     - `case-1`: timeout (`8,010 ms`, `This operation was aborted`)
     - `case-2`: timeout (`8,002 ms`, `This operation was aborted`)
     - `case-3`: **PASS** (`2,865 ms`, `{"intent":"update_cart","add":[],"removeIds":["item02"],"editItems":[],"recipe":null}`)
     - `case-4`: timeout (`8,004 ms`, `This operation was aborted`)
- **Winning model decision:** None of `gemini-3.8-flash`, `gemini-3.7-flash`, or `gemini-3.6-flash` passed 4/4 cleanly on the free tier due to ongoing Google-side high-demand stalls across Gemini 3.x Flash endpoints (and downgrades to `2.5` or `lite` were explicitly disallowed). Therefore, `GEMINI_MODEL` was kept at `gemini-3.5-flash` (no `.env` change required), relying on the 8s timeout + automatic fallback to `GroqProvider` (`openai/gpt-oss-120b`).

### Created / Modified Files
- `src/ai/gemini.ts` — tightened timeouts (`8s` audio/text, `12s` image) and 503-only single retry (`500 ms`).
- `scripts/test-ai-text.ts` — added optional `--gemini-model=<model>` flag for single-model benchmarks.
- `src/bot/ui/renderList.ts` — department emoji mapping (`1..6`), unchecked sorting (`category` asc, `addedAt` asc), checked items under `─── Куплено (N) ───` divider, control row (`a:freq`, `a:clean`, `a:clear`) + conditional `a:undo`, `syncPinnedList` (ignores `"message is not modified"`, recreates & pins on edit failure), and `resendPinnedList` (`/list`).
- `src/bot/ui/renderPicker.ts` — shared checkbox picker renderer for frequent items (`mode: "frequent"`) and recipe ingredients (`mode: "recipe"`).
- `src/bot/handlers/commands.ts` — `/start` and `/list` command handlers.
- `src/bot/handlers/callbacks.ts` — callback query router covering `t:<id>`, `a:freq`, `a:clean`, `a:clear`, `a:undo`, `p:<idx>`, `p:apply`, `p:cancel`, and `noop` (all `callback_data` payloads are 4–8 bytes, well under Telegram's 64-byte limit).
- `src/bot/handlers/input.ts` — `message:voice` and `message:text` handlers with immediate `👀` reaction, `.ogg` file download, `voiceParser` invocation, cart mutations, recipe picker launch, pinned list sync, and short reply echoes.
- `src/bot/createBot.ts` — bot factory with `ALLOWED_CHAT_IDS` allowlist middleware, atomic Redis `claimUpdate(update_id)` deduplication, handler registration, and secret-redacted error handler.
- `src/dev.ts` — local long-polling runner with webhook conflict warning and graceful `SIGINT`/`SIGTERM` shutdown.

### Commands Run & Verification Outputs
1. `npx tsc --noEmit`
   - Result: Exit code `0` (zero TypeScript errors).
2. `npm run dev` (live group chat test)
   - Started `@my_korzinka_2026_bot` in long-polling mode (`AI_PROVIDER=gemini`, `parser=gemini+groq`, `GEMINI_MODEL=gemini-3.5-flash`, `GROQ_LLM_MODEL=openai/gpt-oss-120b`).
   - Live group chat test completed by the user with zero unhandled bot errors in logs.
   - Observed 2 live requests automatically falling back from Gemini (8s timeout) to Groq with concise, secret-free warning logs.
   - Dev process stopped cleanly after testing.

### Notes & Follow-ups
- User completed the live test and noted several UX improvements planned for the next iteration (pending independent code audit after Stage 2 before starting Stage 3).

---

## Stage 3: Audit Hardening, UX v2 (Department Folders & Catalog), Photo-to-List & Recipe Picker

### Created / Modified Files
- `SPEC.md` & `TASKS.md` — updated architecture for UX v2 (customizable catalog, folder-based navigation, single auto-bumped list without pinning), Stage 2 audit fixes, and Stage 4 webhook requirements (`bot.init()`, `waitUntil(...catch(redactedLog))`, `crypto.timingSafeEqual`, explicit `maxDuration`, `allowed_updates`).
- `config/catalog.json` — customizable 7-department store catalog (`produce`, `bakery`, `dairy`, `pasta_grains`, `spices_pantry`, `frozen_other`, `household`) plus starter RU/EN item-level `{ department, emoji }` overrides.
- `src/catalog.ts` — Zod validation of `config/catalog.json`, dynamic department prompt guide, graceful legacy `1..6` numeric category migration, and override-priority `resolveCatalogMeta`.
- `src/utils/redact.ts` — centralized `redactSecrets`, `formatSafeError`, and `isMessageNotModifiedError`; routed across all loggers (`createBot.ts`, `input.ts`, `ai/index.ts`, `ai/gemini.ts`, `ai/groq.ts`, `dev.ts`).
- `src/config.ts` — added `/^[A-Za-z0-9_-]{1,256}$/` validation for `WEBHOOK_SECRET_TOKEN`.
- `src/storage/types.ts` & `src/storage/cartRepo.ts` — replaced numeric `category` with `department` + `emoji` (migrating legacy Redis items on read), added `version`-based Lua CAS (`mutateState`, up to 5 retries), moved active list message ID to separate `cart:{chatId}:listMsgId`, added single atomic `applyCartMutations`, switched multi-key writes to `redis.multi()`, guarded `restoreBackup` against non-empty lists (`reason: "not_empty"`), prefixed `freq`/`meta` keys with `i:` (storing `{ name, department, emoji }` in `meta`, transferring `freq` score on rename, trimming to top 100), enforced 80-item cap, and added `messageId` to `PickerSession`.
- `src/ai/types.ts`, `src/ai/prompt.ts`, `src/ai/gemini.ts`, `src/ai/groq.ts`, `src/ai/index.ts` — dynamic catalog department IDs + individual Unicode emojis, hardened Zod schema with defaults/coercion/caps and intent/recipe normalization, broad Gemini → Groq fallback on any non-`UnsupportedMediaError` failure for `audio`/`text`, 180s Redis cooldown (`ai:gemini:cooldown`) on Gemini timeout/`429`/`503`, and shared 22s overall deadline.
- `src/bot/ui/renderList.ts` & `src/bot/ui/renderPicker.ts` — removed pinning; implemented single auto-bumped bottom list (`bumpListMessage`), folder-based views (`v:home`, `v:d:<deptId>`, `v:done`), 40-char button label truncation, and 50-button done view cap.
- `src/bot/handlers/commands.ts` & `src/bot/handlers/callbacks.ts` — `try/finally` guaranteed `answerCallbackQuery`, stale list message replacement (`⏳ Этот список устарел — актуальный ниже.`), picker `messageId` verification, folder navigation + checkbox toggles (`t:<id>:<deptId|done>`), `a:freq`, `a:clean`, `a:clear`, and `a:undo`.
- `src/bot/handlers/input.ts` — added `message:photo` handling (JPEG up to ~1280px + optional caption), 60s voice duration cap, `sendChatAction("typing")` + `👀`/`👍`/`🤷` reactions, `allow_sending_without_reply: true` on replies, and end-to-end `intent === "recipe"` picker flow.
- `scripts/test-ai-text.ts` — updated 4-case AI test runner to validate catalog departments, individual emojis, and overrides (`лингвини` → `pasta_grains` + `🍝`), skipping direct Gemini calls when `ai:gemini:cooldown` is active.

### Commands Run & Verification Outputs
1. `npx tsc --noEmit`
   - Result: Exit code `0` (zero TypeScript errors).
2. Isolated live `cartRepo` v2 verification against Upstash Redis (temporary synthetic chat ID, all keys cleaned up in `finally`):
   - Result: **PASS** — verified legacy `1..6` migration, concurrent Lua CAS `toggleItem` calls (`version` incremented cleanly with no lost writes), atomic `applyCartMutations`, `i:`-prefixed `freq`/`meta` with numeric item name `"123"` + rename score transfer, `restoreBackup` non-empty guard, `listMsgId`, and `PickerSession.messageId`.
3. `npx tsx scripts/test-ai-text.ts`
   - **`GroqProvider` (`openai/gpt-oss-120b`):** **4/4 PASS** (avg latency **1,608 ms**), verifying bilingual preservation, synonym merging, Russian priority rename, checked item uncheck, catalog overrides (`Лингвини` → `pasta_grains`/`🍝`), and Olivier salad recipe with individual emojis.
   - **`GeminiProvider` (`gemini-3.5-flash`):** **3/4 PASS** (avg latency **4,785 ms**; `case-1` 4,103 ms, `case-2` 6,791 ms, `case-4` 3,461 ms; `case-3` hit the 8,003 ms timeout).
4. Live group chat verification via `npm run dev`:
   - User ran and confirmed live testing across voice (`gemini` + cooldown fallback and `groq` live OGG upload), department folders + checkboxes + `Частые` + `Undo`, photo-to-list, and recipe picker (`all good`).

---

## Stage 4: Vercel Deployment (Webhook) & Documentation (Code Ready — Awaiting Vercel Deploy)

### Created / Modified Files
- `src/bot/ui/renderList.ts` — updated `bumpListMessage` to send and persist the new list message ID first, then delete the previous message inside `try/catch` to minimize Telegram client scroll-jump.
- `src/ai/prompt.ts` — added explicit recipe-modification rule (honoring user exclusions and additions in `recipe.ingredients`).
- `api/webhook.ts` — Vercel Serverless Function (`export default { fetch }`) with:
  - `405 Method Not Allowed` (`Allow: POST`) for non-`POST` requests;
  - `crypto.timingSafeEqual` verification of `x-telegram-bot-api-secret-token` against `WEBHOOK_SECRET_TOKEN` (checking UTF-8 byte lengths first, returning `401` on mismatch);
  - safe JSON body parsing and `update_id` check (`400` on malformed JSON or invalid payload);
  - module-level cached `botInitPromise` calling `bot.init()` once per cold start (cleared on error for retryability) before `bot.handleUpdate(update)`;
  - `waitUntil(ensureBotInitialized().then(() => bot.handleUpdate(update)).catch(redactedLog))` returning HTTP `200` (`{ ok: true }`) immediately.
- `vercel.json` — configured `api/webhook.ts` with `maxDuration: 30` and `includeFiles: "config/catalog.json"`.
- `scripts/set-webhook.ts` & `package.json` — one-time webhook registration script (`npm run set-webhook -- --url=https://<project>.vercel.app`, or `WEBHOOK_URL`) configuring `${url}/api/webhook`, `secret_token`, and `allowed_updates: ["message", "callback_query"]`, followed by redacted `getWebhookInfo()` output.
- `README.md` — comprehensive English documentation covering features, Telegram group setup (including disabling Group Privacy Mode and supergroup `chat_id` migration), `config/catalog.json` customization, environment variables table, `AI_PROVIDER` switching, local development, and Vercel deployment steps.

### Commands Run & Verification Outputs
1. `npx tsc --noEmit`
   - Result: Exit code `0` (zero TypeScript errors).
2. Local `api/webhook.ts` smoke test (without registering any live Telegram webhook):
   - Result: **PASS** — verified `GET` → `405` (`Allow: POST`), missing secret → `401`, wrong-length secret → `401`, same-length wrong secret (`timingSafeEqual`) → `401`, malformed JSON → `400`, and missing `update_id` → `400`.
3. `git check-ignore -v .env`
   - Confirmed `.env` remains excluded by `.gitignore`.

### Next Steps (User Action Required)
1. Deploy repository on Vercel (Hobby plan) and configure all environment variables from `.env.example`.
2. Stop any local `npm run dev` instance.
3. Run `npm run set-webhook -- --url=https://<your-project>.vercel.app`.
4. Run final production verification in the Telegram group chat (voice, folder checkboxes, frequent items, recipe picker, and photo-to-list).

### Pre-Deploy Audit Fixes (Stage 3–4 Audit: 0 CRITICAL, 0 HIGH)
- **M1 (`vercel.json`, `README.md`):** Increased `api/webhook.ts` `maxDuration` from `30` to `60` seconds for headroom above file downloads and the 22s shared AI deadline.
- **M2 (`src/storage/cartRepo.ts`, `src/bot/ui/renderList.ts`):** Added atomic Redis Lua `swapActiveListMessageId(chatId, newMsgId)` using Telegram's monotonic `message_id` (`new > current` swaps & returns `current` for deletion; `new < current` keeps `current` & returns `new` so superseded concurrent sends clean themselves up; `new == current` or missing returns `null`). Verified live against Upstash Redis.
- **L1 (`src/ai/gemini.ts`):** Restricted the single internal `503` retry to `image` requests or fast failures (`< 2,000 ms`), so slow `503`s on `audio`/`text` hand off immediately to Groq.
- **L2 (`scripts/set-webhook.ts`):** Rejected URLs with query parameters or hash fragments (`parsed.search` / `parsed.hash`) and built the normalized base URL from `${parsed.origin}${parsed.pathname}`.
- **Verification:** `npx tsc --noEmit` (exit `0`), local `api/webhook.ts` smoke test (`PASS`: `405` / `401` / `400`), and live Redis `swapActiveListMessageId` test (`PASS`).

---

## Stage 4 Production Verification & v2.1 Update (Folder-Based Frequent Picker & TS2688 Fix)

### Live Production Verification
- Production Vercel webhook deployment verified live by the user in the family Telegram group chat.
- Vercel runtime logs confirmed automatic Gemini → Groq fallback works as designed on voice/text requests.

### v2.1 Created / Modified Files
- `src/storage/types.ts` & `src/storage/cartRepo.ts` — added optional `activeDepartment?: string | null` to `PickerSession` (persisted on read/write) and raised `getFrequentItems` default/caller limit to `50` (fetching up to `FREQ_MAX_ENTRIES = 100` before excluding active unchecked items).
- `src/bot/ui/renderPicker.ts` — switched picker messages to `parse_mode: "HTML"` with strict HTML escaping and distinct `<blockquote>` headers:
  - `mode === "frequent"` folders view (`🔷 <deptEmoji> <deptName> (<total>[ • 🟢<selected>])` → `pf:d:<deptId>`) and department view (`➕`/`🟢` item toggles → `p:<index>`, `[⬅️ К отделам базы]` → `pf:home`, `[🟢 Добавить в список (N)]` → `p:apply`, `[❌ Закрыть базу]` → `p:cancel`);
  - `mode === "recipe"` flat list styled with `<blockquote><b>🍳 РЕЦЕПТ: ...</b>...</blockquote>`.
- `src/bot/handlers/callbacks.ts` & `src/bot/handlers/input.ts` — added `pf:home` and `pf:d:<deptId>` handling (bound to `session.messageId`), preserved `activeDepartment` on `p:<idx>` toggles, updated `a:freq` to load 50 items, and passed `parse_mode: "HTML"` when sending/editing picker messages. Photo handling was left untouched.
- `tsconfig.json` — removed explicit `"types": ["node"]` to eliminate `TS2688: Cannot find type definition file for 'node'` during Vercel builds while preserving full `@types/node` typechecking locally.
- `SPEC.md` & `README.md` — documented the v2.1 folder-based Frequent Items picker.

### Verification Outputs
1. `npx tsc --noEmit` — Exit code `0` (zero errors).
2. Local `api/webhook.ts` smoke test — **PASS** (`405` / `401` / `400`).
3. `renderPicker` unit test — **PASS** (HTML escaping, `<blockquote>` headers, `pf:d:<deptId>` / `pf:home` / `p:<idx>` callbacks all <= 25 bytes, button labels <= 40 chars).
4. `git check-ignore -v .env` — Confirmed `.env` remains excluded by `.gitignore`.
