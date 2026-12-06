# Workflows

Three flows carry the behaviour this system was built around. They are drawn as sequence diagrams because the
interesting part of each is not *what* happens but *when* — which steps share a transaction and which must not,
where a claim is taken, and where an external provider may fail without taking anything else down.

The rest of a clinic day is a status change on an appointment: a patient books (flow 1), is reminded (flow 2),
checks in, is called in, has the visit recorded. Check-in, the queue, the odontogram, treatment plans and the
visit record all hang off `PATCH /api/appointments/:id/status` and the record routes, and they notify staff
in-app only. The two moments that leave the system — a calendar event and an email — are what these diagrams
follow.

## 1. Booking

`POST /api/appointments`, for a patient booking themselves or a receptionist booking for one. The slot lock,
every check and both writes are one transaction; the calendar and the notifications happen *after* it commits,
and none of them can undo it.

```mermaid
sequenceDiagram
    autonumber
    participant U as Patient or receptionist
    participant A as Express<br/>POST /api/appointments
    participant DB as PostgreSQL
    participant S as Calendar seam
    participant G as Google Calendar
    participant B as Baikal / CalDAV
    participant N as notify()
    participant R as Resend

    U->>A: schedule_id, service_id, reason
    Note over A,DB: the transaction — all of it commits, or none of it does
    A->>DB: SELECT the slot FOR UPDATE
    A->>A: the slot is Open and in the future, the service and the patient exist
    A->>DB: INSERT the appointment, status Pending
    A->>DB: UPDATE the slot, status Booked
    Note over A,DB: commit — the appointment exists now, whatever happens below

    A->>S: booked(facts)
    par the two halves run together
        Note over A,S: the calendar fan-out
        S->>G: create the event
        G-->>S: event id, or a refusal
        S->>B: PUT the .ics object, If-None-Match
        B-->>S: path and ETag, or a refusal
    and
        Note over A,R: the notifications, and the email
        A->>N: notify the dentist, kind booking-notice
        N->>DB: INSERT the notification — in-app only
        A->>N: notify the patient, kind booking-confirmation
        N->>DB: INSERT the notification
        N->>R: allowlisted, so the same event also emails
        R-->>N: message id, or the reason it refused
        N->>DB: deliveries — sent or failed
    end
    Note over S: per provider 2000 ms, the whole fan-out 3000 ms<br/>a provider never reached is recorded pending, not failed
    S->>DB: provider_states — created, failed, or pending
    Note over S: nothing here throws<br/>a calendar cannot undo the booking
    Note over A,R: one email call is bounded at 3000 ms, one send at 2000 ms<br/>the booking waits for the slower half, not for the sum
    A-->>U: 201, appointment_id, status Pending
```

Two things a reader should take from this diagram. The commit happens before any external work, so a provider
that is down, slow or refusing cannot cost the clinic a booking — the response is still `201`, and the failure
is a `failed` Provider State row that the next lifecycle touch retries. For a create that touch is the next
status change that keeps the appointment going ahead (`Pending` → `Confirmed` or `Checked In`), and it re-asks
only the providers whose row is still due, so a calendar that did get the event is not asked again. A failed
removal is retried the same way, by the next removal. The calendar fan-out and the notifications run
*concurrently*, each inside its own bound, so what the patient waits for is the slower half rather than the two
added together — which is why a mailbox that hangs costs the booking a bounded few seconds and never the sum of
every provider's timeout. And the patient's confirmation is one event on the chokepoint: `notify()` writes the
in-app row for every kind and only then decides, from the allowlist, whether that same event also reaches an
inbox.

The same lifecycle touch that retries a due calendar create also re-attempts a booking confirmation that
failed: the appointment is still going ahead and the patient was never told. It is targeted the same way — only
a failed confirmation for that appointment, as a *new* Delivery row (a Delivery is one attempt; the failed row
keeps its reason) — so a provider blip costs one confirmation, not a permanent one, and nothing is ever resent
in bulk. Reminders and cancellations are deliberately not retried: the reminder is claimed at most once, and a
cancellation is the appointment's end.

## 2. The reminder job

A timer inside the process, running every `REMINDER_INTERVAL_MINUTES` (default 15; a fraction such as `0.1` —
six seconds — is allowed down to `0.05`, so a local stack can exercise this path in seconds) and looking
`REMINDER_LOOKAHEAD_HOURS` ahead (default 24). The row is *claimed* before anything is delivered, which is what
makes "reminded exactly once" true across a restart, an overlapping run or a second process.

```mermaid
sequenceDiagram
    autonumber
    participant T as Reminder job<br/>setInterval
    participant DB as PostgreSQL
    participant N as notify()
    participant R as Resend

    T->>DB: SELECT appointments due — Pending or Confirmed,<br/>reminder_sent_at NULL, start inside the window
    loop each due appointment
        T->>DB: UPDATE appointments SET reminder_sent_at = now()<br/>WHERE id = … AND reminder_sent_at IS NULL<br/>AND status IN Pending, Confirmed RETURNING id
        alt one row returned — this run owns it
            T->>N: notify the patient, kind reminder
            N->>DB: INSERT the notification
            N->>R: the same facts, by email
            R-->>N: message id, or the reason it refused
            N->>DB: deliveries — sent or failed
        else no row — another run already claimed it
            T->>T: skip the row, deliver nothing
        end
    end
    Note over T,DB: a later run re-reads reminder_sent_at and never selects the row again
```

The claim is the whole of the guarantee: it is one statement whose `WHERE` clause says "not reminded yet", so
two runs cannot both win it — the loser waits on the row lock, re-reads, and is told to deliver nothing. The
trade is deliberate: a claim taken and then lost to a delivery failure is *not* retried (the failed Delivery
row is the record, and the patient keeps the in-app notification), because a duplicate reminder is something
the patient sees while a missed one is not. The in-app message and the email are built from one fact set, so
the two channels cannot describe different appointments.

## 3. Calendar lifecycle

Four commands, one targeted retry of the create they can leave due, and one small closed set of states per
appointment per Calendar Binding. `failed` means the command is still due — not abandoned — which is why the
next touch retries it: a create on the next status change that keeps the appointment going ahead, a removal on
the next removal. The retry is not a second `booked()`: only a provider whose row says `failed` or `pending` is
re-asked, because `created` already holds the event and `deleted` is terminal and never left, which is also why
a second removal asks the provider nothing.

| State | What it means | How it is left |
|---|---|---|
| `pending` | a command is due, and this attempt has not answered yet | by `created`, `failed` (attempt bound passed), or the budget never reached it |
| `created` | the external object exists and its identity is recorded | by a removal |
| `failed` | the last attempt failed and its reason is recorded; the command is still due | by the next lifecycle touch that re-issues it: a create on the next `Confirmed`/`Checked In`, a removal on the next removal |
| `deleted` | the external object is gone | never |

```mermaid
sequenceDiagram
    autonumber
    participant H as Route handler
    participant S as Calendar seam
    participant P as Provider<br/>Google or Baikal
    participant DB as provider_states

    Note over H,DB: booked — POST /api/appointments, after the transaction committed
    H->>S: booked(facts)
    S->>DB: read the row — no row means this provider was never asked
    alt the appointment is no longer going ahead
        S->>DB: settle deleted — nothing is written when no row existed
        Note over S,DB: an object created before it stopped going ahead is removed first:<br/>deleted only when the removal succeeds, failed with its reason otherwise
    else
        S->>DB: state = pending
        S->>P: create
        alt the provider answered
            P-->>S: external identity
            S->>DB: state = created, identity recorded
        else refused, or the 2000 ms attempt bound passed
            S->>DB: state = failed, reason recorded
            Note over DB: still due, not abandoned<br/>a confirmation or check-in retries it
        end
    end

    Note over H,DB: retry — PATCH /api/appointments/:id/status to Confirmed or Checked In, after the write committed
    H->>S: retryDueCreates(facts)
    S->>DB: read each provider's row
    alt the row says failed or pending
        S->>P: create — the same command, inside the same 2000 ms bound
        P-->>S: external identity, or a refusal
        S->>DB: state = created, or failed with the reason
    else created, deleted, or no row at all
        S->>S: no provider call — already in step, terminal, or never asked
    end

    Note over H,DB: cancelled — PATCH /api/appointments/:id/cancel, after the transaction committed
    H->>S: cancelled(id)
    alt the row already says deleted
        S->>S: no provider call — deleted is terminal
    else an identity is recorded, or the appointment still carries a Google event id
        S->>P: remove(identity)
        P-->>S: done, or a refusal
        S->>DB: state = deleted, or failed with the identity kept
    else nothing was ever written
        S->>DB: no row, or a failed create settled to deleted — cancelled, so nothing is wanted
    end

    Note over H,DB: completed — PATCH /api/appointments/:id/status to In Progress or Done
    H->>S: completed(id)
    S->>P: remove — the calendar shows what happened, not what was planned
    Note over S,DB: In Progress then Done is two commands:<br/>the second finds deleted and does nothing

    Note over H,DB: dentist deleted — DELETE /api/dentists/:id, before the cascade runs
    H->>S: dentistDeleted(every appointment id that dentist owns)
    loop each appointment id
        S->>P: remove
        S->>DB: state = deleted, or failed
    end
    H->>DB: then the user row goes and the cascade removes the appointments

    Note over S,DB: a removal that failed is still due — the next removal re-attempts it with the identity kept
    Note over S,DB: bounds — 2000 ms per provider, 3000 ms for the fan-out<br/>a provider the budget never reached is pending: due, and not blamed
    Note over H,DB: the same touch also re-attempts a failed booking-confirmation,<br/>in parallel with the create retry and inside the same order of bound
```

Four details this diagram is here to make visible:

- **A retry is targeted, never a second booking.** Only a `failed` or `pending` row is re-asked, so the healthy
  provider that already has the event is not called twice and a duplicate event cannot be written. The status
  guard is the one a booking uses, read at attempt time, so a `Cancelled`, `In Progress` or `Done` appointment
  gets no event written for it however often the retry runs.
- **The bound is per provider and per command.** A provider that accepts the connection and then says nothing
  is abandoned at 2000 ms and its row is settled `failed` with the bound named in the reason; the whole fan-out
  is capped at 3000 ms, so a second hung provider gets only what is left of the budget and a provider it never
  reached is recorded `pending` rather than being blamed for a failure it was not given.
- **`deleted` is a no-op, not a second attempt.** The ordinary `In Progress` → `Done` progression issues the
  completion command twice; without the guard the second call would ask a provider to delete what it has
  already deleted, and a `410` would turn a settled row into a `failed` one the health endpoint reports.
- **Deleting a dentist is ordered, not cascaded.** The events are removed from every calendar *before* the
  database cascade destroys the appointments and the Provider State rows that make them findable. Afterwards
  there is nothing left to look them up by, which is why the order is the whole point of that command.

Where all this becomes visible to a person: `GET /api/appointments/:id/providers` returns each provider's
state, identity and last error for one appointment (a missing row means "never attempted", which is normal),
`GET /api/appointments/:id/deliveries` returns every email attempt for that appointment with its outcome and the
reason it failed (a missing row means nothing was attempted, which is normal while email is off), and
`/api/health` reports an Integration as `failing` when its **last** attempt failed, `enabled` when it is on and
its last attempt did not fail, and `disabled` when its configuration block is empty. Last attempt is meant
literally, and it counts every source that attempted the Integration: the Provider State row with the greatest
`updated_at` for a calendar, the newest Delivery row for email, and the newest probe fired at it from the admin
test console — a probe is an attempt too. So a reminder Resend refused once and that is never retried cannot pin
`email` to `failing` after the next message that gets through, and a probe that succeeds after a failed booking
clears a wrong CalDAV path's failure. One failure that later work succeeded past is history, not a state.
