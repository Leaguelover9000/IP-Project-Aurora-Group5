# Deployment

Aurora deploys as **one container, built from `aurora/`, running one Node process**. The build definition is
committed at `aurora/railpack.json`, so the build needs nothing typed into a dashboard; what remains on the
platform side is declaring the build path, the port mapping and the healthcheck, listed under
[Prerequisites](#prerequisites-and-a-clean-deployment).

What the boxes are is [architecture.md](architecture.md); what a booking does to them is
[workflows.md](workflows.md). This page is the operator's runbook: what gets built and run, every environment
variable, the startup order, the healthcheck, what a deploy does not do, the single-instance constraint, and
rollback.

## What the platform builds and runs

Railpack builds `aurora/` — the npm workspace root — and produces one image:

1. **Node is pinned, not resolved.** `railpack.json` asks for `packages.node = "24.22.3"` — one exact release,
   inside the `>=22.23.4` floor `aurora/package.json` declares and satisfied by the server's requirement to run
   its TypeScript directly. A builder release cannot move the runtime underneath the app.
2. **The install is `npm ci` against the committed lockfile.** Railpack's npm default is `npm install`, which is
   free to rewrite the tree; the definition replaces the step with `npm ci` and copies in the four manifests it
   needs — the root `package.json` and `package-lock.json` plus `server/package.json` and `web/package.json` — so
   a deploy installs exactly what `aurora/package-lock.json` describes.
3. **The site is built** by Railpack's build step running the root `npm run build`, which is `astro build` in
   `web/` and writes the pages into `aurora/web/dist`.
4. **One process serves everything.** The start command is `node server/src/index.ts` — started directly, not
   through an npm script, so the termination signal a redeploy sends reaches the process that drains rather than
   a wrapper in between. That one Express process serves the built site at the apex and the API under `/api`, on
   **port 3000**. The image also bakes `NODE_ENV=production` and `PORT=3000`; the app honours a `PORT` override.

**Build-host prerequisite, not a deploy step:** the build needs a BuildKit daemon (`BUILDKIT_HOST`). That belongs
to the machine or builder that runs Railpack, once, and is not something a deployment does per release.

## Environment

The process reads its settings from the environment. `aurora/server/.env.example` is the template — every
variable, in the block it belongs to, with the same wording used below — and `aurora/server/src/config.ts` is
the validator. Locally the template is copied to `aurora/server/.env`; in the container the platform supplies the
same names as environment variables.

**The blank rule, stated once and honoured everywhere:** a value of nothing but spaces counts as absent. A whole
block blank means that Integration is **disabled**; a whole block filled in means it is **enabled**; anything in
between stops the process at startup with an error naming the missing variable. There is no half-wired
Integration that believes it is on.

Blocks: **core** (six variables, always relevant), **Google Calendar** and **Baikal** (two calendar bindings,
independent — an appointment is written to every one that is enabled), **email**, and the **reminder job**'s two
independent settings. `RESEND_BASE_URL` sits outside the email block because it has a default.

### Core — the process, the database, the login token, the clinic

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `3000` | Port the API and the built pages listen on. Must be a whole number of 1 or more; anything else is a startup error. The image sets `3000`. |
| `NODE_ENV` | blank (development) | `production` switches on the production guards below. Anything else runs as development. |
| `DATABASE_URL` | none | PostgreSQL connection string. The process refuses to start without it, at startup step 1. The template ships a placeholder you must replace. |
| `JWT_SECRET` | the example value `change-this-secret-for-the-class-project` | Signs login tokens (HS256, 8-hour expiry). Refused when `NODE_ENV=production` if it is blank or still the example. |
| `CLINIC_TIMEZONE` | `Asia/Manila` | The clinic's IANA time zone, and the only source the database session, the reminder window and the calendar payloads read, so they cannot disagree about "9am". A zone the formatter rejects is a startup error — Node would otherwise silently use the host zone. |
| `PUBLIC_ORIGIN` | blank | Public origin of the site, used for the links in patient email (e.g. `https://aurora.example`; trailing slashes are trimmed). Blank leaves those links relative to the app. |

**The production guards** (`NODE_ENV=production`, which the image sets) stop the process at startup rather than
letting it serve a broken clinic:

- `JWT_SECRET` blank or still the example value → refused.
- **No calendar provider at all** (both calendar blocks disabled) → refused. A production clinic cannot run blind.
  Development starts with no Integration configured.

Every malformed value — a `PORT` that is not a whole number of 1 or more, a reminder cadence below `0.05` minutes or
not a number, a lookahead that is not a whole number of hours, a time zone that is not a zone, an enabled block's
`BAIKAL_URL` that is not a URL, a `RESEND_BASE_URL` that is not one — is refused rather than quietly resolved to
something else.

### Google Calendar (leave the block empty to disable it)

| Variable | Default | Effect |
|---|---|---|
| `GOOGLE_CALENDAR_ID` | blank | Email address of the clinic's Google calendar. |
| `GOOGLE_CREDENTIALS_FILE` | blank | Service-account key file for that calendar. |

The path is resolved against the **process's working directory**: `aurora/server` when the server is started
through `npm start` or `npm run dev`, and the build root `aurora/` (the container's `/app`) for the container's
`node server/src/index.ts`. A key file named as `aurora/.gitignore` names it is therefore
`google-credentials.json` locally and `server/google-credentials.json` in the container. The file is
deliberately not committed, so a deployment that enables Google Calendar needs it *inside the image or mounted
into the container* — nothing in this repository does that; the Baikal block has no such extra artifact. A
missing key file does not stop the boot: the client is created lazily, and the failure is recorded against the
appointment instead.

### Baikal, a self-hosted CalDAV server (leave the block empty to disable it)

| Variable | Default | Effect |
|---|---|---|
| `BAIKAL_URL` | blank | Address of the CalDAV server *including* the path it is mounted under (Baikal's is `/dav.php`, e.g. `https://dav.example/dav.php`). Must be `https`, see the plaintext rule below. |
| `BAIKAL_USERNAME` | blank | CalDAV account the app writes as. |
| `BAIKAL_PASSWORD` | blank | Password of that account. |
| `BAIKAL_CALENDAR_PATH` | blank | Calendar collection written to, as a path below that address (e.g. `calendars/aurora/default`). |

Aurora writes one calendar object per appointment. A CalDAV object is all it writes: no `VALARM` (so no phone
alarms) and no `ATTENDEE` (so no invitation email from the calendar server). Patient reminders are the in-app
notification and the reminder email, never the calendar.

**When Baikal refuses**, the reason on the test console's probe and on the Provider State row names what to fix: a
**401** means the server rejected the credentials the process holds, and the message states the username and the
*length* of the password it sent — so a length that is not the password's is the value having been mangled between
the `.env` and the container (`$` expanded away, a value truncated at `#`, surrounding quotes, a trailing space); a
**404** means no collection exists at `BAIKAL_CALENDAR_PATH`, which must be `calendars/<username>/<calendar>` (a 404
on a write names the collection, not the object); a **403** means the account authenticated but may not write there.
No message ever carries the password, any part of it, or the `Authorization` header.

### Email through Resend (leave the block empty to disable it)

| Variable | Default | Effect |
|---|---|---|
| `RESEND_API_KEY` | blank | Resend API key, on a verified sending domain. |
| `EMAIL_FROM` | blank in the block; `no-reply@ranio.xyz` as the fallback sender | Sender address of patient email, on a verified Resend domain. Required whenever email is enabled — a key with a blank sender is the half-configured case and is refused. |
| `RESEND_BASE_URL` | `https://api.resend.com` | **Not part of the block.** Address the email adapter posts `/emails` to, for a local stack that puts a stub in Resend's place; a real deployment leaves it empty. Trailing slashes are trimmed. Blank must not read as "email is half configured", which is why it is not a block member. |

### The plaintext rule (calendar and email endpoints)

`BAIKAL_URL` carries the CalDAV password and `RESEND_BASE_URL` carries the API key, so both must be `https`. A
plaintext `http://` value is a startup error — not a warning at request time — **except** for a loopback host
(`localhost`, `127.0.0.1`, `::1`), where there is no network between the process and the server and the exception
is what lets a local stack run a CalDAV server and a Resend stand-in.

### Reminder job (independent settings: leave one blank and it falls back to its default)

| Variable | Default | Effect |
|---|---|---|
| `REMINDER_INTERVAL_MINUTES` | `15` | How often the in-process reminder job runs, in minutes. A whole number of minutes for a deployment; a fraction is accepted down to `0.05` (`0.1` is six seconds), which is how an end-to-end stack exercises the reminder path in seconds through configuration, with no test-only trigger in the process. |
| `REMINDER_LOOKAHEAD_HOURS` | `24` | How far ahead it looks for appointments to remind about, in whole hours. |

These two are not a block: blank means "use the default". A cadence below `0.05` minutes, a lookahead that is
not a whole number of hours of 1 or more, or a value that is not a number at all is a startup error rather than
something quietly rounded. The job itself is described in [workflows.md](workflows.md).

## The startup order, and what each step refuses

The boot is six numbered steps, each named in the log as `[n/6]`, in a fixed order. Two bounds make the failures
readable: the pool gives up on **getting a connection after 10 s** (`aurora/server/src/db/index.ts`), and each
database step is bounded at **30 s** (`aurora/server/src/index.ts`) — a database that accepts the connection and
then says nothing produces no error to report, and a redeploy that hangs is the one failure nobody can read.

| Step | Log | Refuses / does |
|---|---|---|
| **1. Configuration** | `[1/6] Configuration: validated` | Ran when `config.ts` loaded, before this line: a bad environment has already ended the process naming the variable, exit code 1. Also refuses here (exit 1) when `DATABASE_URL` is missing — the one core value with no default. |
| **2. Integrations** | `[2/6] Integrations:` and one line per Integration | Reports `enabled` / `disabled` state only — never a key, a password, a connection string or a path. This is the block an operator reads to confirm a deployment. |
| **3. Migrations** | `[3/6] Database migrations: applying pending migrations` → `schema is up to date` | Applies every committed migration the database has not seen (`aurora/server/drizzle`, tracked in `drizzle.__drizzle_migrations`), skipping the ones already recorded, so a restart is a no-op. The pending set runs in **one transaction**: a failed migration changes nothing. Failure prints `[3/6] Database migrations: failed: <reason>` plus what to check and exits **1**; the listener never opens. |
| **4. Database** | `[4/6] Database: reachable` | `SELECT 1`. By now the tables exist, so this only asks whether the database answers. Failure is `[4/6] Database: not reachable: <reason>`, exit **1**, no listener. |
| **5. Listener** | `[5/6] Listener: listening on http://localhost:3000` | Opens the port — and only now. A port already in use fails here with exit **1**. A missing `web/dist` is a **warning**, not a refusal: the API is what has to work, and the site was built by the image. |
| **6. Background job** | `[6/6] Background job: appointment reminders every 15 minutes` | Starts the reminder job last, after its schema and window are known good. |

**What an operator sees on a failed boot.** The failing step and its reason on stderr, with the driver's own
cause (a relation that already exists, a refused connection, a timeout), the advice lines for that step, and
**exit code 1**. Closing the pool is bounded at 1 s, so a connection that will not close cannot keep a
half-dead process alive. A database that cannot be connected fails within the 10 s connect bound (immediately
for a refused connection or a hostname that does not resolve); one that accepts and never answers fails at the
30 s step bound. Because the listener never opens on a failed step, the container exits instead of serving, and
the healthcheck below is answered with a refused connection rather than a hang.

**Shutdown.** `SIGTERM` (what a redeploy sends) or `SIGINT` closes the listener first — a connection arriving
from then on is refused — stops the reminder job, gives requests already being served **up to 10 s** to finish,
closes the pool, and lets the process leave on its own with exit code **0**. A second signal does not restart a
drain already running.

## The healthcheck

Declare the platform healthcheck as **HTTP `GET /api/health` on container port 3000, expected status exactly
`200`**.

- `200` means the process is up **and** the database answers. The body reports `status: ok`, `uptimeSeconds`,
  `database.reachable`, and each Integration as `disabled`, `enabled` or `failing`. The database check is bounded
  at 2 s, because a healthcheck that hangs is a failed healthcheck.
- `503` means the process is up but **cannot reach the database**. The body is the same shape with
  `status: unhealthy`. A failing Integration is reported as `failing` but never changes the status code: the
  clinic must still be able to book with every calendar and email provider down, so a vendor outage must not
  restart the container.
- **Do not use `/`.** The apex serves the login page from `web/dist`, which returns `200` whether or not the
  database answers — a healthcheck on `/` passes on a container that cannot serve a single request.

**What an Integration state means.** `disabled`, `enabled` or `failing`, read from the Integration's **last**
attempt and nothing else — counting every source that actually attempted it: the clinic's own work (the
Provider State row with the greatest `updated_at` for a calendar, the newest Delivery row for email) and a probe
fired from the admin test console (the newest row in `probe_objects` for that Integration). A probe is an
attempt, and it is the one an operator makes precisely when they are asking whether a configuration works, so
fixing a wrong CalDAV path and watching the probe go green turns `failing` back into `enabled` on the next poll.
`failing` therefore clears itself on the next successful attempt of any kind, and one failure that later work
succeeded past — a reminder Resend refused once and never retried, say — is history rather than a state. If the
state looks wrong, look at the attempts, not at the flag: there is no flag.

**This is a real platform step.** Railpack has no healthcheck field at all (`railpack.json` validates with
`additionalProperties: false`), so the check cannot live in this repository. It is declared on the platform side,
against the port in the image. Nothing else about the deploy is configured there.

The body is deliberately value-free: no key, no password, no connection string, no provider URL, no calendar id.
`/api/health` is public on purpose so a healthcheck can reach it before anyone logs in.

## What a deploy does not do

What a deploy *does* is build the image and start the process. Everything below stays outside it:

- **It does not provision or administer PostgreSQL.** The database is managed by the platform (Dokploy) and
  reached over its internal service hostname; the app creates and updates its own *tables*, never the server.
- **It does not run a separate migration step.** The server migrates itself on boot (step 3). `npm run db:migrate`
  exists for local work — the seed needs the tables to exist first — and is not part of a deploy.
- **It does not seed demo data.** `npm run db:seed` (and `npm run db:reset`) are local conveniences; a deployment
  starts with whatever data the database already holds.
- **It does not provision or administer Baikal** (or Google Calendar). Baikal is an externally hosted server with
  a user and a calendar collection that must already exist; the block only says where they are.
- **It does not create the Google service-account key file.** It is gitignored by design, so it has to reach the
  container some other way if that block is enabled — see the Google block above.
- **It does not run the test or E2E suites.** `npm test` and `npm run check` are local/CI commands, and
  `npm run test:e2e` has its own prerequisites (Docker and a reachable PostgreSQL) — none of that is part of
  deploying.
- **It does not backfill or reconcile calendar state.** Bookkeeping rows (`provider_states`, `deliveries`) accrete
  as appointments change, and an appointment with no per-provider row is a normal state. There is no sweep job:
  if a provider is down for *every* touch of an appointment, that appointment's object is never healed by a later
  run. This is a recorded limitation, not a promise.
- **It does not configure the platform**: not the build path, not the port mapping, not the healthcheck, not TLS
  or the public hostname. Those are declared once on the platform, per the next section.

## The single-instance constraint

**Run exactly one instance.** Boot-time migration and the in-process reminder job both assume one process; two
replicas behind the platform break both assumptions:

- both replicas run the migrations at once, against the same database, at every deploy. That is a race no code
  here arbitrates.
- each replica runs its own reminder job on its own timer, so every reminder is attempted twice per window.

The reminder **claim** narrows the second one: it is a single statement —
`UPDATE appointments SET reminder_sent_at = now() WHERE appointment_id = $1 AND reminder_sent_at IS NULL AND status IN ('Pending','Confirmed') RETURNING appointment_id`
— so two racing processes cannot both win it, and the loser delivers nothing. That makes a duplicate *delivery*
hard and it is the whole of the once-only guarantee, but it does **not** make a multi-replica deployment
supported: the migration race is untouched, the second replica still runs a job whose work is (mostly) skipped,
and the at-most-once choice means a crash between claim and send loses a reminder rather than duplicating one.
Scale up the database, not the app.

## Rollback

**Reverting to the previous image is safe.** The migrations this change adds are additive: two new tables
(`provider_states`, `deliveries`), each with its own enum type. No column is dropped, renamed or narrowed, no
existing table changes shape, and the Google event-id field the older code depends on is untouched. Older code
ignores the new tables; the boot-time migrator sees the recorded versions and does nothing. Revert the image and
redeploy.

**Migrations are forward-only**, so that safety is a property of *additive* migrations rather than of reverting:

- A future migration that drops, renames or narrows something is **not** reversible by an image revert — the old
  code would start against a schema that no longer has what it reads. Such a change needs its own plan (a
  compatibility release, or a restore), and the commit that adds it is where that plan belongs.
- Schema changes should stay additive for exactly this reason.

**External-state caveat — the accepted cost of reverting.** Bookkeeping lives in this database; the objects
themselves live in Google Calendar and Baikal. Reverting the image does not touch them: appointments already
written to a calendar stay there, and the previous code does not know about `provider_states`, so it will not
clean those objects up. Expect calendar entries for cancelled or completed appointments written by the newer
code to survive the rollback, and remove them by hand if that matters. This is accepted, not a defect.

## Prerequisites and a clean deployment

Before the first deploy, an operator needs:

1. **A PostgreSQL** the container can reach, with a connection string for a role that may create the objects the
   migrations describe (tables, types, indexes) plus the `drizzle` bookkeeping schema and table. The platform
   manages that server; the app only creates and updates its own tables and types.
2. **A complete calendar block in production** — a whole Google Calendar block or a whole Baikal block, or both.
   Where the app is going must already exist: a Google calendar shared with the service account, or a Baikal user
   and calendar collection. The process refuses to start in production with neither.
3. **A complete email block if patient email is wanted** — `RESEND_API_KEY` and `EMAIL_FROM` on a verified domain.
   Leave both blank to deploy without email; nothing else depends on it.
4. **A `JWT_SECRET`** generated for this deployment, e.g.
   `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. Production refuses the example.
5. **The platform side declared once:** build path `aurora/`, container port **3000** mapped, and the healthcheck
   above. A build host with a BuildKit daemon.

Then, from a clean checkout — the whole procedure is a push:

1. Set `DATABASE_URL`, `JWT_SECRET`, and the calendar and email blocks as environment variables on the platform.
   `NODE_ENV=production` and `PORT=3000` come from the image.
2. Deploy the branch. The platform builds `aurora/` with the committed definition and starts
   `node server/src/index.ts`.
3. Read the startup log: `[1/6]` through `[6/6]`, with the Integrations block at step 2 showing what is on and
   what is off. This is the confirmation — one line per Integration.
4. Call `GET /api/health` on the container's port. Expect `200` and `status: ok`.
5. Open the site and sign in with an existing account. A deploy creates no users: a fresh database holds none
   until someone registers a patient or demo data is seeded deliberately with `npm run db:seed` against that
   database — a separate command, never a deploy step.

No undocumented step sits between 1 and 5: nothing in the repository asks to be typed into a dashboard except the
build path, the port mapping and the healthcheck; the schema is created by the process; and a wrong environment
fails the boot with the variable named instead of starting into a broken state.

The end-to-end suite is *not* part of this. `npm run test:e2e` (from `aurora/`) needs Docker and a reachable
PostgreSQL of its own, since it brings up a throwaway database, a CalDAV container and a Resend stand-in.
