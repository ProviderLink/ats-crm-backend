# Review guide: ending sessions right away (`tokenVersion`)

Plain-language guide for the database side of the "End sessions on logout" PR.

## What problem this fixes

When someone signs in, the server gives the browser an **access token**, a signed pass that says who they are and what they may do. The server used to trust that pass until it ran out (2 hours), without checking anything else. So after a logout, a deactivation, a role change or a password change, a copied pass kept working for up to 2 hours, still carrying the old role.

## How it works now

- Every user gets one number, `tokenVersion`. It starts at 0.
- Every access token has that number copied into it (`tv`).
- On every request (and every realtime connection) the server looks up the user and compares the two numbers. If they differ, or the user is deactivated or deleted, the request gets "401 Session has ended".
- Ending sessions means adding 1 to the number. That happens on:
  - **logout** (also clears the refresh cookie for that app, as before);
  - **deactivation**, **CRM access revoked**, **client deleted** (its logins; refresh cookies cleared, as before);
  - **password change** and **password reset** (refresh cookies cleared, as before);
  - **role change** and **permission change**.
- For a **role or permission change** the refresh cookie is kept. The app already answers any 401 by quietly asking for a new token, so the user carries on without signing in again, and the new token carries the new rights. Their realtime connection is closed and reopens with the new rights too.
- For the other cases the refresh cookie is gone, so the user has to sign in again.

One side effect to know about: logging out of the ATS also ends the CRM *access token* (they share the number). The CRM keeps its own refresh cookie, so it just gets a new token on its next request. Nobody is signed out of the other app.

## What changes in the database

Only the `users` collection, and only one new field:

| Field | Before | After |
|---|---|---|
| `tokenVersion` | not there | a whole number, 0 or more |

- **No migration to run.** The field is written the first time a user logs out or is changed. A user without it counts as 0, and a token without `tv` counts as 0, so **nobody is signed out by the deploy itself**.
- No other field changes, nothing is deleted, no index is added (the check looks users up by `_id`, which is always indexed).
- The field is never sent to the browser.

Cost: one quick lookup by `_id` per signed-in request.

## How to check it worked (on TEST)

1. Sign in to the ATS. In the browser dev tools (Network tab), copy the `Authorization: Bearer …` header of any request.
2. Click Log out.
3. Send any API request with that copied header (for example `curl -H "Authorization: Bearer <token>" https://<api>/api/v1/shared/settings`). It should answer **401** with `AUTH_TOKEN_REVOKED`. Before this PR it answered 200.
4. As an admin, change another test user's role while they are signed in. Their next click should still work (no sign-out), and the screen should reflect the new role.
5. Deactivate a signed-in test user. Their next click should send them to the sign-in page.

## Undo (tested)

Rolling back is just deploying the previous code. The old code ignores `tokenVersion`, so the field can stay. If you also want the field gone:

```bash
pnpm undo:token-version                                  # dry run: counts users that have it
pnpm undo:token-version --apply --confirm-db=<db name>   # removes the field from every user
```

- `--confirm-db` must match the connected database name, or the script stops before changing anything.
- Safe to run more than once.
- **Only run it after the old code is back.** With the new code still live, clearing the number would let tokens that were ended earlier (and have not expired yet) work again.

What was tested: the undo function's dry run, apply and second run are covered by the automated tests (`src/shared/utils/sessionRevocation.test.ts`, "undo script") against a stand-in for the users collection. It has not yet been run against a real MongoDB; QA can run it on the test database.
