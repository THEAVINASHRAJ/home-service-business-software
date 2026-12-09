# Home Service Business Software (free and open source)

**Free field service management software for home service businesses** — HVAC, plumbing, electrical, cleaning, handyman, landscaping, pest control, appliance repair and more.

Run your whole business from one place: **leads, estimates, scheduling, jobs, invoices, payments, customers and reports.** It is your own software, on your own computer or server. **No monthly subscription. No per-user fee.** Card payments are taken through [ScanPay](https://goscanpay.com).

> If you pay every month for software like Jobber, Housecall Pro or ServiceTitan and you want to stop, this is for you.

![Home screen: new leads, jobs today, unpaid invoices and money collected](screenshots/home.jpg)

## See it

| Schedule and dispatch | Leads board |
|---|---|
| ![Each technician's day, side by side](screenshots/schedule.jpg) | ![Leads from WhatsApp, phone and web, by stage](screenshots/leads.jpg) |

| Customer profile | Invoice with one-click Collect |
|---|---|
| ![A customer's details, jobs, invoices and payments](screenshots/customer.jpg) | ![An invoice with Collect and Send buttons](screenshots/invoice.jpg) |

| Team access control | On a phone |
|---|---|
| ![Choose a role, then tick what each person can open](screenshots/team-access.jpg) | <img src="screenshots/phone-schedule.jpg" alt="The schedule on a phone" width="49%"> <img src="screenshots/phone-invoices.jpg" alt="Invoices on a phone" width="49%"> |

All screenshots show the demo company that comes with the app.

---

## Contents

1. [What you get](#what-you-get)
2. [Why own your software](#why-own-your-software)
3. [Set it up in 5 steps](#set-it-up-in-5-steps) (about 10 minutes, no coding)
4. [How to use it, day to day](#how-to-use-it-day-to-day)
5. [Take card payments with ScanPay](#take-card-payments-with-scanpay)
6. [How payments work](#how-payments-work)
7. [Use it on phones and send links to customers](#use-it-on-phones-and-send-links-to-customers)
8. [Connect other apps](#connect-other-apps) (Zapier, Make, your website)
9. [Keep your data safe](#keep-your-data-safe)
10. [If something goes wrong](#if-something-goes-wrong)
11. [For developers](#for-developers)

---

## What you get

| Part | What it does for you |
|---|---|
| **Leads** | Every enquiry in one board: WhatsApp, phone calls, your website form. Assign them, set follow-up dates, reply on WhatsApp. |
| **Estimates** | Build a quote from your price book. The customer opens a link, picks optional add-ons, signs and approves on their phone. |
| **Schedule** | See each technician's day. Give a job a date, a time and a person. Repeat visits for maintenance plans. |
| **Jobs** | Checklist, before and after photos, notes and a customer signature, all from the technician's phone. |
| **Invoices** | Turn an approved estimate into an invoice with one click. Send it by WhatsApp, text or email. |
| **Payments** | Card, Apple Pay, Google Pay, bank transfer, Tap to Pay on a phone, QR code, pay link, cash and check. Every payment is tied to its invoice, job and customer. |
| **Customers** | A profile for each customer: contact details, several addresses, tags, notes and their full history. |
| **Price book** | Your standard services and parts, so everyone quotes the same price. Shows your margin. |
| **Team** | Add your staff. Choose a role, then tick exactly what each person is allowed to open. |
| **Integrations** | Connect Zapier, Make, n8n or your own website with API keys and webhooks. |
| **Reports** | Money collected, profit, where leads come from, technician performance, who still owes you. |

It works on a computer and on a phone.

---

## Why own your software

- **You stop paying rent.** Most field service software charges every month, often per user. This costs nothing to use.
- **Your data stays with you.** Customers, jobs and payments are in one file on your own computer or server.
- **You can change it.** The code is open. You, or anyone you hire, can add what your business needs.
- **Payments stay low cost.** You only pay ScanPay's fee when a customer pays by card. See [ScanPay's pricing](https://goscanpay.com) for current rates.

---

## Set it up in 5 steps

You do not need to know how to code. You need a Mac or Windows computer and about 10 minutes.

### Step 1. Install Node.js (one time)

Node.js is a free program that runs this app.

1. Go to **https://nodejs.org**
2. Click the big green **LTS** download button.
3. Open the file you downloaded and keep clicking **Next / Continue** until it finishes.

### Step 2. Download this software

1. At the top of this page, click the green **Code** button.
2. Click **Download ZIP**.
3. Find the ZIP file in your Downloads folder and double-click it to unzip it.
4. You now have a folder. Move it somewhere you will find it again, for example your Documents folder.

### Step 3. Start it

Open the folder and:

- **On a Mac:** double-click **`start.command`**
  The first time, your Mac may refuse because the file was downloaded. Right-click the file, choose **Open**, then click **Open** again.
  If it still will not open: open the **Terminal** app (press **Cmd + Space**, type `Terminal`, press Enter), type `sh` and a space, drag the `start.command` file into the Terminal window, and press **Enter**.
- **On Windows:** double-click **`start.bat`**

A black window opens and your browser opens the app by itself.
**Leave the black window open** while you use the app. Close it when you want to stop the app.

### Step 4. Sign in

If your browser did not open, type this in the address bar: **http://localhost:3000**

The app starts with a demo company so you can look around. Sign in with:

- **Email:** `owner@demo.local`
- **Password:** `HomeDemo#2026`

The other demo logins (office and two technicians) are listed in [`LOGIN_DETAILS.txt`](LOGIN_DETAILS.txt).

### Step 5. Make it yours

1. Click **Settings** and type your business name and phone number.
2. Click **Team**, open each person, and **set a new password**. Add your real staff.
3. Click **Price book** and put in your own services and prices.

That is it. You are running your own software.

> **Want to start empty, without the demo company?**
> Before you start the app for the first time: copy the file `.env.example`, name the copy `.env`, open it with Notepad or TextEdit, and add a line that says `DEMO=0`. The app then creates one owner login and writes the password in a file called `FIRST_LOGIN.txt`.

---

## How to use it, day to day

This is the path one job takes, from the first message to the money in your bank.

1. **A lead comes in.** Click **+ New** → **Lead**. Type the name, phone and what they need.
2. **Assign it.** Open the lead and choose who will handle it.
3. **Send an estimate.** In the lead, click **+ Estimate**. Pick items from your price book, then click **Send to customer**.
4. **The customer approves.** They open the link on their phone, sign, and tap Approve. A job is created for you.
5. **Schedule the job.** Open the job, click **Edit / assign**, and choose a date, a time and a technician.
6. **Do the work.** The technician opens the job on their phone, ticks the checklist, adds photos, and gets the customer's signature.
7. **Send the invoice.** In the job, click **+ Invoice** (or **Make invoice** on the estimate).
8. **Get paid.** Click **Collect**. The customer taps their card, scans a QR code, or pays from a link. Cash and checks are one tap.
9. **Check your numbers.** Click **Reports** to see what you collected and what is still owed.

Two handy shortcuts:

- **Search anything:** press **Cmd + K** on a Mac or **Ctrl + K** on Windows.
- **Create anything:** the **+ New** button (the round **+** button on a phone).

The full guide, written in plain words, is in [`HOW_TO_USE.txt`](HOW_TO_USE.txt).

---

## Take card payments with ScanPay

The app works without ScanPay, using cash, check and bank transfer only. To take cards, connect ScanPay. You do this once.

1. **Get a ScanPay account and an API token.** Ask ScanPay at **support@goscanpay.com**. A token is a long secret code that lets this app talk to your ScanPay account.
2. In the app folder, **copy the file `.env.example` and name the copy `.env`**.
   (On a Mac, files that start with a dot are hidden. Press **Cmd + Shift + .** in Finder to show them.)
3. **Open `.env`** with Notepad (Windows) or TextEdit (Mac).
4. Find the line `SCANPAY_TOKEN=` and **paste your token right after the `=` sign**.
5. For real money, change the line `SCANPAY_HOST=` to `https://api.scanpay.tech`. Leave it as it is while you are only testing.
6. **Save the file. Close the black window and start the app again.**
7. In the app, open **Settings → Payments**. It should say **Connected**.

**Never share your `.env` file or post it online.** It holds your secret token.

---

## How payments work

1. **You create the invoice in the app.** It is linked to the customer and the job. Nothing is sent to ScanPay yet.
2. **You press Collect or Send invoice.** The app creates the same invoice in ScanPay and gets back a secure pay link.
3. **The customer pays in one of three ways:**
   - **Pay link** — sent by WhatsApp, text or email. They pay with card, Apple Pay, Google Pay or bank transfer.
   - **QR code** — the technician shows it on their phone. The customer scans it and pays on their own phone.
   - **Tap to Pay** — a technician who has the ScanPay app lets the customer tap their card on the technician's phone. No card reader needed.
4. **ScanPay tells the app the moment it is paid.** The invoice is marked paid, against the right job and customer.
5. **Cash, check or bank transfer** are recorded in the app with one tap.

Also good to know:

- **Refunds** are started from the Payments screen. ScanPay sends the money back.
- **Cancelling** an unpaid invoice in the app also cancels it in ScanPay, so an old link cannot be paid by mistake.
- **Sync:** anything your team does directly in the ScanPay app is copied into this app every 15 minutes. Nothing is duplicated.
- **Card numbers never touch this app.** ScanPay runs the secure checkout. The app only saves the result: amount, method and the last four digits.

More detail, with 64 worked examples: [`SCANPAY_SYNC_AND_USE_CASES.txt`](SCANPAY_SYNC_AND_USE_CASES.txt).

---

## Use it on phones and send links to customers

The address `localhost` only works on the computer that runs the app. For your technicians' phones, and for customers to open estimate and pay links, the app needs a public web address.

1. Put the folder on a small online server. Any hosting company that can run **Node.js** will do. Ask for **HTTPS** (the padlock in the browser).
2. In the `.env` file, set `BASE_URL=` to your web address, for example `https://app.yourbusiness.com`
3. In ScanPay, under **Integrations**, add the webhook address shown in **Settings → Payments**. This makes payments appear in the app within seconds.
4. Restart the app.

If this part feels too technical, any web developer can do it for you in under an hour. Show them this page.

---

## Connect other apps

The app can talk to other software, so you do not have to copy things by hand. Open **Settings → Integrations**.

- **Webhooks** tell another app the moment something happens here: a new lead, a finished job, a paid invoice, a refund.
  Example: every paid invoice adds a row to a Google Sheet.
- **API keys** let another app look things up here, or add leads and customers.
  Example: your website's contact form adds a lead.

With Zapier, use the "Webhooks by Zapier" blocks: paste Zapier's address into **New webhook**, press **Send test**, done.
Each webhook is signed, retried if it fails, and listed under "Recent deliveries" so you can see what was sent.

The full list of addresses, fields and events is in [API.md](API.md).

---

## Keep your data safe

- All your data is in one file in the app folder called **`data.db`**. Job photos are in the **`uploads`** folder.
- **Copy both to a safe place regularly**, for example a USB drive or cloud storage. That is your backup.
- Change the demo passwords before real use.
- Do not share the `.env` file.

---

## If something goes wrong

| What you see | What to do |
|---|---|
| "Node.js is not installed" | Do Step 1 again, then restart your computer. |
| The Mac will not open `start.command` | Right-click the file → **Open** → **Open**. |
| The browser says the page cannot be reached | The black window must stay open. Start the app again and go to http://localhost:3000 |
| "Port 3000 is already in use" | The app is already running in another window. Close that one, or use it. |
| I forgot a password | Sign in as the owner, open **Team**, open the person, and type a new password. |
| ScanPay says "Not connected" | Check the token in `.env` has no spaces, save the file, and restart the app. |
| A payment is not showing | Open the invoice and click **Check payment**, or go to **Settings → ScanPay sync → Sync now**. |

Found a bug or have an idea? Open an **Issue** on this page.

---

## For developers

- **Stack:** Node.js 22.5+ with **zero dependencies**. Built-in `node:sqlite`, plain `http`, cookie sessions, scrypt password hashing. No build step.
- **Run:** `node server.js`

| File | What it is |
|---|---|
| `server.js` | The whole backend: database, API, ScanPay and WhatsApp webhooks |
| `public/index.html` | The staff app (single page, hash routes) |
| `public/customer.html` | Customer pages: approve estimate, pay invoice, request service |
| `.env.example` | Settings template. Copy to `.env` |
| `data.db`, `uploads/` | Created on first start. Not in the repository |

**ScanPay Connect API notes**

- Invoices need the `memberId` header. Only the member who created an invoice can edit it or mark it paid.
- A discount is sent as both `discount` and a matching `discountPercentage`.
- List pages start at 0, and a page size above 25 returns an empty list.
- `mark-paid` has no amount. After a part payment outside ScanPay, the ScanPay invoice is rewritten to one "balance" line.
- Webhooks used: `payment.complete`, `payment.refunded`, `dispute.created`. Signature header `x-scanpay-signature` is the base64 of the hex HMAC-SHA256 of the raw body.
- Sandbox host: `https://api.stg.scanpay.sg`. Live host: `https://api.scanpay.tech`.

**Not included yet:** automatic text or email reminders (a person presses send), deposits on estimates, inventory counts, GPS tracking, QuickBooks sync, and a native App Store app (the web app works in any phone browser). Pull requests are welcome.

## Licence and credits

Released under the [MIT Licence](LICENSE). Free to use, change and share, including for business.

- Icons: [Lucide](https://lucide.dev) (ISC Licence), bundled in `public/icons.svg`.
- Font: [Inter](https://rsms.me/inter/) (SIL Open Font Licence 1.1), bundled in `public/fonts/`.

Jobber, Housecall Pro and ServiceTitan are trademarks of their owners and are mentioned only for comparison. This project is not affiliated with them.

**Keywords:** home service business software, field service management software, open source FSM, free Jobber alternative, free Housecall Pro alternative, HVAC software, plumbing software, electrician software, contractor invoicing, job scheduling and dispatch, estimates and invoices, technician app, Tap to Pay, ScanPay.
