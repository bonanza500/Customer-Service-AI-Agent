# Otto — WhatsApp Echo Bot (Phase 0)

The smallest possible milestone: a WhatsApp message comes **in** through a webhook,
and a reply goes back **out** through the Cloud API. Get this round-tripping and the
hardest plumbing of the whole project is done.

## What's here

| File | Purpose |
|------|---------|
| `index.js` | The whole bot: webhook verification, message receiving, reply sending |
| `package.json` | Dependencies (express, dotenv) and start scripts |
| `.env.example` | The secrets/config you need to fill in |

## Prerequisites

- **Node.js 18+** (the code uses the built-in global `fetch`)
- A **Meta developer account** with a Business app that has the WhatsApp product added
- **ngrok** (or any way to expose your local server with a public HTTPS URL)

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy the env template and fill in your values:
   ```bash
   cp .env.example .env
   ```
   - `WHATSAPP_TOKEN` and `PHONE_NUMBER_ID` come from
     **Meta App Dashboard → WhatsApp → API Setup**.
   - `VERIFY_TOKEN` is any random string you invent (you'll paste the same one
     into the dashboard in step 5).
3. Start the server:
   ```bash
   npm start
   ```
4. In another terminal, expose it publicly:
   ```bash
   ngrok http 3000
   ```
   Copy the `https://...` URL ngrok prints.
5. In the Meta dashboard, go to **WhatsApp → Configuration → Webhook**, click **Edit**, and set:
   - **Callback URL:** `https://YOUR-NGROK-URL/webhook`
   - **Verify token:** the exact `VERIFY_TOKEN` from your `.env`

   Save. You should see `Webhook verified by Meta` in your server logs.
6. Still in webhook config, **subscribe to the `messages` field**.
7. From WhatsApp on your phone (a number you've added as a test recipient in API Setup),
   message your test number. The bot replies: `You said: "..."`.

## Common gotchas

- **Token expired:** the test token from API Setup lasts ~24h. Regenerate it, or set up
  a long-lived System User token for anything beyond a quick test.
- **No reply, but logs show the message:** check the access token and that
  `PHONE_NUMBER_ID` is the **ID**, not the phone number.
- **Webhook won't verify:** the verify token in `.env` must match the dashboard exactly.
- **Graph API version:** Meta updates it periodically. If sends start failing, bump
  `GRAPH_API_VERSION` in `index.js` to the current version from the docs.

## Where Otto grows next

Everything plugs into two functions in `index.js`:

- `handleIncomingMessage()` — today it echoes. Replace its body with a call to the
  Claude API to detect intent, then read/write your database and calendar.
- `sendWhatsAppMessage()` — reused as-is to send Otto's replies and (later) reminders.

> Remember: outside the 24-hour window after a user's last message, outbound messages
> must use pre-approved **templates**. Plan reminder copy as templates early.
