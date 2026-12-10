# AGENTS.md — Engineering Rules for `korzinka`

You are the implementation engineer. Architecture and milestones are approved by the user together with an external architect. Your job is to implement `SPEC.md` strictly stage by stage according to `TASKS.md`.

## 1. Language Policy
- Write all code, comments, identifiers, logs, documentation, git commit messages, and `REPORT.md` entries strictly in **English**.
- Communicate with the user in **English**.
- Russian text is permitted **only** in Telegram user-facing UI strings defined in `SPEC.md` and in bilingual test/prompt examples (e.g., `"помидоры"`, `"томаты"`).

## 2. Security (CRITICAL — PUBLIC Repository)
- NEVER commit `.env` or hardcode real API keys, tokens, or `chat_id` values in source code, scripts, `SPEC.md`, or `REPORT.md`.
- NEVER log or print secret values (`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `UPSTASH_REDIS_REST_TOKEN`, `WEBHOOK_SECRET_TOKEN`) to stdout/stderr.
- Before any git operation, verify that `.env` remains ignored by `.gitignore`.

## 3. Strict Stack Constraints
- Language: TypeScript (`strict: true`, ESM `"type": "module"`), Node.js 20+.
- Allowed core packages: `grammy`, `@upstash/redis`, `@google/genai`, `@vercel/functions`, `zod`, `dotenv`, `tsx`.
- FORBIDDEN packages: `ffmpeg`, `fluent-ffmpeg`, SQL/ORMs (`prisma`, `drizzle`, `sqlite3`, `better-sqlite3`), Express/Fastify.
- For Gemini, use ONLY the official native `@google/genai` SDK (do NOT use OpenAI-compatible endpoints, as newer `AQ.` API keys require the native API).
- Do not invent features outside `SPEC.md` (no web dashboards, complex permission systems, reminders, or weight/unit math).

## 4. Workflow Rules
- Execute **STRICTLY ONE stage** from `TASKS.md` at a time. Never start the next stage without explicit user approval.
- Before finishing any stage containing TypeScript code, run `npx tsc --noEmit` and fix all type errors.
- At the end of each stage, append a concise structured report (in English) to `REPORT.md` covering:
  - Stage number and title;
  - Created/modified files;
  - Commands run and actual verification outputs (with zero secrets);
  - Any deviations, API errors, or open questions for the architect.
- If a live API test in Stage 0 reveals an incompatibility (e.g., model name 404 or Telegram OGG/Opus rejection), do NOT silently invent a workaround. Record the exact error in `REPORT.md` and stop for an architectural decision.