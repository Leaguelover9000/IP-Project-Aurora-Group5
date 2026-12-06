# Aurora — Dental Clinic Appointment System

Aurora follows a dental patient from online booking, through the waiting queue, to a visit record with a
digital odontogram, treatment plans, follow-up reminders, inventory and reports. Patients book themselves from
a dentist's open slots, the front desk checks them in, and the dentist charts findings and records the visit.
Every appointment is also written to the clinic's calendars (Google Calendar and/or a self-hosted Baikal
server), and patients are emailed at the three moments that matter — booking confirmation, the 24-hour
reminder, a cancellation — while staff and inventory events stay in the app.

## Quickstart

Needs **Node.js 22.23 or newer** (Node 24 LTS recommended) and a **PostgreSQL** database, with the connection
string in `aurora/server/.env` (copy `aurora/server/.env.example` — it ships a placeholder you must replace).
Then, from `aurora/`:

```
npm ci                                # one install for the server and the web
npm run db:migrate && npm run db:seed  # create the tables, then add the sample data
npm run dev                            # API on :3000, Astro dev server on :4321
```

Open **http://localhost:4321**. (The server also migrates on every start; the separate
`npm run db:migrate` above is only because the seed needs the tables to exist first.)

For the built version, `npm run build` writes the pages into `web/dist` and `npm start` serves them and the
API from the one Express process on port 3000.

```
aurora/
  server/          Express API: the eleven resource routes, the calendar and email seams, the reminder job,
                   the Drizzle schema and its committed SQL migrations
  web/             Astro pages and React islands, built into web/dist
  railpack.json    the deploy build definition: one container, one process, one port
  deploy/          the old systemd unit, kept for reference only — NOT SUPPORTED, see docs/deployment.md
```

## Demo accounts

The seeded sample data uses these accounts; the login page has buttons that fill them in.

| Role             | Email                 | Password   |
|------------------|-----------------------|------------|
| Patient          | patient@example.com   | patient123 |
| Dentist          | santos@clinic.com     | dentist123 |
| Receptionist     | reception@clinic.com  | staff123   |
| Dental assistant | assistant@clinic.com  | staff123   |
| Admin            | admin@clinic.com      | admin123   |

Other dentists: `reyes@clinic.com`, `cruz@clinic.com` (`dentist123`). Other patients: `lea@example.com`,
`marco@example.com` (`patient123`). The sample data also has a waiting queue for today, a full record for one
patient (odontogram with history, an approved and a proposed plan, a past visit), a follow-up still to book,
and inventory with two low-stock items (Composite resin A2 at 3 and Face masks at 4, both at or below their
reorder level) and one expiring item. Slots are generated for the next 14 calendar days with the weekends
skipped — ten weekdays per dentist, 9–12 and 1–4 in 30-minute slots — so `npm run db:reset` later if they run out.

## What each role can do

| Role | What they do |
|------|--------------|
| **Patient** | Register and book online on the calendar (with the reason for the visit). Confirm they will come ("I'll be there") after the reminder, or cancel. Keep their personal details and medical history up to date. See their record: dental chart, treatment plans (approve or decline them) and visits. |
| **Receptionist** | Register patients and fill in their details and medical history. Book for patients and book the follow-ups the dentists asked for. Confirm appointments, check patients in when they arrive (they join the waiting queue), cancel. Record a patient's answer to a treatment plan. Does not see clinical notes or the dental chart. |
| **Dentist** | Today's queue: get notified when a patient checks in, call them in, open their chart. Review the medical history and past visits, chart findings on the odontogram (tooth, surfaces, condition, notes), make treatment plans with estimated costs, and record visits: complaint, findings, diagnosis, procedure (with consent), plan procedures done, materials taken from the inventory, observations, aftercare and the follow-up date. Manages their own time slots. |
| **Dental assistant** | Today's queue and every patient record, read-only (to prepare treatments). Manages the inventory: registers supplies, restocks, records use and expired stock. |
| **Admin** | Everything above, plus user accounts (create staff, change roles, switch accounts off, reset passwords), dentists, services and prices, and reports. |

## Where to read next

| Document | What it answers |
|---|---|
| [docs/architecture.md](docs/architecture.md) | What the moving parts are, drawn as one component diagram: the browser, the one Express process, the API surface, the built pages, PostgreSQL, and the two calendar adapters and the email adapter behind their seams. |
| [docs/workflows.md](docs/workflows.md) | Three sequence diagrams: Booking (with its transaction boundary and the fan-out after it), the reminder job (claim, notify, deliver, stamp), and the calendar lifecycle (booked, cancelled, completed, dentist deleted, with the retry path). |
| [docs/deployment.md](docs/deployment.md) | The runbook: what the platform builds, every environment variable with its default and effect, the startup order, the healthcheck, what a deploy does not do, the single-instance constraint and the rollback. |
| [docs/api.md](docs/api.md) | How to reach the API's own description and authenticate against it. |
| `/api/openapi.json` | The authored OpenAPI document, served by the running process. |
| `/api/docs` | The interactive reference page, served by the running process. |

A deploy is one container built from `aurora/` by [Railpack](https://railpack.com) — the definition is
`aurora/railpack.json`, so nothing is configured in a dashboard — and started as `node server/src/index.ts`,
serving the API under `/api` and the built pages at `/` on one port. The platform healthcheck is
`GET /api/health`.

## Security notes

- Passwords are hashed with bcrypt and never stored as plain text.
- Login uses a JSON Web Token (JWT). Every protected route checks the token first, then the role.
- All SQL goes through Drizzle ORM, which sends values as query parameters, which prevents SQL injection.
- React escapes all text it puts on the page, which prevents script injection.
- `/api/health` is public on purpose and reports states only — never a key, a password, a connection string
  or a provider URL.
- Before real use, set your own `JWT_SECRET`: in production the process refuses to start without one.
