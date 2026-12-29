# Telegram bot management

Cloud Mail can forward new mail to Telegram and, optionally, manage the admin
account's addresses from the same bot.

## Setup

1. In **System settings → Email push → Telegram bot**, save the bot token and
   the allowed chat ID(s).
2. Choose a long random webhook secret and save it in the
   **Telegram webhook secret** field. Do not reuse the bot token.
3. Register the webhook with Telegram, replacing the domain and secret:

```bash
curl "https://api.telegram.org/bot<bot-token>/setWebhook" \
  -d "url=https://mail.example.com/api/telegram/webhook" \
  -d "secret_token=<webhook-secret>"
```

Commands are accepted only when the webhook secret matches and the chat ID is
in the allowed list. They operate on the admin account configured with the
`admin` environment variable.

## Commands

- `/help` — show commands
- `/new [domain]` — create a random address, optionally on a configured domain
- `/list` — list up to 100 addresses
- `/delete email@example.com` — delete an address (the main admin address is protected)
- `/recent [count]` — show recent received emails (maximum 20)
- `/codes [count]` — show recent emails containing verification codes (maximum 20)

The existing new-mail forwarding and verification-code copy button continue to
work independently of the webhook.
