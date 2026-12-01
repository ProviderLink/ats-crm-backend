# Review guide: making existing email attachments private

Plain-language guide for the `migrate:private-email-attachments` script in the "Make emailed-in attachments private" PR.

## What problem this fixes

Files that candidates send by email (and files recruiters attach to emails they send) were stored in Cloudinary as **public** files, in the `ats/email-attachments/` folder. Anyone with the link could open them without logging in. Candidates often email resumes, IDs and clearances, so this is the same problem the resume lockdown fixed.

## What the code change does (no database change needed for this part)

- **New files are login-only.** They are stored as Cloudinary `authenticated` files, exactly like resumes since the resume lockdown. The stored address does not open the file.
- **People open files through our API.** The app now shows `https://<api>/api/v1/ats/emails/<email id>/attachments/<number>` instead of the Cloudinary address. That route needs a login, ATS access and the `emails: read` permission (the same as reading the email). The server fetches the file with a 60-second link that never leaves the server.
- **Sending and forwarding still work.** When an email with a stored file is sent, the server downloads the file and gives Resend the file itself, not a link. Forwarding an email reuses the original's files. The send form refuses any other stored file (for example a resume address), so it can't be used to mail out files by guessing their address.
- **Small frontend change** (ats-ui PR): the download buttons now fetch the file with the login token, the way resume downloads already do.
- **No new settings.** It uses `API_PUBLIC_URL`, which is already set for the resume lockdown.

## What the migration changes in the database

Only the `emails` collection, and only the `url` inside each item of `attachments`:

| Field | Before | After |
|---|---|---|
| `attachments[].url` | `https://res.cloudinary.com/<cloud>/raw/upload/v123/ats/email-attachments/cv.pdf` | `https://res.cloudinary.com/<cloud>/raw/authenticated/v124/ats/email-attachments/cv.pdf` |

Only the word `upload` (or `private`) becomes `authenticated`, and the version number can change. File names, sizes, other fields and the emails' "last updated" times are not touched. Nothing is deleted. Links that are not in our Cloudinary (for example Resend's temporary links for files too big to keep) are not touched.

A forwarded email lists the same file as the original, so the script moves each file once and updates every email that lists it.

It also adds one new collection, `migration_private_email_attachments`, with one record per moved file (old addresses, new address, which emails listed it). The undo reads it.

In Cloudinary, each public or `private` file in `ats/email-attachments/` becomes `authenticated`, including files uploaded in the send form but never sent. No file is deleted or copied. No other folder is touched.

## How to run it (TEST only; prod needs Tauhid's explicit go-ahead)

Run from the backend folder, with `.env` pointing at the database you mean, **after the new code is deployed**:

```bash
pnpm migrate:private-email-attachments                                     # 1. dry run: lists what it would move, changes nothing
pnpm migrate:private-email-attachments --apply --confirm-db=<db> --email=<id>   # 2. optional: one email first
pnpm migrate:private-email-attachments --apply --confirm-db=<db>           # 3. everything
pnpm migrate:private-email-attachments --undo --confirm-db=<db>            # undo, if ever needed (without --confirm-db it is a dry run)
```

- The script prints the database name and Cloudinary cloud before it starts.
- `--confirm-db` must match the connected database's name, or the script stops before changing anything.
- Safe to run again: files already moved are skipped. If it stops half way (for example a network error), just run it again.
- `--email=<id>` limits it to the files of one email, for testing. Other emails that list the same file are updated with it.

**Order matters:** deploy the new backend and frontend first, then run the migration. With the old code, moved files would stop opening in the app.

## How to check it worked

1. Open an email with an attachment in the app and click Download. The file should download.
2. Open an old Cloudinary attachment link (from the dry-run output) in a private browser window. It should show an error, not the file.
3. Open `https://<api>/api/v1/ats/emails/<id>/attachments/0` in a private window (not logged in). It should answer 401.
4. Forward an email that has an attachment to your own inbox. The file should arrive.

## Undo

`--undo --confirm-db=<db>` reverses everything:

- It makes every file it moved public again, and puts every email's old address back exactly. (Files that were `private` before get their new public address.)
- It also makes public any attachment that emails list and that was stored **after** the new code went live, because the old code can only show public files.
- It deletes the records in `migration_private_email_attachments`.
- After an undo, Cloudinary's CDN can keep showing "not found" on an old public link for a few minutes (about 3.5 minutes in the resume test).

The undo is tested by `qa/email-attachments-migration-probe.mjs`, which runs the real script against a throwaway local MongoDB with a stand-in for Cloudinary (dry run, guard rails, one email, full apply, re-run, undo, and a crash half way).

## Rollback of the code

Run the undo first, then roll back the release. If the code is rolled back without the undo, attachments moved by the migration (and any stored after the deploy) won't open in the app until the code is redeployed or the undo is run.
