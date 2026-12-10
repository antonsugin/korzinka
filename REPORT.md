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
