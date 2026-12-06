# Architecture

Aurora is one Node process. It is an Express application that answers JSON under `/api` and serves the built
Astro pages at `/`, so the browser, the API and the pages are all one origin on one port. Everything outside
the process — PostgreSQL, Google Calendar, Baikal, Resend — is reached through one seam per Integration, and a
seam never lets a provider failure reach a request that has already been committed.

## Component diagram

```mermaid
flowchart LR
    browser["Browser<br/>Astro pages, React islands,<br/>TanStack Query"]

    subgraph process["One Express process — node server/src/index.ts, one port"]
        direction TB
        pages["Built pages<br/>express.static over web/dist"]
        public["Public by design<br/>/api/health, /api/openapi.json,<br/>/api/docs"]
        api["API surface /api/*<br/>auth, appointments, records,<br/>inventory, reports"]
        job["Reminder job<br/>every 15 min, 24 h lookahead"]
        seam["Calendar seam<br/>booked, cancelled, completed,<br/>dentistDeleted"]
        mail["Email seam<br/>allowlist of three patient moments"]
    end

    google["Google Calendar adapter<br/>events.insert, events.delete"]
    baikal["Baikal adapter<br/>iCalendar over CalDAV"]

    db[("PostgreSQL<br/>appointments, provider_states,<br/>deliveries, record tables")]
    resend["Resend adapter<br/>HTTPS POST /emails"]

    browser -->|"the pages, one origin"| pages
    browser -->|"JSON under /api"| api
    browser -->|"before any login"| public

    api --> db
    api --> seam
    api --> mail
    job --> db
    job --> mail

    seam --> db
    seam --> google
    seam --> baikal
    mail --> db
    mail --> resend
```

## The boxes

**The browser.** The Astro pages are static HTML plus React islands, and the islands load data with TanStack
Query from the same origin's `/api`. Nothing in the browser knows about a calendar or an email provider: it
calls Aurora's API and renders what comes back.

**One Express process.** `aurora/server/src/index.ts` is the whole runtime. It builds the app from
`aurora/server/src/app.ts` — middleware, then the routes, then the static pages, then one error handler — and
`app.ts` starts nothing, which is why the tests can hand it to `supertest` without binding a port. Boot runs in
a fixed order, each step named in the log: configuration is validated, the Integration summary prints, the
schema is migrated, the database is probed, the port opens, and only then does the reminder job start. Migration
before the listener is the point: no request is ever served against an older schema than the code. The same
file owns the way out — a termination signal closes the listener, stops the job, drains what is in flight for up
to 10 seconds, closes the pool and exits.

**The API surface.** Eleven resource routers under `/api` (`auth`, `dentists`, `services`, `schedules`,
`appointments`, `patients`, `records`, `users`, `notifications`, `inventory`, `reports`), each parsing its own
request body, with one middleware (`middleware/auth.ts`) checking the JWT and then the role. Handlers issue the
database work, and the side effects that must not be able to undo a committed change — the calendar fan-out and
the notifications — are issued *after* the transaction returns, never inside it. `docs/workflows.md` draws that
boundary.

**The public endpoints.** `/api/health` and the API's own description (`/api/openapi.json`, `/api/docs`) are
mounted before the guarded routes, because a platform healthcheck and a client author have no account. Health
answers with booleans and states only: whether the database answers, and per Integration `disabled`, `enabled`
or `failing` — `failing` read from the **last** attempt anyone made at that Integration, counting the real
work's own record (the Provider State row with the greatest `updated_at` for a calendar, the newest Delivery
row for email) and a probe from the admin test console, which is the attempt an operator makes when they are
testing a configuration. Last attempt is meant literally: one failure that later work succeeded past is history
rather than a state, so the state clears on the next success of any kind without anyone resetting a flag, and no
value is ever reported.

**PostgreSQL.** All state is here, through Drizzle ORM: accounts and roles, dentists and their slots,
appointments with their status, the record tables (`patient_records`, `tooth_findings`, `treatment_plans`,
`treatment_plan_items`, `treatment_records`), notifications, inventory, and the two tables this platform work
added — `provider_states`, one row per appointment per Calendar Binding, and `deliveries`, one row per attempt
to email one recipient. `aurora/server/src/db/schema.ts` is the authority; the SQL that creates the tables is
committed in `aurora/server/drizzle/` and applied by the process at startup.

**The calendar seam.** `integrations/calendar/seam.ts` is a command surface, not a resource API: an appointment
was booked, cancelled or completed, or a dentist was deleted. The enabled providers come from configuration at
startup and never change during the process's life, so either calendar works alone or both work together. Each
command is fanned out to every provider in turn, each attempt bounded at 2000 ms and the whole fan-out bounded
at 3000 ms, and every attempt writes a Provider State row (`pending`, `created`, `failed`, `deleted`) so "did
this calendar get the appointment?" has an answer. Nothing in the seam throws: a provider failure is recorded,
and the booking that already committed stands.

**The two calendar adapters.** Both sit behind the seam's `CalendarProvider` interface, so adding a provider is
writing an adapter and registering it, never adding a command. The Google adapter wraps the existing
`calendar.ts` calls and keeps `appointments.google_event_id` as its source of truth, which is how bookings made
before Provider State existed remain removable; identity is Google's event id. The Baikal adapter speaks
CalDAV: a pure iCalendar builder produces the object text (UTC, deterministic UID, CRLF, 75-octet folding,
no VALARM and no ATTENDEE), a time-boxed transport makes the call, and create-once (`If-None-Match: *`) plus
etag-guarded writes (`If-Match`, re-read and retry once on a stale etag) make a retry safe; identity is the
resource path plus the ETag.

**The email seam and its adapter.** `integrations/email/seam.ts` is one command, `deliver`, and one targeted retry,
`retryFailedConfirmation`. Which events may reach an inbox is a single table (`allowlist.ts`): booking
confirmation, the 24-hour reminder, cancellation — patient-facing moments only, never staff, inventory or
clinical events. Bodies are built from a narrow fact set (dentist, service, date, time, clinic, link) with
nowhere to put a diagnosis or a note, and the plain-text and HTML parts come from that one fact set so they
cannot disagree. The Resend adapter is the only code that knows the provider's protocol; it is a time-boxed
HTTPS POST with no SDK. Every attempt writes a Delivery row before the send and closes it with the outcome
after, so "was this patient reminded?" is a query — and a retry is a new row, because a Delivery is one attempt.

A confirmation that failed is not the end of the story: it is still owed to a patient whose appointment is
still going ahead, so the next lifecycle change that keeps the appointment going (`Pending` → `Confirmed` or
`Checked In`) re-attempts it — the same hook that re-issues a calendar create that is still due, and just as
narrow. It re-asks only the recipients whose *latest* attempt of that one kind for that one appointment
failed, so an event that did reach the patient is never sent twice and nothing is resent in bulk. Only the
confirmation is retried: a reminder is claimed at most once by design (a duplicate is something the patient
sees; a missed one is not), and a cancellation is the end of the appointment rather than a moment it can still
owe something.

**The reminder job.** An interval timer inside the process — `notify.ts`, every
`REMINDER_INTERVAL_MINUTES` (default 15, and a declared fraction such as `0.1` = six seconds is allowed down to
`0.05`, which is what lets an end-to-end stack exercise this path in seconds through configuration rather than
through a test-only trigger) — selects the appointments starting inside the lookahead window (default 24 h) that
have not been reminded, then *claims* each one with a single conditional `UPDATE …
RETURNING` before anything is sent. The claim is the once-only guarantee: a second run, an overlapping run or
a restart cannot deliver a second reminder. The job is started only after the listener opens, and a
termination signal stops it before the in-flight requests are given their drain bound.

## Operating shape

- **One process.** The API, the static pages and the background job live in the same Node process, started
  directly as `node server/src/index.ts` — no wrapper, so a redeploy's signal reaches the process that drains.
- **One port.** Everything is served from `PORT` (3000). The built pages are read from `web/dist` at boot; a
  missing build is a warning, not a refusal, because the API is what has to work.
- **One origin.** The pages call a relative `/api`, so there is no host, no scheme and no cross-origin
  configuration to get wrong in production.
- **Single instance.** Boot-time migration and the in-process reminder job both assume exactly one process.
  Two replicas would race to migrate and could overlap the job; the goal is a clinic, not a cluster. This is a
  stated constraint, and `docs/deployment.md` is where an operator reads it.
- **Failures are recorded, not raised.** No calendar, no email provider and no slow socket may fail, block or
  roll back a booking, a cancellation or a status change. The evidence of a failure lives in `provider_states`
  and `deliveries`, surfaced by `GET /api/appointments/:id/providers` for the calendars,
  `GET /api/appointments/:id/deliveries` for the emails, and `/api/health` for both.
- **External work is bounded, and the halves run together.** A booking or a cancellation does its calendar
  fan-out and its email in parallel, so the request waits for the slower half rather than for their sum: each
  attempt is bounded at 2000 ms, the whole fan-out at 3000 ms (`EXTERNAL_WORK_BUDGET_MS`) and one email call at
  3000 ms (`EMAIL_WORK_BUDGET_MS`) with 2000 ms per send, so the total a `201` can spend on providers stays
  around 3000 ms however many of them hang. Both are well inside the process's 10 s shutdown drain.

The flows themselves — Booking with its transaction boundary, the reminder job from claim to delivery, and the
calendar lifecycle including its retry and terminal states — are drawn in [workflows.md](workflows.md). The
deploy, its environment and its healthcheck are the runbook in [deployment.md](deployment.md); the API is
described by the running process at `/api/openapi.json` and `/api/docs`.
