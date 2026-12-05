# Aurora - Dental Clinic Appointment System

A simple dental clinic system with online scheduling. Patients see each dentist's
available schedule and book appointments. Dentists manage their own time slots.
The admin manages dentists, services and all appointments.

- **Backend:** Node.js + Express 5 REST API (JSON), written in TypeScript (`aurora/server`)
- **Database:** PostgreSQL, with [Drizzle ORM](https://orm.drizzle.team) for queries and migrations
- **Frontend:** [Astro](https://astro.build) pages with React islands and
  [TanStack Query](https://tanstack.com/query) for loading and caching API data (`aurora/web`)
- In production, one Express process serves both the API (`/api/...`) and the built Astro pages.

```
aurora/
  server/            Express API
    src/routes/      one file per resource (auth, dentists, services, schedules, appointments, patients)
    src/db/          schema.ts (tables), migrate.ts, seed.ts
    drizzle/         SQL migrations (generated from schema.ts, committed)
    .env.example     settings, including the DATABASE_URL placeholder
  web/               Astro frontend
    src/pages/       one .astro file per page
    src/components/  React islands (pages/*.tsx), Page.tsx (login check, TanStack Query, messages)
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
3. Create the tables, then add the sample data:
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
| `npm run db:migrate` | Applies new migrations. Safe to run on every deploy |
| `npm run db:reset` | Deletes all data and adds the sample data again |

## Demo accounts

| Role    | Email                | Password   |
|---------|----------------------|------------|
| Patient | patient@example.com  | patient123 |
| Dentist | santos@clinic.com    | dentist123 |
| Admin   | admin@clinic.com     | admin123   |

Other dentists: `reyes@clinic.com`, `cruz@clinic.com` (password `dentist123`).
The login page has buttons that fill these in for you.
The sample data includes open time slots for the next 14 days (weekdays only).
Slots are generated when you run `npm run db:seed`, so run `npm run db:reset` later if they run out.

## What each role can do

| Role | Pages |
|------|-------|
| **Patient** | Register and log in. View dentists and services. Pick a dentist, pick a day on the booking calendar, choose an open time, and book. View and cancel own appointments. View own medical record (read-only). |
| **Dentist** | Add available time slots (one at a time, or a range cut into 30/45/60-minute slots). Remove open slots. See own appointments, confirm them and mark them done. Open a patient's medical record from their appointments (Record button), update the medical profile and add treatment notes. |
| **Admin** | See all appointments (confirm, done, cancel). Book for a patient. Patient Records page: add patients (walk-ins) and open and update every patient's medical record. Add, edit and delete dentists and services. |

## Scheduling logic (the integration)

1. The patient picks a dentist. The booking page loads that dentist's upcoming slots (`GET /api/dentists/:id/schedule?include_booked=1`) and shows them on a month calendar: days with open slots are highlighted with how many are left, fully booked days say "Full". Picking a day lists its times, with booked times greyed out.
2. The patient picks a slot and service, and the app sends `POST /api/appointments`.
3. In one database transaction, the server locks the slot row, checks it is still Open, creates the appointment (status **Pending**) and sets the slot to **Booked**. If two people click at the same moment, only one booking succeeds and the other gets a `409` error.
4. Cancelling an appointment sets it to **Cancelled** and the slot goes back to **Open**.

## Patient records (EMR)

Every patient has an electronic medical record with two parts:

- **Medical profile** (`patient_records`, one row per patient): birth date, sex, blood type, address, emergency
  contact, allergies, medical conditions, medications and clinic notes. Allergies are shown in red at the top of the
  record and in the records list, so the dentist sees them before treating.
- **Treatment history** (`treatment_records`, one row per visit): visit date, dentist, teeth, diagnosis, treatment
  done and follow-up notes. A treatment can be linked to the appointment it came from.

Who can see what: the admin sees every record (Patient Records page). A dentist opens a record from the Record button
on their appointments, and only for patients who have a (not cancelled) appointment with them. A patient sees only their own record, read-only, and never sees the clinic notes. Treatment notes stay in
the record even if the appointment or the dentist is later deleted.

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
| POST | /appointments | Patient, Admin | Book a slot. Body: `schedule_id`, `service_id` (admin also sends `patient_id`) |
| GET | /appointments/me | Patient | My appointments |
| GET | /appointments?status= | Admin, Dentist | All appointments (a dentist only sees their own) |
| PATCH | /appointments/:id/cancel | Patient (own), Admin | Cancel and free the slot |
| PATCH | /appointments/:id/status | Dentist (own), Admin | Body: `status` = `Confirmed` or `Done` |
| GET / POST | /patients | Admin | List patients (for booking) or add a patient |
| GET | /records | Admin | Every patient, with allergies and last visit (for the Patient Records page) |
| GET | /records/:patientId | Patient (own), Dentist (own patients), Admin | Medical profile, treatment history and the patient's appointments |
| PUT | /records/:patientId | Dentist (own patients), Admin | Save the whole medical profile: `birth_date`, `sex`, `blood_type`, `address`, `emergency_contact_name`, `emergency_contact_phone`, `allergies`, `medical_conditions`, `medications`, `notes` |
| POST | /records/:patientId/treatments | Dentist (own patients), Admin | Add a treatment. Body: `visit_date`, `diagnosis`, `treatment`, optional `teeth`, `notes`, `appointment_id` |
| DELETE | /records/treatments/:id | Dentist (own entries), Admin | Remove a wrong treatment entry |

Status codes: `200/201` success, `400` bad input, `401` not logged in, `403` role not allowed, `404` not found, `409` conflict (slot already booked, overlap, duplicate email).

You can test the API in Postman: first `POST /api/auth/login`, copy the `token`, then add it as a Bearer token on the other requests.

## Database

Tables: `users`, `dentists`, `services`, `schedules`, `appointments`, `patient_records`, `treatment_records` (defined in `server/src/db/schema.ts`).
The SQL that creates them is in `server/drizzle/` (one file per migration). To change the structure, edit `schema.ts`,
run `npm run db:generate` to write a new migration, commit it, and run `npm run db:migrate` everywhere.

## Troubleshooting

- **"DATABASE_URL is not set":** copy `server/.env.example` to `server/.env` and fill in the connection string.
- **"Could not use the database" / "connect ECONNREFUSED":** Postgres is not running or `DATABASE_URL` is wrong. If it
  says a table does not exist, run `npm run db:migrate` (and `npm run db:seed` for the demo data).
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
   npm run db:migrate
   npm run db:seed                       # only the first time, if you want the demo data
   ```
3. Run it as a service: see `deploy/aurora.service` (systemd). With `NODE_ENV=production` the server
   refuses to start until `JWT_SECRET` is changed from the default.
4. Optional: put Nginx or Caddy in front of port 3000 for HTTPS and a domain name.

To update later: `git pull && npm ci && npm run build && npm run db:migrate && sudo systemctl restart aurora`.
