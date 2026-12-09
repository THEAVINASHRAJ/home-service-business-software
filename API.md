# Connecting other apps (API and webhooks)

This app can talk to other software in the two standard ways:

| Direction | How | Example |
|---|---|---|
| **Other app → this app** | REST API with an API key | A website form adds a lead |
| **This app → other app** | Webhooks (a message sent the moment something happens) | A paid invoice adds a row to Google Sheets |

It works with Zapier, Make, n8n, Pipedream, or your own code. Everything is set up in **Settings → Integrations**.

> The other app must be able to reach this one. If the app only runs on your own computer, other apps on the
> internet cannot call it. Webhooks going *out* still work from a local computer.

## 1. Quick start with Zapier (no code)

**Send events to Zapier**

1. In Zapier, create a Zap. Trigger: **Webhooks by Zapier → Catch Hook**. Copy the address Zapier gives you.
2. In this app: Settings → Integrations → **New webhook**. Paste the address. Leave "Send everything" ticked, or pick events.
3. Press **Send test**. Zapier shows the test message. Finish the Zap (for example: add a row to a sheet, send a Slack message).

**Let Zapier add leads or customers**

1. Settings → Integrations → **New key** → "Read and write". Copy the key (it is shown once).
2. In Zapier, action: **Webhooks by Zapier → POST**.
   - URL: `https://YOUR-ADDRESS/api/v1/leads`
   - Payload type: `json`
   - Data: `name`, `phone`, `email`, `service`, `message`
   - Headers: `Authorization` = `Bearer YOUR_KEY`

Make and n8n work the same way with their "Webhook" and "HTTP request" blocks.

## 2. API basics

- Address: `https://YOUR-ADDRESS/api/v1`
- Sign in with a key on every request: `Authorization: Bearer YOUR_KEY` (or the header `X-API-Key`)
- Data is JSON. Times are UTC, like `2026-01-31T14:05:00Z`.
- Keys are **Read only** or **Read and write**.
- Limit: 120 requests a minute for each key. Over that the answer is `429`.
- Errors look like `{"error": "what went wrong"}` with the usual codes: `400` bad input, `401` bad key, `403` key may not do this, `404` not found.

```bash
curl https://YOUR-ADDRESS/api/v1/me -H "Authorization: Bearer YOUR_KEY"
```

### Lists

Every list answers in the same shape, newest first:

```json
{ "data": [ ... ], "page": 1, "limit": 50, "has_more": true }
```

Options for every list: `limit` (1 to 100), `page`, `created_since`, `created_before` (dates).

### Addresses

| Method | Address | What it does | Extra filters |
|---|---|---|---|
| GET | `/me` | Checks the key. Returns the business name. | |
| GET | `/customers` | List customers | `search` (name, phone or email) |
| GET | `/customers/:id` | One customer | |
| POST | `/customers` | Add a customer. If the phone or email is already here, returns that customer instead (`is_new: false`). | |
| GET | `/leads` | List leads | `status` |
| GET | `/leads/:id` | One lead | |
| POST | `/leads` | Add a lead | |
| GET | `/jobs` | List jobs | `status`, `date`, `customer_id` |
| GET | `/jobs/:id` | One job | |
| GET | `/estimates` | List estimates | `status`, `customer_id`, `job_id` |
| GET | `/estimates/:id` | One estimate, with its lines and customer link | |
| GET | `/invoices` | List invoices | `status`, `customer_id`, `job_id` |
| GET | `/invoices/:id` | One invoice, with its lines, balance and pay link | |
| GET | `/payments` | List payments and refunds | `invoice_id`, `customer_id` |
| GET | `/events` | The list of events | |
| GET | `/events/:event/sample` | A sample message for one event | |
| GET | `/webhooks` | List webhooks | |
| POST | `/webhooks` | Add a webhook: `{"url": "...", "events": ["invoice.paid"]}` | |
| DELETE | `/webhooks/:id` | Remove a webhook | |

POST needs a "Read and write" key.

**Add a lead**

```bash
curl -X POST https://YOUR-ADDRESS/api/v1/leads \
  -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Dana Lee","phone":"+15125550100","service":"AC repair","message":"Not cooling","source":"web"}'
```

Fields: `name` or `phone` (one is required), `email`, `address`, `city`, `zip`, `service`, `message`,
`source` (`whatsapp`, `phone`, `web`, `referral`, `google`, `facebook`, `walk-in`, `other`).

**Add a customer**

Fields: `name` (required), `phone`, `phone2`, `email`, `company`, `type` (`residential` or `commercial`),
`address`, `city`, `state`, `zip`, `billing_address`, `tags` (list), `notes`.

## 3. Webhooks

When something happens, the app sends a POST with JSON to each address you added, usually within two seconds.

```json
{
  "id": "evt_d7aac4c294cc453f55e3bff8",
  "event": "invoice.paid",
  "created": "2026-01-31T14:05:00.000Z",
  "previous_status": "open",
  "data": { "id": 23, "type": "invoice", "status": "paid", "total": 250, "paid": 250, "customer": { "id": 5, "name": "Dana Lee" } }
}
```

`data` has the same shape as the API gives for that kind of record. `previous_status` is only there for status changes.

### Events

| Event | When |
|---|---|
| `lead.created` | A new lead arrives (WhatsApp, web form, phone or another app) |
| `lead.won` / `lead.lost` | A lead becomes a customer, or is marked lost |
| `customer.created` | A customer is added |
| `job.created` | A job is booked |
| `job.status_changed` | A job moves to any new status |
| `job.completed` / `job.cancelled` | A job is finished, or cancelled |
| `estimate.created` / `estimate.sent` | An estimate is written, or sent |
| `estimate.approved` / `estimate.declined` | The customer answers an estimate |
| `invoice.created` | An invoice is made |
| `invoice.paid` | An invoice is paid in full |
| `invoice.refunded` / `invoice.voided` | An invoice is refunded in full, or cancelled |
| `payment.received` | Any payment is recorded (card, Tap to Pay, bank, cash, check) |
| `payment.refunded` | A refund is recorded |

Events are sent for everything, whoever did it: staff in the app, a customer on a link, or the payment sync.

### Delivery rules

- Answer with any `2xx` code within 10 seconds. Anything else counts as failed.
- A failed message is sent again after 30 seconds and after 5 minutes (3 tries in all).
- After 15 lost messages in a row the webhook is paused. Turn it back on in Settings → Integrations.
- Answer `410` to remove the webhook (Zapier does this when a Zap is switched off).
- The same event can arrive twice in rare cases. Use `id` to ignore repeats.
- Retries are kept in memory, so messages waiting for a retry are lost if the app restarts.
- Settings → Integrations shows the last 25 deliveries and their results.

### Checking that a message is real (optional)

Each webhook has its own signing secret, shown once when you add it. Every message carries these headers:

| Header | Value |
|---|---|
| `X-Webhook-Signature` | `sha256=` + HMAC-SHA256 of the raw body, using the secret, in hex |
| `X-Webhook-Event` | the event name |
| `X-Webhook-Id` | the event id |
| `X-Webhook-Attempt` | 1, 2 or 3 |

```js
const crypto = require('crypto');
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-webhook-signature']));
```

## 4. Not included yet

- Creating jobs, estimates and invoices through the API (reading them works).
- Changing or deleting records through the API.
- A listed Zapier app. Today you use Zapier's own "Webhooks" blocks, which need a paid Zapier plan.
