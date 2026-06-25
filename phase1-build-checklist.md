# Otto — Phase 1 Build Checklist

**Goal of Phase 1:** a read-only assistant. Otto can be talked to, understands plain
language, reads the calendar, answers questions, and sends reminders — but it can't yet
change anything. Lowest risk, fastest path to a working demo.

---

## Stage 0 — Prove the pipe (the echo bot)

- [ ] Create a Meta developer account and a **Business**-type app
- [ ] Add the **WhatsApp** product; note your test **Phone Number ID** and **WABA ID**
- [ ] **Start business verification now** — it can take several business days; do it in parallel
- [ ] Run the echo bot locally, expose it with ngrok, register the webhook
- [ ] Subscribe to the `messages` webhook field
- [ ] Send a message from your phone and get an echo back ✅ *(milestone reached)*

## Stage 1 — Add the brain (Claude API)

- [ ] Get a Claude API key and run a standalone "hello world" completion
- [ ] Write a prompt that turns a message into **structured JSON** (intent, dates, people, task)
- [ ] Use **tool use / function calling** so outputs are reliable, not free-form text
- [ ] Replace the echo logic with: message → Claude → natural-language reply
- [ ] Handle the "I didn't understand that" case gracefully

## Stage 2 — Identity & data

- [ ] Stand up a database (Postgres, or SQLite to start)
- [ ] **Users** table keyed on WhatsApp number → internal user ID, name, role, time zone
- [ ] Build the **onboarding flow**: a new number gets asked for name + time zone
- [ ] Add a lightweight verification step for new numbers
- [ ] Store all timestamps in **UTC**; convert to the user's zone only on display/send
- [ ] Enforce access at the query level (a user only sees their own + permitted shared data)

## Stage 3 — Calendar (read-only)

- [ ] Set up OAuth for **Google Calendar** (and/or Microsoft Graph for Outlook)
- [ ] Connect one test account end-to-end
- [ ] Answer queries: "What's on Monday?", "Am I free at 2?", "Who's out today?"
- [ ] Keep it read-only — no creating or editing events yet

## Stage 4 — Proactive reminders

- [ ] Add a scheduler (cron job or a queue) that runs on a timer
- [ ] Fire reminders at the right **local time** for each user
- [ ] Draft reminder message **templates** and submit them for Meta approval
- [ ] Test: "meeting in 30 min", "task due today" arrive correctly

## Stage 5 — Privacy & hardening (do alongside, not last)

- [ ] Keep all secrets in environment variables / a secrets manager — never in code
- [ ] Encrypt data at rest; confirm TLS in transit (the API enforces it)
- [ ] Define a data **retention policy** for old tasks/meetings
- [ ] Swap the temporary token for a long-lived **System User token**
- [ ] Decide hosting + data residency

---

## Definition of done (Phase 1)

A real user can onboard over WhatsApp, ask about their schedule in plain language and
get correct answers, and receive a timely reminder in their own time zone — with Otto
never altering any data. Once that's solid and trusted, move to **Phase 2 (write actions)**.

## Decisions to lock before you start

1. First calendar provider — Google, Microsoft, or both
2. Direct Meta Cloud API vs. a Business Solution Provider (e.g. Twilio)
3. Hosting + data residency
4. The exact reminder templates to submit for approval
