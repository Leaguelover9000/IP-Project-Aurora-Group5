# Aurora - Dental Clinic Appointment System

A dental clinic system that follows a patient from registration to follow-up: online booking, check-in and the
waiting queue, an electronic medical record with a digital odontogram, treatment plans with estimated costs,
visit records, follow-up reminders, inventory, user accounts and reports. Billing and payments are not part of it.

- **Backend:** Node.js + Express 5 REST API (JSON), written in TypeScript (`aurora/server`)
- **Database:** PostgreSQL, with [Drizzle ORM](https://orm.drizzle.team) for queries and migrations
- **Frontend:** [Astro](https://astro.build) pages with React islands and
  [TanStack Query](https://tanstack.com/query) for loading and caching API data (`aurora/web`)
- In production, one Express process serves both the API (`/api/...`) and the built Astro pages.

```
aurora/
  server/            Express API
    src/routes/      one file per resource (auth, dentists, services, schedules, appointments, patients,
                     records, users, notifications, inventory, reports)
    src/notify.ts    in-app notifications and the appointment reminder job
    src/stock.ts     inventory stock changes (shared by the inventory page and visit records)
    src/db/          schema.ts (tables), migrate.ts, seed.ts
    drizzle/         SQL migrations (generated from schema.ts, committed)
    .env.example     settings, including the DATABASE_URL placeholder
  web/               Astro frontend
    src/pages/       one .astro file per page
    src/components/  React islands (pages/*.tsx), record/ (odontogram, plans, visits), Bell.tsx, Page.tsx
    src/lib/         api.ts (fetch helper, menus, formatting), types.ts
  deploy/            systemd service file for our server
```

## How to run it (development)

You need **Node.js 22.23 or newer** (Node 24 LTS recommended) and a **PostgreSQL** database.

1. Open a terminal in the `aurora` folder and install the packages (one install covers server and web):
   ```
   npm install
   ```
2. Copy `server/.env.example` to `server/.env` and set `DATABASE_URL` to your Postgres database.
   It ships with a placeholder (`postgres://aurora:CHANGE_ME@localhost:5432/aurora`) that you must replace.
3. Add the sample data. The server creates and updates the tables itself when it starts, so the
   first start after this step also migrates; `npm run db:migrate` is only the way to create them
   without starting the server (the seed below needs them):
   ```
   npm run db:migrate
   npm run db:seed
   ```
4. Start the API and the Astro dev server together:
   ```
   npm run dev
   ```
5. Open **http://localhost:4321** in your browser. (Astro forwards `/api` calls to Express on port 3000.)

Other commands (run them in `aurora`):

| Command | What it does |
|---|---|
| `npm run build` | Builds the Astro pages into `web/dist` |
| `npm start` | Runs Express on port 3000, serving the API and `web/dist` (run `npm run build` first) |
| `npm run check` | Type-checks the server (`tsc`) and the frontend (`astro check`) |
| `npm run db:generate` | After editing `server/src/db/schema.ts`, writes a new migration into `server/drizzle` |
| `npm run db:migrate` | Applies new migrations without starting the server. The server does the same on every start |
| `npm run db:reset` | Deletes all data and adds the sample data again |

## Demo accounts

| Role             | Email                 | Password   |
|------------------|-----------------------|------------|
| Patient          | patient@example.com   | patient123 |
| Dentist          | santos@clinic.com     | dentist123 |
| Receptionist     | reception@clinic.com  | staff123   |
| Dental assistant | assistant@clinic.com  | staff123   |
| Admin            | admin@clinic.com      | admin123   |

Other dentists: `reyes@clinic.com`, `cruz@clinic.com` (password `dentist123`). Other patients: `lea@example.com`,
`marco@example.com` (password `patient123`). The sample data has a waiting queue for today (Lea checked in, Pedro
expected), Pedro's full record (odontogram with history, an approved and a proposed plan, a past visit), a follow-up
for Marco that still needs booking, and inventory with one low-stock and one expiring item.
The login page has buttons that fill these in for you.
The sample data includes open time slots for the next 14 days (weekdays only).
Slots are generated when you run `npm run db:seed`, so run `npm run db:reset` later if they run out.

## What each role can do

| Role | What they do |
|------|-------|
| **Patient** | Register and book online on the calendar (with the reason for the visit). Confirm they will come ("I'll be there") after the reminder, or cancel. Keep their personal details and medical history up to date. See their record: dental chart, treatment plans (approve or decline them) and visits. |
| **Receptionist** | Register patients and fill in their details and medical history. Book for patients and book the follow-ups the dentists asked for. Confirm appointments, check patients in when they arrive (they join the waiting queue), cancel. Record a patient's answer to a treatment plan. Does not see clinical notes or the dental chart. |
| **Dentist** | Today's queue: get notified when a patient checks in, call them in, open their chart. Review the medical history and past visits, chart findings on the odontogram (tooth, surfaces, condition, notes), make treatment plans with estimated costs, and record visits: complaint, findings, diagnosis, procedure (with consent), plan procedures done, materials taken from the inventory, observations, aftercare and the follow-up date. Manages their own time slots. |
| **Dental assistant** | Today's queue and every patient record, read-only (to prepare treatments). Manages the inventory: registers supplies, restocks, records use and expired stock. |
| **Admin** | Everything above, plus user accounts (create staff, change roles, switch accounts off, reset passwords), dentists, services and prices, and reports. |

## Clinic workflow

1. **Registration and booking.** A patient books online, or the receptionist registers a walk-in and books for them.
   Only open slots can be booked (see the scheduling logic below). The dentist gets a notification of the new booking.
2. **Reminder.** A job on the server checks every 15 minutes and sends each patient an in-app reminder for appointments
   in the next 24 hours (in the app only: no SMS or email). The patient answers with "I'll be there", which the staff see as "confirmed by patient".
3. **Check-in and queue.** On the day, the receptionist checks the patient in (status **Checked In**). The patient joins
   the waiting room in order of arrival, and the dentist is notified that the patient is ready.
4. **Consultation.** The dentist calls the patient in (**In Progress**) and opens the chart: medical history, allergies
   (in red), past visits and the odontogram.
5. **Odontogram.** The chart shows the upper and lower arches (adult or baby teeth, FDI numbers). The dentist picks a
   tooth, picks the condition (Healthy, Caries, Missing, Filled, Crown, Fractured, Extracted, Root Canal, Impacted),
   clicks the affected surfaces (mesial, distal, buccal, lingual, occlusal) and adds notes. Every save is kept, so
   each tooth has its examination history.
6. **Treatment plan.** The dentist picks the procedures (services, per tooth); the system adds up the estimated cost.
   The patient approves or declines it in their record (or the staff record the answer). If declined, the record
   suggests booking another consultation.
7. **Procedure and visit record.** The dentist records the visit: chief complaint, findings, diagnosis, the procedure
   done (only with the patient's consent), which plan procedures were done, materials used (taken from the
   inventory), post-treatment observations, aftercare and a follow-up date. Saving it closes the appointment
   (**Done**); a plan is **Completed** when all its procedures are done.
8. **Follow-up.** Follow-up dates notify the receptionists and show in "Follow-ups to book" on the queue page until
   an appointment is booked.
9. **Inventory.** Every stock change (stock in, used, adjustment, expired) is kept in the history. When an item drops
   to its reorder level the admins get a notification; items expiring within 30 days are flagged.
10. **Reports.** Appointments per week, by service and by dentist, patients who did not come, new patients, plan
    acceptance, teeth by condition, and inventory to act on.

## Scheduling logic (the integration)

1. The patient picks a dentist. The booking page loads that dentist's upcoming slots (`GET /api/dentists/:id/schedule?include_booked=1`) and shows them on a month calendar: days with open slots are highlighted with how many are left, fully booked days say "Full". Picking a day lists its times, with booked times greyed out.
2. The patient picks a slot and service, and the app sends `POST /api/appointments`.
3. In one database transaction, the server locks the slot row, checks it is still Open, creates the appointment (status **Pending**) and sets the slot to **Booked**. If two people click at the same moment, only one booking succeeds and the other gets a `409` error.
4. Cancelling an appointment sets it to **Cancelled** and the slot goes back to **Open**.

## Patient records (EMR)

Each patient's record has:

- **Personal details and medical history** (`patient_records`): birth date, sex, blood type, address, emergency
  contact, allergies, medical conditions, medications, and clinic notes (staff only).
- **Odontogram** (`tooth_findings`): every finding saved on a tooth. The newest finding per tooth is its current state.
- **Treatment plans** (`treatment_plans`, `treatment_plan_items`): procedures with the price at the time, status
  Proposed, Approved, Declined or Completed.
- **Visits** (`treatment_records`): consultation, procedure and aftercare, linked to the appointment, the plan
  procedures done and the inventory used.

Who sees what: the admin, receptionist and assistant can open every patient; a dentist only patients who have a
(not cancelled) appointment with them; a patient only their own. The receptionist sees details, history and plans, but
not the odontogram, visits or clinic notes. Visits stay in the record even if the appointment or dentist is deleted.

## API summary

Base URL: `http://localhost:3000/api` (or `/api` on the same site as the pages). Protected routes need the header `Authorization: Bearer <token>` (the token comes from the login response).

| Method | Endpoint | Who | What it does |
|---|---|---|---|
| POST | /auth/register | Public | Create a patient account |
| POST | /auth/login | Public | Log in, returns token and user |
| GET | /auth/me | Any logged in | Current user info |
| GET | /dentists | Any logged in | List dentists |
| POST / PUT / DELETE | /dentists, /dentists/:id | Admin | Add, edit, delete a dentist |
| GET | /dentists/:id/schedule?date=&include_booked=1 | Any logged in | Upcoming open slots for a dentist (date is optional; `include_booked=1` also returns booked ones, for the calendar) |
| GET | /services | Any logged in | List services |
| POST / PUT / DELETE | /services, /services/:id | Admin | Add, edit, delete a service |
| GET | /schedules/me | Dentist | My upcoming slots |
| POST | /schedules | Dentist, Admin | Add slot(s). Body: `schedule_date`, `start_time`, `end_time`, optional `slot_minutes` (admin also sends `dentist_id`) |
| DELETE | /schedules/:id | Dentist (own), Admin | Remove a slot (only if Open) |
| PUT | /auth/me | Any logged in | Change my name and phone |
| POST | /appointments | Patient, Receptionist, Admin | Book a slot. Body: `schedule_id`, `service_id`, optional `reason` (staff also send `patient_id`) |
| GET | /appointments/me | Patient | My appointments |
| GET | /appointments?status=&date= | Admin, Receptionist, Assistant, Dentist | Appointments (a dentist only sees their own); `date` gives one day, e.g. today's queue |
| PATCH | /appointments/:id/attend | Patient (own) | "I'll be there" (answers the reminder) |
| PATCH | /appointments/:id/cancel | Patient (own), Receptionist, Admin | Cancel and free the slot |
| PATCH | /appointments/:id/status | See right | Body: `status`. `Confirmed` (dentist, receptionist, admin), `Checked In` (receptionist, admin; only on the day), `In Progress` (dentist, admin), `Done` (dentist, admin) |
| GET / POST | /patients | Admin, Receptionist | List patients (for booking) or register a patient |
| GET | /records | Admin, Receptionist, Assistant | Every patient, with allergies and last visit |
| GET | /records/follow-ups | Admin, Receptionist | Follow-ups the dentists asked for that are not booked yet |
| GET | /records/:patientId | See "Patient records" | Details, history, findings, plans, visits and the patient's appointments |
| PUT | /records/:patientId | Admin, Dentist, Receptionist, Patient (own) | Save name, phone, details and medical history (`notes` only by dentists and the admin) |
| POST | /records/:patientId/teeth/:tooth | Dentist (own patients), Admin | Save an odontogram finding. Body: `condition`, optional `surfaces` (letters M, O, D, B, L), `notes` |
| POST | /records/:patientId/plans | Dentist (own patients), Admin | Propose a plan. Body: `diagnosis`, optional `notes`, `items: [{ service_id, tooth? }]` |
| PATCH | /records/plans/:planId/decision | Patient (own), Dentist, Receptionist, Admin | Body: `decision` = `Approved` or `Declined`, optional `note` |
| DELETE | /records/plans/:planId | Dentist (own plans), Admin | Remove a plan that is not approved |
| POST | /records/:patientId/treatments | Dentist (own patients), Admin | Record a visit: `visit_date`, `diagnosis`, optional `appointment_id`, `teeth`, `chief_complaint`, `findings`, `treatment` (needs `consent_given: true`), `materials_used`, `post_op_notes`, `aftercare`, `follow_up_date`, `notes`, `plan_item_ids`, `stock: [{ item_id, quantity }]` |
| PUT / DELETE | /records/treatments/:id | Dentist (own visits), Admin | Correct or remove a visit |
| GET / POST / PATCH | /users, /users/:id | Admin | List and create accounts; change `role`, `active` or `password` |
| GET | /notifications | Any logged in | My newest 30 notifications and the unread count |
| PATCH | /notifications/:id/read, /notifications/read-all | Any logged in | Mark as read |
| GET | /inventory, /inventory/transactions?item_id= | Admin, Assistant, Dentist | Items, and the stock history |
| POST / PUT | /inventory, /inventory/:id | Admin, Assistant | Register or edit an item |
| POST | /inventory/:id/adjust | Admin, Assistant, Dentist (`Used` only) | Body: `change` (+/-), `reason` (`Stock In`, `Used`, `Adjustment`, `Expired`), optional `note` |
| DELETE | /inventory/:id | Admin | Remove an item |
| GET | /reports?from=&to= | Admin | Report figures for the date range (default: last 30 days) |

Status codes: `200/201` success, `400` bad input, `401` not logged in, `403` role not allowed, `404` not found, `409` conflict (slot already booked, overlap, duplicate email).

You can test the API in Postman: first `POST /api/auth/login`, copy the `token`, then add it as a Bearer token on the other requests.

## Database

Tables: `users`, `dentists`, `services`, `schedules`, `appointments`, `patient_records`, `treatment_records`,
`tooth_findings`, `treatment_plans`, `treatment_plan_items`, `notifications`, `inventory_items`,
`inventory_transactions` (defined in `server/src/db/schema.ts`).
The SQL that creates them is in `server/drizzle/` (one file per migration). To change the structure, edit `schema.ts`,
run `npm run db:generate` to write a new migration and commit it; the server applies it on its next start
(`npm run db:migrate` does the same thing without starting it).

## Troubleshooting

- **"DATABASE_URL is not set":** copy `server/.env.example` to `server/.env` and fill in the connection string.
- **Postgres is not running, or `DATABASE_URL` is wrong:** the startup log says `Database migrations: failed`
  or `Database: not reachable`, names the reason, and the server exits without opening the port. Fix the
  connection string in `server/.env` and start it again. (Run `npm run db:seed` for the demo data.)
- **"password authentication failed":** the user or password in `DATABASE_URL` is wrong.
- **Port 3000 already in use:** set `PORT=3001` in `server/.env` (and change the proxy in `web/astro.config.mjs` for `npm run dev`).
- **Want to start over with fresh sample data:** `npm run db:reset` (this deletes all data).

## Security notes (for your report)

- Passwords are hashed with bcrypt and never stored as plain text.
- Login uses a JSON Web Token (JWT). Every protected route checks the token first, then the role.
- All SQL goes through Drizzle ORM, which sends values as query parameters, which prevents SQL injection.
- React escapes all text it puts on the page, which prevents script injection.
- Before real use, set your own `JWT_SECRET` in `server/.env` (production refuses to start without one).

## Deploying to our server

The database settings are placeholders for now. Once the server is ready:

1. Install Node.js 24 LTS and PostgreSQL on the server, then create the database and its user:
   ```
   sudo -u postgres psql -c "CREATE USER aurora WITH PASSWORD 'pick-a-strong-password';"
   sudo -u postgres psql -c "CREATE DATABASE aurora OWNER aurora;"
   ```
2. Put the code on the server (for example `git clone` into `/opt/aurora`) and, in the `aurora` folder:
   ```
   npm ci
   cp server/.env.example server/.env    # then edit: real DATABASE_URL and a random JWT_SECRET
   npm run build
   npm run db:seed                       # optional demo data, after the service's first start
   ```
3. Run it as a service: see `deploy/aurora.service` (systemd). The server brings the database schema up
   to date as it starts, so there is no separate migration step. With `NODE_ENV=production` the server
   refuses to start until `JWT_SECRET` is changed from the default.
4. Optional: put Nginx or Caddy in front of port 3000 for HTTPS and a domain name.

To update later: `git pull && npm ci && npm run build && sudo systemctl restart aurora` (the new version
migrates the database as it starts).
