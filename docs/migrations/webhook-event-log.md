# Webhook event log (`processedwebhookevents`): review guide and undo

## What changes in the database

One **new, small collection** called `processedwebhookevents`. Nothing existing
is changed, moved or deleted, and no script needs to be run to deploy.

Each row is one Resend webhook event that the server has already handled:

| Field        | Example                          | Meaning                                   |
| ------------ | -------------------------------- | ----------------------------------------- |
| `_id`        | `msg_2bTq...` (the `svix-id`)    | Resend's id for that event. Unique.       |
| `type`       | `email.opened`                   | The kind of event.                        |
| `status`     | `done`                           | `processing` while being handled, `done` after. |
| `claimedAt`  | `2026-12-02T02:10:00Z`           | When handling (last) started.             |
| `receivedAt` | `2026-12-02T02:10:00Z`           | When it first arrived.                    |

No email addresses, names or email content are stored.

## Indexes

- `_id` is unique by default in MongoDB. That is what makes a repeat of the
  same event fail to insert, so it is skipped.
- `receivedAt` gets a **TTL index** (`expireAfterSeconds: 604800`, 7 days).
  MongoDB deletes each row on its own once it is 7 days old, so the collection
  holds at most about a week of events (a few KB to a few MB).

The app creates the collection and the TTL index by itself the first time it
starts with this code, the same way the existing `cronlocks` and
`publicaicounters` TTL collections were created. Creating an index on a new,
empty collection is instant and does not lock anything else.

## Why

A signed Resend webhook is accepted for 5 minutes. Before this change, anyone
who captured one (for example an "email opened" event) could send it again and
again in that window and each copy added 1 to the opened or clicked count.
Resend's own retries of an event we already handled could also double count.
Now each event id is handled once; repeats of a finished event get a 200
answer marked `duplicate: true` and change nothing.

No event is lost along the way:

- If handling fails with an error, the row is removed, so Resend's retry is
  handled normally.
- If the server stops part way (daily Heroku restart, deploy, crash), the row
  stays `processing`. A copy that arrives while a row is `processing` gets a
  409 answer, which Resend treats as "try again later". Once a row has been
  `processing` for more than 2 minutes it counts as stuck, and the next retry
  (Resend's 5-minute retry) takes it over and handles the event.

## How to check it after deploy (read only)

In MongoDB Atlas > Browse Collections, open `processedwebhookevents`:

- New rows should appear as emails are sent, delivered, opened and clicked,
  almost all with `status: done`. A row stuck at `processing` for more than a
  few minutes means Resend has not retried it yet (check Resend's webhook log).
- Indexes tab should show `receivedAt_1` with "TTL 604800 seconds".
- Rows older than 7 days should not be there (MongoDB's cleanup runs about
  once a minute, so a row can linger a little past 7 days).

## Undo

1. Revert the code (revert the PR and let Heroku redeploy). The old code never
   reads this collection, so leaving it in place is harmless; it empties
   itself within 7 days.
2. Optional, only **after** the revert is live, to remove the collection now:

   ```
   pnpm undo:webhook-event-log                               # dry run, shows row count
   pnpm undo:webhook-event-log --apply --confirm-db=<dbname> # drops the collection
   ```

   `--confirm-db` must match the database the script connects to, so it cannot
   hit the wrong database by accident. Running it again is a no-op.

Do not drop the collection while the new code is live: for the next few
minutes a captured webhook could be replayed and counted once more.
