# ProperlyPR CRM

The CRM for the ProperlyPR sales team. Organizations are imported by CSV, assigned to reps, called through JustCall and moved through the pipeline. Sign-in is limited to `@properlypr.com` Google Workspace accounts, and an admin approves each new user.

Product decisions are in [docs/decisions.md](docs/decisions.md), the code layout in [docs/architecture.md](docs/architecture.md) and the build order in [docs/roadmap.md](docs/roadmap.md).

Stack: Next.js (App Router, TypeScript), Tailwind CSS, Drizzle ORM on Postgres (PGlite locally), Vitest and Playwright.

## Running it

Needs Node.js 24.15 or later. Nothing else to install: without `DATABASE_URL`, the app uses an embedded Postgres (PGlite) stored in `.data/dev/`.

```bash
npm install
cp .env.example .env    # then fill in the values (see comments in the file)
npm run dev             # http://localhost:3000
```

`npm run dev` applies any pending migrations to the embedded database when it first uses it. To use a real Postgres database instead, set `DATABASE_URL` and run `npm run db:migrate`.

PGlite allows one process per data folder, so stop `npm run dev` before running `npm run db:migrate` or `npm run db:seed` against `.data/dev/`. To start over with an empty local database, stop the dev server and delete `.data/dev/`.

## Signing in

Sign-in is "Continue with Google" with a properlypr.com Google Workspace account. Anything else (a gmail.com account, a look-alike domain, a personal Google account that uses a properlypr.com address) is refused on the sign-in page with "Only properlypr.com Google Workspace accounts can sign in."

To sign in locally:

1. In Google Cloud Console (APIs & Services > Credentials), create an OAuth client ID of type "Web application" and add this authorised redirect URI: `http://localhost:3000/api/auth/callback/google`. For a deployed copy, also add `https://<domain>/api/auth/callback/google`.
2. Put the client ID and secret in `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and set `AUTH_SECRET` (see `.env.example` for how to generate one).
3. Set `INITIAL_ADMIN_EMAILS`. The first admins are `waleed@properlypr.com`, `hunza@properlypr.com` and `social@properlypr.com`: the first time each of them signs in, they become an approved admin.
4. `npm run dev` and open http://localhost:3000. You land on `/sign-in`.

Everyone else at properlypr.com who signs in is created as a pending rep and sees "Waiting for approval" until an admin approves them (see "Managing users" below). A disabled user is signed out and told so on the sign-in page.

In production, also set `AUTH_URL` to the app's public URL (or `AUTH_TRUST_HOST=true` behind a trusted proxy).

The end-to-end tests don't use Google: `npm run test:e2e` starts its own server with `E2E_AUTH_STUB=1`, which adds a test-only sign-in form. Production builds ignore that variable.

## Managing users

Admins manage people in **Settings > Users** (`/settings/users`). Reps who open it see "Admins only".

- **Approving someone.** When a properlypr.com colleague signs in for the first time, they appear under "Waiting for approval", and admins see a count on Settings in the sidebar and on Today (it updates without a refresh). Choose **Approve as rep** or **Approve as admin**. Their "Waiting for approval" page moves on to Today by itself within a few seconds. **Reject** turns the sign-up down with an optional reason: the account is disabled, so signing in again tells them so rather than putting them back in the queue.
- **Adding someone ahead of time.** **Add user**, enter their properlypr.com address and pick Rep or Admin. They get straight in the first time they sign in with Google. Any other address (gmail.com, a look-alike domain) is refused.
- **Changing someone.** Each person's **Actions** menu has Make admin / Make rep, Allow assigning reps / Stop assigning reps (lets a rep use Assign rep on their own and unassigned leads), Disable (signs them out at once and keeps their leads and history), Re-enable, and Remove (only for accounts with no activity, such as an address added by mistake; anyone else is disabled instead).
- **Safety rails.** You can't demote, disable or remove yourself, and the last admin can't be demoted, disabled or removed, so there is always someone who can manage users.
- **History.** The bottom of the page lists the latest approvals and changes, and who made them.

## Checks

| Command | What it does |
| --- | --- |
| `npm run check` | lint, typecheck, unit tests and production build; every change must pass it |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript |
| `npm test` | Vitest unit and integration tests (`tests/unit/`), each file on a fresh in-memory database |
| `npm run test:e2e` | Playwright end-to-end tests (`tests/e2e/`) on a phone and a desktop viewport. Starts its own server on port 3100 with an in-memory database |
| `npm run live:smoke` | With `DATABASE_URL` set to a Postgres database: checks that live updates cross server instances (two Postgres LISTEN connections, events within 2 seconds after a warm-up, or `LIVE_SMOKE_WITHIN_MS`). Writes nothing. See `docs/deployment.md` |

Before the first `npm run test:e2e`, install the browser once: `npx playwright install chromium`.

### Live updates

Changes show on everyone's open screens without a reload. With `DATABASE_URL` set, each server instance listens on Postgres (`LISTEN/NOTIFY`), so this works with several instances; without it (the embedded database) one process delivers them itself. Nothing to configure. `LIVE_TRANSPORT=inprocess` turns the Postgres part off for debugging a single instance. Details in `docs/architecture.md`, "Live updates".

### JustCall webhook

When a rep sets a disposition on a call in JustCall, JustCall posts it to `POST /api/justcall/webhook`, and the lead with that phone number moves to the matching status on every open screen, with no reload. Calls whose number is on no lead, or on several, are listed in **Review** for admins and for the rep who made the call, with the number, direction, agent, time, duration, disposition, notes and a link to JustCall's recording. There they sort each call out: **Attach to lead** (pick one of the organizations with that number, or search; the call's disposition then applies exactly as if JustCall had matched it, and the lead's timeline says who attached it), **Add organization from this call** (the Add organization form with the number filled in; saving attaches the call to the new organization), **Wrong number** (nothing on any organization changes) or **Mark resolved**. If two people act on the same call, the second is told it was already sorted out. Which disposition sets which status is in `src/lib/justcall-dispositions.ts`: the team's "ProperlyPR Sales" list from JustCall → Settings → Call Dispositions (the list name JustCall puts in front, "ProperlyPR Sales: No Answer", is ignored); renaming a code in JustCall needs a change there. "Wrong / Bad Number" also puts the number on **Review** so someone fixes or removes the phone. Incoming calls nobody answered are not put on Review: they are on **Calls** under **Missed** for someone to call back, and one from a lead's number goes on that lead's timeline ("Missed call from …").

When JustCall's AI has written up a call (the "Call AI report generated" event), the AI notes, sentiment and transcript are stored on the call and appear on **Calls** and on the lead's Calls panel, without a reload. A report that arrives before the call itself waits for it.

Two environment variables:

- `JUSTCALL_WEBHOOK_SECRET`: the **API Secret** of the team's JustCall API key (JustCall: profile icon → APIs and Webhooks). JustCall signs every delivery with it. Without it the webhook answers 503 to everything.
- `JUSTCALL_WEBHOOK_URL`: the exact URL registered in JustCall, e.g. `https://crm.properlypr.com/api/justcall/webhook`. It is part of what JustCall signs. If unset, the URL in the delivery is used.

How to register the webhook in JustCall, and which events to subscribe to: `docs/deployment.md`, "JustCall webhook". How it works: `docs/architecture.md`, "JustCall". Locally there is nothing to set up; the tests sign deliveries themselves.

### Export to JustCall

**Export to JustCall** sends leads to JustCall as contacts, so a rep calling from JustCall's apps sees the organization and the person instead of a stale name from an older import. It is in the bulk bar of **Organizations** and **Interested leads** (select rows), and in the **JustCall** row of a lead's record and slide-over, which then says "In JustCall since Dec 20, 2026, 3:10 PM ET" (and offers **Update in JustCall**). Everyone exports the leads they can see. **Do-not-call leads, and leads paused because their phone matches a do-not-call lead, are never sent**: the server refuses them even when selected, and the result lists them as skipped with the reason, together with leads without a phone and any JustCall error. Exporting again updates the same JustCall contact rather than adding another. What is sent: the person's name (or the organization's), the organization as company, the phone with +1, the working email when email is allowed, and a note "ProperlyPR CRM · status · rep" with the record's link; nothing else. Details in `docs/architecture.md`, "Export to JustCall".

Two more environment variables, needed only for this:

- `JUSTCALL_API_KEY` and `JUSTCALL_API_SECRET`: the team's JustCall API key and secret (the same API Secret as `JUSTCALL_WEBHOOK_SECRET`). Without them, Export to JustCall says "JustCall export is not set up on this server". With them in your `.env`, `npm run dev` exports to the **real** JustCall account; the tests never do (Vitest replaces `fetch`, and the Playwright server uses a fake JustCall at `/api/test/justcall`).

### Calling through JustCall

**Call** on a lead's record, its slide-over and Today's **Next up** opens JustCall with the number filled in: JustCall's web dialer in a small window on a computer (sign in to JustCall in the same browser first), the JustCall app on a phone. The rep presses dial in JustCall; the call and its disposition come back through the webhook as before. The lead's timeline says "Call started by Sehar through JustCall". The number stays on screen as plain text for anyone who dials by hand, and there are no phone-app (`tel:`) links any more. **Do-not-call leads, and leads paused because their phone matches a do-not-call lead, have no Call button, and the server refuses them** even if asked directly; so does a lead with no phone. Nothing to configure in the CRM (no key is used: JustCall's API can't start a call for a person, so the CRM opens JustCall instead). In `npm run dev`, Call opens the real JustCall; the Playwright server opens a fake at `/api/test/justcall/dialer`. Details in `docs/architecture.md`, "Click-to-call (unit 2.6)"; what each rep needs in JustCall in `docs/deployment.md`, "Click-to-call through JustCall".

## Database

| Command | What it does |
| --- | --- |
| `npm run db:generate` | Generate a migration in `drizzle/` after changing `src/db/schema.ts` |
| `npm run db:migrate` | Apply migrations to Postgres (`DATABASE_URL`) or the embedded database |
| `npm run db:seed` | Load mock data for development (see below) |
| `npm run db:wipe` | Delete every organization, lead, timeline entry, import batch and review item, keeping the users (see below). Refuses without `-- --yes-delete-all-records` |

Commit the generated files in `drizzle/`. Never commit `.env` or `.data/`.

### Mock data

`npm run db:seed` (with `npm run dev` stopped) migrates the database and loads 60 organizations, each with one lead: the six rows of the sample CSV in `docs/samples/` plus generated New Jersey nonprofits and small businesses. They cover every status and work tab, every rep and some unassigned leads, with due dates and agreed call-back times around today (US Eastern), a status history for each lead, a do-not-call lead that has since moved to another status, two organizations sharing a phone number, and two Review items. Every do-not-call lead has the timeline entry that marked it (who, when and why), so **Do Not Call** is filled in. Two more organizations are in **Trash**: Bayonne Chess Club, which Sehar moved there herself (she can restore it), and Union City Auto Detailing, unassigned and moved there by Waleed (only admins can restore it). The team is the three first admins (`waleed@`, `hunza@`, `social@properlypr.com`), and two approved reps, Sehar and Eman.

Running it again changes nothing (every row has a fixed id). It refuses to run when `NODE_ENV=production`. The seeded users can't sign in with Google until they really have properlypr.com accounts; sign in as one of the first admins to see everything.

### Clearing the records before real data (`db:wipe`)

`npm run db:wipe` empties the CRM's records so the real spreadsheet can be imported into a clean database. It deletes every organization (Trash included), lead, timeline entry, import batch and review item. It keeps the users exactly as they are: accounts, roles, approvals, the "Can assign reps" permission and the user-management history, so nobody has to be approved again.

```bash
npm run db:wipe                                  # deletes nothing: prints what it would delete, exits with code 1
npm run db:wipe -- --yes-delete-all-records      # deletes it
```

- It deletes only when given exactly `--yes-delete-all-records` (after npm's `--`) and nothing else. Without it, or with anything else, it prints the number of rows per table it would delete and deletes nothing.
- With the flag it prints the database it is working on and the counts per table, then deletes them all in one transaction: everything goes, or nothing does. Writes from the app wait until it has finished.
- It works on whichever database is configured, like `db:migrate`: Postgres when `DATABASE_URL` is set, otherwise the embedded database in `.data/dev/` (stop `npm run dev` first).
- It is a command-line script only. Nothing in the app can run it.
- There is no undo. For a hosted database (staging or production on Railway), see `docs/deployment.md`, "Running migrations or the seed against a hosted database".
- Screens that are open while it runs still show the old rows until they are reloaded.

## Using the workspace

- **Today** is the day in Eastern time: who to call next, agreed call-back times on a day rail, what is due, overdue follow-ups and what changed today.
- **Organizations** has a table (sort, filter, search, saved views, bulk status and rep changes, **Export to JustCall**, Download CSV of the current filter) and a board (`?view=board`): drag a card to another column on a computer, or use **Move to** on a phone. **Interested leads** is the same table limited to the warm statuses: Interested, Requested more info, Email requested and Meeting booked.
- **Add organization** (on Organizations) adds one by hand: the same fields as editing an organization, plus phone and emails. It starts as New, assigned to you (admins and people with "Can assign reps" can pick anyone, or nobody). If the CRM already has an organization with the same EIN, the same name and domain, or the same phone, you are warned, with a link to it when it is yours to see, and can still choose **Add anyway**.
- Click any lead to open it in a slide-over: change its status (with a note if you like), add a note, edit its next step, due date, agreed time (Eastern) and work tab, mark it do not call, and see its timeline. **Open full record** shows the same controls with every field of the organization. Do-not-call leads show a banner and have no call or email links, and are left out of CSV downloads.
- **Trash.** **Move to Trash** is at the bottom of an organization's record and in the lead's slide-over (also from a board card); admins can also select several rows in the table and move them at once. Nothing is ever deleted for good: **Trash** (`/trash`) lists what was moved there, by whom and when, with **Restore**. A restored organization comes back with its status, do-not-call flag and timeline as they were. While in Trash it is left out of every list, Today, Review and downloads.
- **Do Not Call** (`/do-not-call`) lists every do-not-call lead you can see, with when and by whom it was marked and why. Phone numbers and emails there are plain text. Only admins can **Clear do not call**, with a reason; the lead goes back to New (or keeps its open status) and the timeline records who cleared it and why.
- **Review** has chips to show one reason at a time.
- **Calls** (`/calls`) lists JustCall's calls, newest first: the organization and contact, direction and number, rep, time (Eastern), duration, disposition, and whether JustCall has a recording, AI notes or a transcript for it. Search by organization, person or phone; filter by rep, dates, disposition or match. Calls that matched no organization or several have a chip that links to Review for the people who can sort them out. Admins see every call; a rep sees the calls they made and the calls on their own and unassigned leads (their own call to another rep's organization shows as "Another rep's organization", without its name). **Download CSV** has the current filter (up to 10,000 rows); calls to do-not-call leads keep their row but leave out the contact, number, call notes, recording and AI notes.
- Each lead's record and slide-over have a **Calls** panel: every call with the lead, with the rep, duration, disposition, notes, a **Recording** link (opens JustCall in a new tab), the AI notes, and the transcript folded away until opened. A do-not-call lead still shows its past calls, with the mark. There is no call button anywhere in Calls.
- **What a rep can do.** Reps see their own leads and unassigned ones, and can work all of them: status, notes, do not call, editing the organization and the working fields, adding organizations for themselves, moving one organization at a time to Trash, and importing CSVs. **Assign to me** on an unassigned lead takes it. Giving a lead to someone else or taking one from another rep needs an admin, or the "Can assign reps" permission. A rep can restore only what they moved to Trash themselves. Clearing do-not-call, moving several organizations to Trash at once, restoring other people's deletions and managing users are for admins.
- Changes made by anyone appear on everyone's screens within a second, without a refresh. Every change shows a toast with **Undo**.
- **Appearance** (in the account area) switches between the system theme, light and dark.

Keyboard shortcuts (press `?` in the app to see them):

| Keys | Does |
| --- | --- |
| `Ctrl K` / `⌘ K` or `/` | Search organizations, people and sections |
| `g` then `t` | Go to Today |
| `g` then `o` | Go to Organizations |
| `g` then `i` | Go to Interested leads |
| `g` then `b` | Go to the pipeline board |
| `?` | Show the shortcuts |
| `Esc` | Close the open panel |

`GET /api/health` returns `{"status":"ok"}` when the app can reach its database.

## Importing organizations

Admins and reps import a CSV from **Organizations > Import CSV** (`/organizations/import`).

1. **Choose a file.** A CSV with the columns of the organizations sheet (see `docs/samples/organizations.csv`): Organization, EIN, Person name, Contact role, Phone, …, Status, Next step, Due date, Agreed time (ET). Column names are matched ignoring case and spaces, the order doesn't matter, and only Organization is required; other columns are ignored. Up to 10 MB (a few thousand rows is fine). A file from **Download CSV** imports as it is.
2. **Check the preview.** Nothing is saved yet. It shows how many rows import cleanly, how many import with something to review (and why: a rep name that matches nobody, no phone, a phone another organization also has), how many organizations are already in the CRM, and which rows are skipped and why (no organization name, a date that can't be read). Below that, the first 20 rows as they will be stored.
3. **Import.** Everything is saved at once, or nothing is if something goes wrong. The summary links to **View imported** (Organizations filtered to this import; the "Imported …" chip on Organizations does the same later) and to **Review**.

What to expect:

- **Every imported lead starts as New.** The file's Status is kept on the lead for reference ("Status in CSV" in the slide-over). A Status (or Work tab) that mentions "Do not call", "Don't call", "No call-back" or "DNC" anywhere in it marks the lead do-not-call, so the CRM never calls, texts, emails or exports it.
- **Reps** are matched by first name to an approved user ("sehar" finds Sehar). If nobody or more than one person has that first name, the organization stays unassigned and appears in Review.
- **Organizations already in the CRM** (same EIN, or same name and domain) aren't added twice: the import only fills in their empty fields and never changes a status or a rep that is already set.
- **When a rep imports**, the file still assigns each row to whichever rep it names. Rows given to another rep go to them and leave the importer's lists; the preview and the result say how many. Organizations that already belong to another rep are left exactly as they are, except that a "do not call" in the file still marks them. The "Imported …" chip lists a rep's own imports (admins see every import).
- Importing never contacts anyone.

**Review** (`/review`) lists what needs a person, grouped by reason. Click an organization to open its lead, fix it, then **Mark resolved** (admins, or the rep the lead is assigned to). JustCall calls that matched no organization or several are sorted out there too (see "JustCall webhook" above).

