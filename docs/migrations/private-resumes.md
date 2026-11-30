# Review guide: making existing resumes private

Plain-language guide for the `migrate:private-resumes` script in the "Lock down resume access" PR.

## What problem this fixes

Every resume and portfolio file was stored in Cloudinary as a **public** file. Anyone who had (or guessed, or found in a forwarded email or a browser history) the link could open a candidate's resume without logging in.

## What the code change does (no database change needed for this part)

- **New uploads are login-only.** They are stored as Cloudinary `authenticated` files, which Cloudinary serves only with a signature, in any form. The stored address does not open the file; it answers "401 Unauthorized". (An earlier version of this PR used Cloudinary's `private` type. Security found that `private` only protects the original file: adding `fl_attachment` to the address still opened it. `authenticated` closes that.)
- **People open files through our API.** The app now shows `https://<api>/api/v1/ats/candidates/<id>/files/resume` instead of the Cloudinary address. That route requires a login and the same permission as viewing the candidate (`candidates: read`, ATS access; permanently ineligible candidates are admin-only). The server fetches the file from Cloudinary with a link that expires after 60 seconds and never leaves the server.
- **The frontend needs no change.** It already sends the login token when a resume link points at our API.
- **New required setting: `API_PUBLIC_URL`.** This is the public address of the backend, with no path (for example `https://ats-api.example.com`). The server will not start without it.

## What the migration changes in the database

Only the `candidates` collection, and only two fields:

| Field | Before | After |
|---|---|---|
| `resumeUrl` | `https://res.cloudinary.com/<cloud>/raw/upload/v123/ats/resumes/abc.pdf` | `https://res.cloudinary.com/<cloud>/raw/authenticated/v123/ats/resumes/abc.pdf` |
| `portfolioFileUrl` | same pattern, `ats/portfolios/` | same pattern, `authenticated` |

Only the word `upload` (or `private`, for the few test files made by the earlier version of this PR) becomes `authenticated` (the version number can change too). Nothing is deleted. External links (for example a Behance portfolio link) are not touched.

The migration also adds one new collection, `migration_private_resumes`. It keeps one record per moved file (candidate, field, old URL, new URL), and the undo reads it.

In Cloudinary, each public or `private` file in `ats/resumes/` and `ats/portfolios/` changes to `authenticated`. That includes old files no candidate points to any more (for example the previous resume of someone who applied again). No file is deleted or copied.

## How to run it (TEST only; prod needs Tauhid's explicit go-ahead)

Run from the backend folder, with `.env` pointing at the database you mean:

```bash
pnpm migrate:private-resumes                                       # 1. dry run: lists what it would move, changes nothing
pnpm migrate:private-resumes --apply --confirm-db=ats-crm-test      # 2. apply
pnpm migrate:private-resumes --undo --confirm-db=ats-crm-test       # undo, if ever needed
```

- The script prints the database name and Cloudinary cloud before it starts.
- `--confirm-db` must match the name of the connected database. If it doesn't, the script stops before changing anything.
- You can safely run it again, because files that were already moved are skipped.
- `--candidate=<id>` limits it to one candidate, for testing.

**Order matters:** deploy the new code first, then run the migration. If you run it with the old code, resumes stop opening in the app until the new code is live.

Test numbers: an earlier dry run printed "43 candidate files and 49 unreferenced files", but that second number was wrong: it counted files candidates still use. That dry-run counting bug is fixed. Security's inventory of the test cloud puts the real figure at about 42 candidate files and about 6 unreferenced ones. Re-run the dry run for the exact current numbers before applying.

## How to check it worked

1. Open a candidate in the app. The resume preview and Download should still work.
2. Copy an old Cloudinary resume link (from the dry-run output or the database) and open it in a private browser window. It should show an error, not the resume.
3. Open `https://<api>/api/v1/ats/candidates/<id>/files/resume` in a private window (not logged in). It should answer 401.

## Undo (tested)

`--undo --confirm-db=<db>` reverses everything:

- It makes every file it moved public again.
- It sets each candidate's field back to the exact old URL, but only if nobody changed that field since. If someone did, the script prints a NOTE and leaves the field alone. (Files that were `private` before get their new public URL.)
- It also makes public any resume a candidate points at that was uploaded **after** the new code went live, because the old code can only show public files. A login-only file that no candidate points at any more stays login-only; the old code never shows it. Use this if the code is rolled back.
- It deletes the records in `migration_private_resumes`.

**Known delay:** after an undo, Cloudinary's CDN can keep showing "not found" on an old public link for a few minutes. In testing it took about 3.5 minutes. The file itself is restored immediately, and the new code's file route works right away because it bypasses the CDN.

## How it was tested (first version, `private` type)

The test ran on 30 Nov against the test database `ats-crm-test` and the test Cloudinary cloud `qrojy8p0` on Tauhid's Mac. It used a throwaway candidate that was deleted afterwards, and the whole database was only dry-run. The check script is at `_resume-lockdown/live-check-private-resumes.ts`. All checks passed:

- Before migration: no login → 401; no `candidates` permission → 403; CRM-only user → 403; allowed user → 200 with the exact file bytes, sent as an attachment with `no-store`.
- Apply: the stored URL became private and unsigned, the old public link → 404, the private URL → 401, and the allowed user still got the file. A wrong `--confirm-db` was refused, and running it a second time changed nothing.
- New uploads are private and unsigned, return 401 without login, and the server can read and delete them.
- Undo: the URL was restored exactly, the file was public again (the CDN took 213s), the backup record was removed, and the file route returned 200.
