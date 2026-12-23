# VocabText

Learn a language by answering one WhatsApp message a day. WhatsApp-only vocabulary learning (words, phrases, and slang) with real spaced repetition (FSRS), a short daily chat of one-word turns (due reviews first; new words are introduced as a free guess and recalled once before the chat ends — testing effect + pretesting effect), LLM-generated example sentences in the feedback, lenient LLM grading of text or voice-note replies, a website placement test, and an adaptive send cadence.

## How it works

1. User signs up on the landing page: pick a language (10 supported — Hebrew, Spanish, French, German, Italian, Portuguese, Japanese, Korean, Mandarin, Russian), enter a phone number, verify via a WhatsApp code.
2. A quick placement quiz on the website: up to 10 multiple-choice questions, one at a time (pick the English meaning of items sampled across the frequency list, or skip if brand new). It sets the level (beginner/intermediate/advanced) and marks known items as already-learned cards so lessons never reteach them.
3. Every morning (default 8am local) they get one WhatsApp question, and each reply gets feedback plus the next question. A lesson covers **two words, plus one for every five days of streak, up to four**. Due items come first as fill-in-the-blank scenes; new items (a curated mix of high-frequency words, everyday phrases, and common slang) fill whatever is left as a free guess: the word is shown (transliteration on its own line for non-Latin scripts) and the learner guesses its meaning in a word. Wrong guesses are the point — pretesting makes the reveal stick. Each new word is asked once more (`And how do you say "water"?`) before the chat ends.
4. They reply by text **or voice note** (transcribed with Whisper, then graded the same way) with just a word or the missing blank; an LLM grades leniently (typos/accents/transliterations/synonyms OK, grammar never graded), FSRS reschedules each review, and the reply is the study material: a ✓/✗, the word + transliteration, and for new items the meaning plus an example sentence, followed by a simple generated picture of the concept (WhatsApp image message, captioned with the word) for visual learners — sent at the reveal, not with the question, so it can't give away the guess. The guess itself is never rated: a new item becomes a real card at its recall (FSRS `Good` if recalled, `Again` if not) and comes back the next day. Every rated review is also kept in `ReviewLog` (rating, first try or after a hint, state before, interval produced). WhatsApp keeps the thread, so yesterday's chat sits right above today's.
5. Cadence rules:
   - One morning message per day to start.
   - A second (afternoon) message unlocks only after a 4+ day reply streak.
   - Never double-texts: no new quiz while one is unanswered (waits until next morning).
   - Reviews before new words: due reviews take the lesson's turns first, so new words pause on their own when enough reviews are due.
   - The streak counts one per local day with a reply, and a single missed day doesn't break it.
   - 24h window reminder: if a learner hasn't replied within WhatsApp's 24h service window, the morning tick sends a short approved reminder template (`WHATSAPP_REMINDER_TEMPLATE`) instead of a blocked free-form message; replying opens the window and immediately delivers that day's lesson.
   - Weekly, an LLM reviews reply timing and adjusts send hour / frequency, **and** reviews quiz performance to pick next week's new words/phrases/slang (stored as a per-user queue) instead of pure frequency order.

## Stack

- Next.js (App Router) + Tailwind — landing page, placement test, API routes
- Prisma + Postgres (Neon via Vercel Marketplace in prod; any Postgres locally, e.g. `docker run -e POSTGRES_PASSWORD=pg -p 5432:5432 postgres:16`)
- Meta WhatsApp Cloud API — outbound messages (`src/lib/whatsapp.ts`) + inbound webhook (`/api/whatsapp/webhook`) with verify-token handshake and X-Hub-Signature-256 validation
- OpenAI — sentence generation, grading, weekly word picking, cadence optimization, Whisper transcription
- ts-fsrs — spaced-repetition scheduling
- Hourly cron (`/api/cron/tick`, wired for Vercel Cron in `vercel.json`)

## Setup

```bash
npm install
cp .env.example .env   # fill in keys (DATABASE_URL must point at a Postgres DB)
npx prisma migrate dev
npx tsx prisma/seed.ts # seed all 10 language lists
npm run dev
```

### WhatsApp Cloud API setup

1. Create a Meta app at developers.facebook.com with the WhatsApp product; grab the access token, phone number ID, and app secret into `.env`.
2. Configure the webhook: callback URL `https://<host>/api/whatsapp/webhook`, verify token = your `WHATSAPP_VERIFY_TOKEN`, subscribe to the `messages` field.
3. In dev, use ngrok for the callback URL and the temporary access token + test number Meta provides.

### Production notes

- Business-initiated sends outside the 24h reply window require an approved WhatsApp message template (Meta business verification needed). The daily lesson will need a template once users stop replying within 24h; user-initiated replies keep the window open.
- Pricing is per delivered message by category (utility / marketing / authentication / service); the old free service-conversation tier is gone and service messages become chargeable Oct 1, 2026 — see [docs/going-live.md](docs/going-live.md) §3.
- Deploy: Vercel project linked to this repo with a Neon Postgres store attached (injects `DATABASE_URL` / `DATABASE_URL_UNPOOLED`); `vercel.json` runs `prisma migrate deploy` and the idempotent word-list seed during build, so edits to `src/lib/words.ts` ship on the next deploy. Set `OPENAI_API_KEY`, `WHATSAPP_*`, `CRON_SECRET` as project env vars. Deployment protection must be off so Meta can reach the webhook.

### Launch checklist (Meta Live mode)

- Legal pages ship at `/privacy`, `/terms`, and `/data-deletion` (linked from every page's footer) — Meta requires the privacy policy and data-deletion URLs in the app settings before Live mode. Before publishing, set `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_CONTACT_EMAIL`, and `NEXT_PUBLIC_LEGAL_ENTITY` (see `.env.example`) so the policy names the right domain, contact, and legal entity, and review the wording in `src/app/(legal)/`.
- Share metadata (Open Graph / Twitter card, generated `/opengraph-image`, icons, `robots.txt`, `sitemap.xml`) is driven by `src/lib/site.ts`.
- Users opt out by replying `STOP` (and back in with `START`); deletion requests are handled by email per `/data-deletion`.

### Going live

Moving from the Meta test number to a real production WhatsApp Business number (phone number, business verification, billing, utility template for the daily quiz, permanent token, webhook, Live mode): follow [docs/going-live.md](docs/going-live.md) step by step.
