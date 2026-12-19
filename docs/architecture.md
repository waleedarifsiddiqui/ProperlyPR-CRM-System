# Architecture

How the ProperlyPR CRM is put together. Product decisions are in `decisions.md`; this file is about the code. Written by the orchestrator acting as lead engineer; update it when a unit changes the shape of the system.

## Overview

A single Next.js application serves the UI, the server actions and the API routes that integrations (JustCall, N8N) call. One Postgres database. One tenant: ProperlyPR. Users are Admins or Reps.

```
Browser (phone or desktop)
   │  React Server Components + Server Actions
   ▼
Next.js app  ──  src/server/*  ──  Drizzle  ──  Postgres (prod) / PGlite (dev, test)
   ▲
   │  HTTPS webhooks (phase 2+)
JustCall · N8N · Twilio · email provider
```

## Folder layout

```
src/
  app/                      Routes (App Router)
    (auth)/sign-in          Public sign-in page
    (auth)/pending          "Waiting for approval" page
    (app)/                  Signed-in, approved users only (layout enforces this)
      today/  organizations/  interested/  calls/  review/  do-not-call/  trash/
      organizations/[id]/   The organization record (unit 1.5)
      organizations/new/    Add organization by hand (unit 1.7)
      settings/users/       Admin user management
    api/                    Route handlers for webhooks and exports
      events/               Live updates (server-sent events), signed-in users only
      account/status/       Where this browser belongs now (approved, pending, signed out)
      leads/[id]/           One lead with its timeline (the slide-over loads this)
      leads/export/         CSV download of the current filter (24 sample columns)
      imports/              CSV import: POST the file to preview it or import it (admins)
      search/               Command palette search
      test/seed, test/fixtures, test/users   Test-only (see "Test-only routes")
    actions/leads.ts        Server Actions: change status (one or bulk, with an optional note),
                            add note, edit the working fields, mark do not call, assign rep
    actions/users.ts        Server Actions for Settings → Users
    actions/review.ts       Server Action: mark a review item resolved
    actions/organizations.ts  Server Actions: save an edit of an organization's details,
                            add an organization (unit 1.7)
    actions/trash.ts        Server Actions: move to Trash and restore, one or bulk (unit 1.7)
    actions/do-not-call.ts  Server Action: clear do not call (admins, unit 1.7)
  components/
    shell/                  Sidebar, top bar (live signal, Eastern clock), page frame, theme toggle
    workspace/              Workspace provider: live store (SSE), toasts, command palette,
                            shortcuts, slide-over host, modal, theme script
    leads/                  Smart table, filter bar, saved views, pipeline board, slide-over,
                            lead-record-parts (status control with "with a note" and "Mark do
                            not call", note form, timeline) and lead-work (the working fields
                            and their edit form): shared by the slide-over and the record
    organizations/          The organization record, its edit form and the Add organization form
    today/                  Today view
    imports/                The import screen (choose a file, preview, import)
    review/                 The Review list and its filter by reason
    trash/                  Move to Trash (confirmation), the Trash list, the Trash toasts with Undo
    do-not-call/            The Do Not Call list and the admin's "Clear do not call" form
  server/                   All data access and business rules. Each function takes the
                            session and enforces role + approval. UI never queries the DB.
    auth.ts                 NextAuth(), requireUser(), requireAdmin(), session state
    auth-config.ts          Auth.js providers and callbacks (domain check at sign-in)
    sign-in-policy.ts       Pure rules: domain check, initial admins, access decisions
    leads.ts                List/filter/sort/page leads, board, Today, get one lead, change
                            status (writes history), notes, assign rep, CSV export
    organizations.ts        Organization-level list and lookup; the organization record,
                            saving edits to it, adding one by hand and its duplicate warning
    trash.ts                Move to Trash, restore (one or bulk), the Trash list (unit 1.7)
    do-not-call.ts          The Do Not Call list and clearing the flag (admins, unit 1.7)
    team.ts  search.ts      Team list (approved people only) for filters; palette search
    user-admin.ts           Settings → Users: approve, reject, add, roles, permissions,
                            disable, enable, remove, history (admins only)
    user-rules.ts           Pure rules: the user-management safety rails
    lead-access.ts          Pure rules: who can see, change, edit, claim ("Assign to me") and
                            reassign a lead
    events.ts               Event bus for live updates (see "Live updates")
    errors.ts               ForbiddenError, NotFoundError, InvalidInputError, DoNotCallError
    api-auth.ts             401 JSON for route handlers instead of a redirect
    test-routes.ts          Guard for the test-only routes
    imports.ts              CSV import: preview, import, the batch list (every approved user;
                            a rep's import follows the leads' rules, see "CSV import")
    review.ts               Review: unresolved items by reason (filterable), mark resolved
    users.ts                Find or create the user at sign-in
  proxy.ts                  Optimistic redirect to /sign-in when there is no session cookie
  db/
    schema.ts               Drizzle schema
    client.ts               Picks pg (DATABASE_URL set) or PGlite (otherwise)
    seed-data.ts            Mock data (deterministic, idempotent, refuses production)
    seed.ts                 `npm run db:seed`: migrates, then loads seed-data.ts
  lib/                      Pure helpers, safe in the browser: csv, phone, Eastern time,
                            statuses, lead query (URL ⇄ filters), shared lead types,
                            org-import (reading the organizations CSV), import-types,
                            organization-record (record shapes, edit fields and their rules),
                            lead-work (the lead's working fields and their rules),
                            record-sections (Trash, Do Not Call and Add organization shapes)
drizzle/                    Generated migrations (committed)
tests/
  unit/                     Vitest: helpers and server functions against PGlite
  e2e/                      Playwright: flows in a real browser on port 3100
docs/                       Decisions, roadmap, done rules, sample CSVs
```

## Data model (phase 1)

All tables have `id` (uuid), `createdAt`, `updatedAt`. Organizations and leads also have `deletedAt` for soft delete, and `deletedById` (FK users, set null if that user is removed) for who moved them to Trash (unit 1.7, migration `0005_trash_dnc`).

- **users**: `email` (unique, must end `@properlypr.com`), `name`, `image`, `role` (`admin` | `rep`), `status` (`pending` | `approved` | `disabled`), `approvedBy`, `approvedAt`, `lastSignInAt`, `canAssignReps`, `disabledReason`. First admins come from the `INITIAL_ADMIN_EMAILS` env var: on their first sign-in they are created as approved admins. Everyone else is created `pending`, unless an admin added them first (then they are approved already).
- **user_events**: the user-management audit trail (`actorId`, `subjectId`, `subjectEmail`, `action`, `details`); see "User management".
- **organizations**: `name`, `industry` (free text; general category for any kind of business), `ein` (optional), `website`, `domain`, `mailingAddress`, `focusArea` (IRS code, optional), `mission`, `reportedRevenueUsd` (optional), `taxPeriod` (optional), `researchNotes`, `researchSource`, `assignedRepId` (FK users, nullable), `importBatchId`.
- **leads**: `organizationId` (FK; one lead per organization today, but the FK is on the lead so an organization can have many later), `personName`, `contactRole`, `phone` (normalised to 10 digits, nullable), `workingEmail`, `publishedEmailCandidate`, `emailAllowed` (`yes` | `no` | `unknown`), `permissionEvidence`, `workTab`, `importedStatus` (the Status column of the CSV row the lead was first imported from, for reference only; see "CSV import"), `status` (the call-outcome statuses in `decisions.md`), `nextStep`, `dueDate`, `agreedTime` (timestamptz), `doNotCall` (bool, set when status becomes Do not call; stays true even if status changes later; a CHECK constraint refuses `status = do_not_call` without the flag), `assignedRepId` (denormalised copy of the organization's rep for fast filtering), `version` (integer bumped on every change, so live clients keep the newest copy of a lead).
- **lead_status_history**: `leadId`, `kind` (`status_change` | `note` | `assignment` | `edit` | `trashed` | `restored` | `dnc_cleared`; `edit` added in 1.5, migration `0004_organization_edit`; the last three in 1.7, migration `0005_trash_dnc`), `fromStatus`, `toStatus`, `changedById` (nullable for system/JustCall), `source` (`manual` | `justcall` | `import`), `note`, `marksDoNotCall` (true on the row that set the lead's do-not-call flag, so the Do Not Call list can say when, by whom and why; `0005_trash_dnc` backfills it for leads already flagged), `createdAt`. This is the lead's timeline: a note or a rep change writes a row with the status unchanged. A status change made with a note (unit 1.6) is one `status_change` row carrying the note, not a separate `note` row; an edit of the working fields is an `edit` row.
- **import_batches**: `fileName`, `uploadedById`, `rowCount`, `importedCount`, `reviewCount`, `createdAt`.
- **review_items**: `organizationId` or `leadId`, `reason` (`rep_not_matched` | `duplicate_phone` | `missing_phone` | `csv_row_invalid` | `wrong_number` | …), `details` (json), `resolvedAt`, `resolvedById`. The Review section lists unresolved items.

Phase 2 adds `calls`, `call_recordings`, `unmatched_calls`. Phase 4 adds `messages`.

## Authorization

- Not signed in → redirected to `/sign-in`.
- Signed in but `status = pending` → `/pending`. `disabled` → signed out with a message.
- Rep: sees organizations and leads assigned to them, plus unassigned ones, and works all of those: changes status, adds notes, marks do not call, edits the organization's details and the lead's working fields (unit 1.6 widened editing from assigned-only to unassigned too), imports CSV files, and takes an unassigned lead with "Assign to me". Cannot reassign a lead that has a rep, or give one to someone else, unless an admin grants "Can assign reps"; cannot clear do-not-call or manage users. The full matrix is in `docs/decisions.md`, "Permissions (decided 2026-12-19)".
- Admin: sees everything, manages users, assigns reps, sees every import batch, clears do-not-call, moves many organizations to Trash at once and restores anything from Trash.
- Unit 1.7 additions (details under "Trash, Do Not Call and Add organization"): every approved user may add an organization by hand (a rep only for themselves, unless they have "Can assign reps"); a rep may move to Trash one organization they can edit (their own or unassigned) and restore only what they moved there themselves; only admins clear do-not-call, use the bulk "Move to Trash" and restore other people's deletions.
- The rules are in `src/server/lead-access.ts`: `canViewLead`, `canEditLead`, `canEditOrganization` and `canEditLeadWork` (all three: admins, or a rep on their own or an unassigned lead), `canClaimLead` (the lead has no rep), `canAssignReps`.
- Checks live in `src/server/*`. Route layouts repeat the check for redirects, but the server functions are the source of truth.

### User management (unit 1.3)

Settings → Users (`/settings/users`) is admin-only: a rep who opens it sees an "Admins only" page, and every function in `src/server/user-admin.ts` starts with `requireAdmin()`, so a rep calling a Server Action directly gets `ForbiddenError`.

- **Columns on `users`.** `lastSignInAt` (set by `findOrCreateUserFromGoogle` on every accepted sign-in, never for a disabled account), `canAssignReps` (boolean, default false) and `disabledReason` (why an admin rejected or disabled them, cleared on re-enable). Migration `drizzle/0002_user_admin.sql`.
- **Permissions.** Admins can always assign reps. `canAssignReps` lets a rep use the Assign-rep actions too (`canAssignReps(viewer)` in `src/server/lead-access.ts`, checked by `assignRep` in `src/server/leads.ts` and used for the bulk bar and the slide-over). It never widens what the rep can see: `writeLeadChange` still only lets them change their own and unassigned leads, so they can hand their leads on or pick up unassigned ones, not take another rep's.
- **Actions.** Approve (as rep or admin), reject, change role, allow or stop assigning reps, disable, re-enable, remove and add. Each runs in one transaction that locks the approved admins' rows, re-checks that the caller is still one of them (a demoted admin's stale page can't act), locks the account being changed, applies the rails below and writes one `user_events` row.
- **Reject** disables the account with the reason rather than deleting it. A pending person has no activity to lose, but deleting the row would put them straight back in the queue on their next sign-in; disabled, they see "Your account has been disabled", and an admin can re-enable or remove them later.
- **Remove** deletes the row only when nothing points at the person (assigned leads or organizations, timeline entries, imports, resolved review items, admin actions). Otherwise it is refused with a pointer to Disable, which keeps their name on their history. It is for mistakes: a mistyped address, someone added by accident.
- **Add user.** An admin enters an address and a role; the row is created approved, so that person gets straight in on their first Google sign-in (which still needs a verified properlypr.com Workspace account). The address must pass `isAllowedEmail` in `src/server/sign-in-policy.ts`, the same check the sign-in uses (done rule 1); anything else is refused with the sign-in's message, and the `users_email_properlypr` CHECK refuses it in the database as well. Adding someone already waiting approves them with that role.
- **Safety rails** (`src/server/user-rules.ts`, pure and unit-tested): an admin can't demote, disable or remove themselves, and the last approved admin can't be demoted, disabled or removed. With the admin rows locked and the caller re-checked inside the transaction, two admins acting at once can't leave the CRM without an admin.
- **Audit.** `user_events` (`actorId`, `subjectId`, `subjectEmail`, `action`, `details`, timestamps) records added, approved, rejected, role_changed, permission_changed, disabled, enabled and removed. The subject's email is copied so a removed account's history still reads. The Users page shows the latest 30 as sentences ("Waleed approved Sehar as a rep.").
- **Live.** Every change, and every new sign-up (the `signIn` callback), publishes `users.changed` with the number of people waiting. `/api/events` sends admins that count when the stream opens and on each change (the badge on Settings in the sidebar, the notice on Today, the count on `/settings`), and their open Users page refreshes itself with the changed row flashing. The person whose account changed is told too (`you: true`): their screens ask `GET /api/account/status` and a disabled or removed person is signed out at once rather than on their next click. A pending person has no stream, so `/pending` polls `GET /api/account/status` every 4 seconds while visible and moves on to Today when they are approved.
- **Signing out disabled users.** As in 1.2, the next request of a disabled or removed user is signed out with the reason. Opening `/sign-in` with such a leftover cookie now goes through `/auth/end-session` too, so the cookie is cleared there as well.

### Sign-in (unit 1.2)

Auth.js (`next-auth` 5 beta) with one provider, Google, configured from `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`. No Auth.js adapter: the `users` table is the only user store and the source of truth for role and status.

- **Domain check (done rule 1).** The `signIn` callback (`src/server/auth-config.ts`) calls `decideSignIn` (`src/server/sign-in-policy.ts`) on Google's ID-token claims and accepts only when `email_verified` is true, the lower-cased email is exactly `<local>@properlypr.com`, and the `hd` (hosted domain) claim is `properlypr.com`. Anything else is redirected to `/sign-in?error=domain` ("Only properlypr.com Google Workspace accounts can sign in.") before any user row or session exists. The `hd=properlypr.com` authorization parameter only pre-filters Google's account picker; it is never trusted on its own. The database CHECK constraint on `users.email` is a last line of defence.
- **User creation.** `findOrCreateUserFromGoogle` (`src/server/users.ts`) runs on each accepted sign-in: first sign-in creates the user (approved admin if the address is in `INITIAL_ADMIN_EMAILS`, otherwise pending rep); later sign-ins refresh `name` and `image`. Role and status are left to admins, except that an `INITIAL_ADMIN_EMAILS` address still `pending` is approved as admin. A disabled user is refused at sign-in (`/sign-in?error=disabled`).
- **Sessions: JWT, carrying only the user's id.** The encrypted session cookie holds `users.id` (plus email, name, picture for display). Role and status are **not** in the token: `getSessionState()` in `src/server/auth.ts` decrypts the cookie and reads the user row on every request (deduplicated per request with React `cache`). So approving, disabling, removing or changing the role of a user takes effect on their next request, with no session table and no database work in the proxy. Chosen over database sessions because Cache Components wants session reads to be cheap and cookie-only where possible (the proxy), and because the `users` row is read anyway for status.
- **Cache Components.** Reading the session reads request cookies, so every component that does it sits inside `<Suspense>`; `getSessionState` calls `await io()` first because decrypting the cookie uses Web Crypto randomness, which is not allowed during a runtime prefetch. The app shell (sidebar, section list) stays in the static shell; the account area and the page content stream in.
- **Where the checks run.**
  - `src/proxy.ts`: optimistic only. A request for an app page with no Auth.js session cookie at all gets a 307 to `/sign-in`. It never decrypts or queries anything.
  - `src/app/(app)/layout.tsx`: wraps the page in `ApprovedOnly` (calls `requireUser()`), which redirects signed-out users to `/sign-in`, pending users to `/pending` and disabled or removed users to `/auth/end-session`. That route handler signs them out (Server Components can't clear cookies) and shows the reason on `/sign-in`. Layouts don't re-render on client navigation and a layout doesn't stop the page segment from rendering, so this is for redirecting people, not for protecting data.
  - `requireUser()` / `requireAdmin()` in `src/server/auth.ts`: **the** check. Every server function that reads or changes data must start with one of them. `requireUser()` returns the approved `CurrentUser` (`id, email, name, image, role, status`) or redirects as above; `requireAdmin()` does the same and throws `ForbiddenError` for an approved rep. Route handlers that should answer 401/403 instead of redirecting can call `getSessionState()` and `decideAccess()` directly.
- **Test-only stub.** With `E2E_AUTH_STUB=1` and `NODE_ENV` not `production`, a Credentials provider `e2e-stub` and a "Test sign-in" form on `/sign-in` sign in as a typed address. Stub sign-ins get the claims Google would send for that address (no `hd` for gmail.com) and go through the same `decideSignIn` check. The guard has a build-time half: `isAuthStubEnabled` also requires a direct `process.env.NODE_ENV` read to be `development` or `test`, which Next.js replaces with a literal when compiling, so in a `next build` the function compiles to `return false` and no runtime variable (not even a non-standard `NODE_ENV` given to `next start`) can register the provider. The `signIn` callback refuses the stub there too; unit tests cover both, including modules loaded as if built for production.
- **Dev-server log noise.** When a pending user opens an app page, `next dev`'s instant-navigation validator logs "Could not validate `instant`" with cause `NEXT_REDIRECT`. That is the expected redirect to `/pending`, not a failure; it doesn't happen in production.

## Workspace (unit 1.2b)

### Changing a lead

Every change goes through `writeLeadChange` in `src/server/leads.ts`: one transaction that locks the lead row (`SELECT … FOR UPDATE`), checks `canEditLead` (a rep may change their own leads and unassigned ones; an admin any lead; otherwise `ForbiddenError`), updates the lead, bumps `version`, writes a `lead_status_history` row and, after the commit, publishes the change. Status changes, notes, bulk changes and rep assignment (admins, or reps with the `canAssignReps` permission) all use it, so the timeline and live updates can't drift from the data.

The UI calls these through Server Actions (`src/app/actions/leads.ts`), which return `{ ok, data } | { ok: false, error }` and call `refresh()` so the current page re-renders. Screens update optimistically (`useOptimistic`) and roll back if the action fails; every change shows a toast with Undo, which is just another status change back.

### Live updates (done rule 1)

```
changeStatus (any browser) ─▶ writeLeadChange ─▶ publishLeadChange ─▶ event bus (src/server/events.ts)
CSV import ─▶ importOrganizations ─▶ publishLeadsImported (one per import) ──▶ event bus
                                                                           │ one subscription per open stream
GET /api/events (SSE, per signed-in browser) ◀── eventForViewer() filters by who may see the lead
   │ lead.changed { lead summary, change } / lead.hidden { leadId, reason? } / leads.imported { batchId }
   ▼
LiveProvider (src/components/workspace/live.tsx): one EventSource per tab, a lead store
(useSyncExternalStore) that patches lead summaries by version, then a debounced router.refresh()
```

- **The stream.** `src/app/api/events/route.ts` answers 401 without an approved session, sends `retry: 3000` and a `ready` event, then each event the viewer may see. Every 20 s it sends a heartbeat comment and re-reads the user, closing the stream if they were disabled or removed.
- **Hidden rows (a rep loses a lead).** Whatever path changes a lead's rep, a person who could see the lead before and can't after is told to drop it, and their open table, board, slide-over and organization record do so at once (the browser store's `hidden` set, which `useLiveLeads` and `useLeadHidden` read; a later `lead.changed` the person may see clears it). Single changes, the slide-over and **bulk assign** go through `writeLeadChange`, whose `lead.changed` event carries `previousAssignedRepId`; `eventForViewer` turns it into `lead.hidden` for that person. **CSV import** publishes one `leads.imported` event per import with `reassigned: { leadId, assignedRepId, previousAssignedRepId }[]` (the existing leads it gave a rep; it only ever assigns leads nobody had); `eventForViewer` turns that into `hiddenLeadIds` for each person, and the store hides them the same way (unit 1.5). Without this a lead the screen had a live copy of could be re-added from that copy after the refresh. A future LISTEN/NOTIFY transport must not put `reassigned` in the 8000-byte payload: send the batch id and re-read.
- **The browser.** Tables, the board, Today and the slide-over read leads through `useLiveLeads`, which overlays the newest copy from the store on the server-rendered list, so a change shows within a second without a reload. Because a patch can't tell whether a changed lead now matches a sorted, paged query, the provider also calls `router.refresh()` 700 ms after remote events to re-run the server query. A change this tab made itself is applied locally and not flashed. The top bar shows "Live", then "Updated just now" after a remote change, or "Reconnecting" when the stream drops (EventSource retries; the provider backs off if the browser gives up).
- **One process today.** The bus is in-process (kept on `globalThis` so dev hot reloads don't split it). Production with more than one instance needs a shared channel: implement `EventTransport` on Postgres `LISTEN/NOTIFY` (one listening connection per instance; NOTIFY payloads are capped at 8000 bytes, so send the lead id and re-read the summary) or Redis pub/sub, and install it at start-up with `setEventTransport()`. Phase 2's JustCall webhook publishes through the same function.

### Screens and state

- **URL is the state** for filters, sort, page and the board/table switch (`src/lib/lead-query.ts` parses and sanitises it), so views can be shared and the back button works. The open lead is `?lead=<id>`; the slide-over host reads it, so a reload reopens the record.
- **Saved views** are stored in the browser (`localStorage`, key `ppcrm:views:<userId>:<path>`), per user and per page. Chosen over a table because a view is only a URL query string, it needs no sharing yet, and it keeps this unit free of another migration. If views need to follow people across devices or be shared with the team, move them to a `saved_views` table keyed by user; the UI only needs a different read/write pair.
- **Theme.** System, light or dark, stored in `localStorage` (`ppcrm:theme`); an inline script in `<head>` sets `data-theme` on `<html>` before the first paint so there is no flash. Colours are CSS variables (`src/app/globals.css`, design in `docs/design.md`).
- **Keyboard.** Ctrl/⌘ K or `/` opens the command palette (organizations, people, sections, recently opened leads); `g t`, `g o`, `g i`, `g b` go to Today, Organizations, Interested and the board; `?` lists the shortcuts.

### CSV download

`GET /api/leads/export` returns the current filter (same query string as the table) in the 24 columns of `docs/samples/` so it re-imports cleanly. It never includes do-not-call leads; the count left out is in the `X-Left-Out-Do-Not-Call` header and the table says so. One download holds at most 10,000 rows (`EXPORT_LIMIT` in `src/lib/lead-query.ts`). The cap stays, but it is no longer silent (unit 1.5): `listLeads` also returns `downloadable` (matching leads that aren't do-not-call), and when that is over the cap the button reads "Download CSV (first 10,000 of 12,345 rows)" and the line under the filters says to filter further; the response carries `X-Total-Rows` (matching rows that aren't do-not-call, the button's "of N"; do-not-call ones are counted in `X-Left-Out-Do-Not-Call`), `X-Row-Count`, `X-Row-Limit` and `X-Truncated`.

**Filters.** "Overdue" means due before today (Eastern), status not closed, and not do-not-call, exactly like Today's overdue list; the table, the board (`matchesQuery` in the browser) and Download CSV share it (unit 1.5). The Rep filter and the Assign-rep picker list approved users only (`listTeam`). Cells are quoted and any cell starting with `=`, `+`, `-`, `@`, tab or CR (other than a number) gets a leading `'` so spreadsheets don't run it as a formula.

### CSV import (unit 1.4)

Every approved user imports organizations at `/organizations/import` (the "Import CSV" link on Organizations, shown to admins and reps). Reps were added in unit 1.6 (user decision 2026-12-19). `POST /api/imports` answers 401 to anyone signed out, pending or disabled, and refuses requests from another site; every function in `src/server/imports.ts` starts with `requireUser()`. Importing never contacts anyone.

**A rep's import** follows the leads' rules (`canEditLead`); nothing else about the pipeline changes:

- **New organizations** are created and assigned to whichever rep the file names, as for an admin. Those given to another rep leave the importer's lists. The preview and the result say how many (`counts.assignedToOthers`, e.g. "1 organization was assigned to other reps, so it isn't on your lists"), and the import page says so up front. An unassigned organization already in the CRM that the file gives to a rep counts the same way.
- **Their own and unassigned organizations** already in the CRM are filled in (empty fields only) and, if unassigned, given to the rep the file names, as for an admin.
- **Another rep's organization** (by its rep or its lead's rep) is left as it is (`otherRep`): no field is filled in, no rep is assigned and no review item is added. The preview counts them ("Another rep's organization: left as it is", `counts.otherReps`) and doesn't show their name in the CRM (`matchedName` is null). Only "do not call" still applies (done rules 2 and 5), whether it comes from the row itself or from a skipped row: it goes through `applyLeadChangeInTx` with `{ doNotCallOnly: true }`. That option skips the edit check but throws if the change sets anything other than `doNotCall` (`counts.otherRepsDoNotCall`). A file with nothing but other reps' organizations, and no do-not-call to apply, is refused with a message.
- **Shared phones.** In a rep's preview, a shared-phone item says how many other organizations have the number, never which ones (the same as Review).
- **Review items** a rep's import creates are stored as for an admin, and Review's own rules decide who sees them. The rep sees items on their own and unassigned leads. Skipped rows and items on other reps' leads are for admins, and the result screen says so.
- **Batches.** The batch filter chip (`listImportBatches`) lists every import for admins and only the ones a rep uploaded for that rep, even when asked for a specific batch id. The organization record's "Came from" line follows the same rule.
- **Still admin-only.** Who can assign reps and who can clear do-not-call are unchanged.

**Flow.** One screen, three steps: choose a file, check the preview, import. The browser sends the file itself as the request body (`text/csv`, not FormData) to `POST /api/imports?step=preview|import&name=<file name>`, twice: once to preview, once to import. Nothing is stored between the two, and the import re-checks everything against the CRM as it is at that moment. It is a route handler rather than a Server Action because Server Action bodies are capped at 1 MB. The body is read as a stream and refused with 413 as soon as it passes 10 MB (the browser checks the size first). A request whose `Origin` is another site is refused.

**Pipeline** (`src/lib/org-import.ts` reads the file; `src/server/imports.ts` plans and writes):

0. **Reading the file.** The bytes are read as UTF-8 (a byte order mark is dropped); if they aren't valid UTF-8 they are read as Windows-1252, which is what Excel's plain "CSV" save writes. NUL characters are dropped (Postgres can't store them). A file with a quotation mark that is never closed is blocked with a message, rather than read as one huge cell.
1. **Columns.** Headers are matched by name ignoring case, spaces and punctuation, plus a few aliases ("Agreed time", "Email allowed", "Revenue"). Only `Organization` is required; without it the import is blocked. Missing optional columns leave those fields empty; unknown (or repeated) columns are ignored and listed in the preview.
2. **Rows.** Blank rows are dropped. A row is invalid, and skipped, when the organization name is missing or a Due date or Agreed time can't be read. A Reported revenue that can't be read ("about 2M") does not skip the row: it is imported with revenue left empty, counts as clean (or with whatever other review reason it has) and gets no review item for it (user decision, 2026-12-19, unit 1.5; revenue is optional, nonprofits only). Each skipped row becomes a `csv_row_invalid` review item with no organization or lead (`details` holds the file, the line and the reasons). Dates are YYYY-MM-DD (M/D/YYYY is accepted). "Agreed time (ET)" is an Eastern wall-clock time ("2026-12-19 14:30", "2026-12-19 2:30 PM"). EINs are stored as nine digits when they have nine. Phones go through `normalizePhone`. A cell starting with an apostrophe before =, +, - or @ (the formula guard Download CSV adds) loses the apostrophe, so exports round-trip.
3. **Status.** Every imported lead starts as **New** (user decision). The row's Status is kept in `leads.importedStatus` (shown as "Status in CSV" on the lead) and in the first timeline entry; Work tab and Next step have their own columns. A Status (or Work tab) that *contains* "do not call", "don't call", "no call-back"/"no callback" or the word "DNC", in any case ("Do Not Call - requested", "DNC (asked twice)"), sets `doNotCall = true` on the lead (status still New), so nothing can later call, text, email or export it (done rules 2 and 5). The match errs on the side of caution: a false positive only hides a lead from calling until someone checks it, a false negative could contact someone who asked not to be. (So "Called, no callback yet" counts as do not call too.) A row that is skipped as invalid but says do not call still sets the flag on the same organization (same dedupe rule as step 4, so a row with no name is still found by its EIN) if it is elsewhere in the file or already in the CRM, with a timeline note; nothing else from the row is used. The preview row and the Review item say whether a lead was marked or nothing matched (`details.doNotCall`, `details.doNotCallMarked`). A file whose only effect is such a flag can still be imported ("Mark N organizations do not call"; `counts.doNotCallOnly`).
4. **Same organization (dedupe rule).** Two organizations are the same when they have the same EIN, or the same name (ignoring case and spacing) and the same domain (ignoring scheme, `www.` and path), unless both have EINs and they differ. A name alone is never enough: two "First Baptist Church"es are different organizations. So re-importing a Download CSV into the same CRM adds a second copy of any organization that has neither an EIN nor a domain. Rows of one file that are the same organization are folded into the first ("Same as an earlier row" in the preview). A row that is the same as an organization already in the CRM (not deleted; the oldest if several) is an **update**: only the organization's and its first lead's *empty* fields are filled in ("Unknown" counts as empty for Email allowed). Nothing is overwritten, the lead's status never changes, `importedStatus` keeps the first file's value, the rep is set only if nobody is assigned, and do-not-call can be set but never cleared. The organization keeps its original `importBatchId`. A deleted organization doesn't match, so the file creates a new one.
5. **Reps.** "Assigned rep" is a first name, matched case-insensitively to the first word of an approved user's name (or of their address when they have no name; for them the whole part before the @, e.g. "sam.lee", also matches, since that is what Download CSV writes). Exactly one match assigns the organization and its lead; none or several leave them unassigned with a `rep_not_matched` item (`details.repName`, `details.candidates`). A blank cell just leaves them unassigned.
6. **Phones.** No usable phone (blank, or not a 10-digit US number) gives a `missing_phone` item. A phone that another organization also has (elsewhere in the file, or already in the CRM) gives a `duplicate_phone` item on the imported lead, naming up to ten of the others; organizations already in the CRM aren't flagged again. On updates, an item already open on the lead isn't repeated.
7. **Write.** One transaction per import, behind a Postgres advisory lock so two imports can't both create the same organization. It writes the `import_batches` row (file name, who, row count, imported count, review count), new organizations (`importBatchId` set) and leads in chunks of 500, a `lead_status_history` row per new lead (`source = import`, "Imported from organizations.csv (row 5). Status in the file: Cold calls."), the filled-in existing leads through `applyLeadChangeInTx` (the body of `writeLeadChange`: row locked, version bumped, a timeline note with source `import`), and the review items. Any failure rolls the whole import back. 5,000 rows take about 2 seconds on PGlite.
8. **Live.** After the commit the import publishes one `leads.imported` event instead of one per lead. Every open screen re-runs its server query (`router.refresh`), which applies each person's own visibility, so open tables and boards gain the new rows without a reload. Existing leads the import gave a rep are listed in the event, and anyone who could see them before and can't now drops them at once (see "Hidden rows" under Live updates; unit 1.5).

**Preview** shows the rows in the file and how many import cleanly, import with review items (and why, e.g. `Rep "Sahar" not matched ×12`), are already in the CRM, are folded into an earlier row, or are invalid and skipped; which columns were found, missing or ignored; and the first 20 rows as they will be stored. **The result** links to "View imported" (`/organizations?batch=<id>`) and "Review N items".

**Batch filter.** `?batch=<import id>` on Organizations (table and board, and Download CSV) shows the organizations an import created, within what the viewer may see. There is a chip for it listing the 20 latest imports (every import for admins, their own for a rep), named like "Imported Dec 19, 2:02 PM ET" (Eastern and en-US, like every other time in the app).

### Organization record (unit 1.5)

`/organizations/[id]` is the full record a rep opens before and after a call. It is linked from each table row ("Full record"), each board card ("Record") and the slide-over ("Open full record").

- **Data.** `getOrganizationRecord` (`src/server/organizations.ts`) starts with `requireUser()` and returns the organization's details, its first lead through `loadLeadDetail` (the body of `getLead`, so the same fields and timeline as the slide-over), the open review items the viewer may see (`reviewItemsForOrganization` in `src/server/review.ts`, same rules and the same "Mark resolved" as Review), and the import batch it came from (linked to the batch filter) for admins and for the rep who uploaded that import.
- **Visibility.** The leads' rule: admins see everything; a rep sees an organization assigned to them or to nobody, never one whose lead belongs to another rep. Anything else, or an id that doesn't exist, is `NotFoundError`, shown as "Organization not found: that organization no longer exists or isn't yours to see", the same answer the slide-over gives. A deleted organization the viewer could otherwise see returns `{ state: "trash" }` with its name, when and by whom it was moved there, and `canRestore`; the page says it is in Trash, with no status control and no editing, and a Restore button for those allowed to restore it (unit 1.7).
- **What it shows.** Every field of the 24-column CSV: organization (name, industry, website, domain, mailing address, mission), contact (person, role, phone, working email, published email candidate, email allowed, permission evidence), nonprofit details under "Nonprofit details (optional)" (EIN, focus area, reported revenue, tax period; "None recorded … can stay empty" when there are none, so a plumber's record reads fine), research (notes, source). The lead: the status select (`LeadStatusControl` in `src/components/leads/lead-record-parts.tsx`, shared with the slide-over, as are the note form and the timeline), rep, next step, due date, agreed time (ET), work tab and "Status in CSV". The status and the working fields are edited as described under "Lead record (unit 1.6)".
- **Editing.** "Edit details" appears for admins, and for reps on their own and unassigned organizations (`canEditOrganization` in `src/server/lead-access.ts`). That is the same scope as status changes; it was assigned-only until unit 1.6 (user decision 2026-12-19). Editing doesn't assign the organization to anyone. The form sends only the fields that changed. `updateOrganizationDetails` re-checks the person: a rep who can't see the organization, or whose lead now belongs to another rep, gets not found, and an organization in Trash is refused. It then validates every value with `parseOrganizationEdit` (`src/lib/organization-record.ts`: name required; EIN nine digits; revenue a whole number; tax period YYYY-MM; phone a 10-digit US number; emails look like emails; domain stored like the import compares it), and in one transaction locks the lead and then the organization (the order `applyLeadChangeInTx` and the CSV import use too, so concurrent writers can't deadlock), writes only what really differs, bumps the lead's version and adds an `edit` entry to the timeline ("Edited EIN, person name and phone."). After the commit it publishes `lead.changed`, so open screens update. Editing contact details never contacts anyone, so it is allowed on a do-not-call lead and can't clear the flag.
- **Live.** The page reads its lead through the live store (`useLiveLeads`), so a status or rep change made anywhere shows at once and the server data refreshes a moment later (LiveProvider's `router.refresh`). If the lead is given to another rep while a rep has the page open, it says "No longer yours to see" instead of keeping a stale, editable copy. The record also tells the live store it was lost (`useRememberOrganizationLost`), so when the refresh that follows gets `NotFoundError` from the server, the page's not-found view (`RecordNotFound`, a client component) keeps saying "No longer yours to see" in that tab instead of "Organization not found". A fresh load knows nothing and shows plain not found. Editing an organization that has no lead publishes no event (lead screens don't show it); other open copies of that record catch up on their next refresh.
- **Do not call.** A "Do not call" row (Yes/No) in the status section, and when it is Yes a hatched banner; phone and email are plain text, with no `tel:` or `mailto:` links (done rules 2 and 5). For other leads, Call and Email links appear as in the slide-over (Email only when email is allowed).

### Lead record (unit 1.6)

The slide-over and the organization record share every lead control (`src/components/leads/lead-record-parts.tsx` and `lead-work.tsx`), so each works the same in both places.

- **Working fields.** Next step (free text, up to 500 characters), due date (a calendar date), agreed time (an instant stored in UTC, entered and shown as US Eastern wall-clock time: the form's `datetime-local` input is read as Eastern wherever the browser is) and work tab (up to 80 characters). "Edit work details" (`LeadWork`) appears for admins, and for reps on their own and unassigned leads (`canEditLeadWork` in `src/server/lead-access.ts`, the same scope as status changes and editing the organization; user decision 2026-12-19; `LeadDetail.canEditWork` tells the screen). Saving doesn't assign the lead. The form sends only the changed fields as text; an emptied field is cleared. `updateLeadWorkAction` → `updateLeadWork` (`src/server/leads.ts`) validates with `parseLeadWorkEdit` (`src/lib/lead-work.ts`; the form runs it first to point at the field), then goes through `writeLeadChange`/`applyLeadChangeInTx` (lead row locked, `canEditLead` and then `canEditLeadWork` checked under the lock, so a rep gets `ForbiddenError` for another rep's lead, even one taken while their screen was open). Only values that really differ are written; then the version goes up, one `edit` timeline row is written ("Edited next step and due date. Next step: Send the case studies. Due date: Dec 22, 2026.") and `lead.changed` is published, so open tables, boards, Today (on its refresh) and records update live. Nothing differs → nothing written or published. Allowed on a do-not-call lead; the flag can't change here.
- **Status with a note.** Under the status select, "Change status with a note" opens a small form (new status, note); the board's Move to sheet has an optional note above the list. Both call `changeLeadStatus(leadId, status, note)`, which saves the note on the same `status_change` row, so the timeline shows it inside that change ("moved it from New to Interested" with the note under it). The select alone still saves at once, as before. Choosing the status a lead already has, with a note, writes a plain `note` row instead of "moved it from X to X". Dragging on the board stays one step with no note.
- **Mark do not call.** For admins, and for reps on their own and unassigned leads, next to the status. An inline confirmation says what it does (no calls, texts, emails or JustCall export, even after a later status change; Undo keeps the flag) and takes an optional reason. `markDoNotCallAction` → `markLeadDoNotCall` sets status Do not call and `doNotCall` in one change (one `status_change` row with the reason as its note), refusing anyone else with `ForbiddenError`; a lead already at Do not call is left alone. The toast's Undo is an ordinary status change back, which keeps the flag ("It stays do-not-call"). Nothing here can clear the flag; clearing it is admin-only (unit 1.7). The status select can choose Do not call too, with the same rule.
- **Assign to me (claiming).** On the Rep row of the slide-over and the record, an unassigned lead has "Assign to me" (`LeadRepValue`; `LeadDetail.canClaim`). Any approved user may use it, without the "Can assign reps" permission (`canClaimLead`: the lead has no rep). `claimLeadAction` → `claimLead` (`src/server/leads.ts`) goes through `writeLeadChange`: under the row lock it refuses a lead that has a rep with `ForbiddenError` (that is reassigning, which still needs `canAssignReps`) and leaves a lead already theirs alone. Otherwise it sets the lead's and the organization's rep and writes the same `assignment` row as an admin's assignment ("Assigned to Sehar"). Its `lead.changed` event has `previousAssignedRepId` null, so `eventForViewer` sends every other rep `lead.hidden` and their open tables, boards and slide-overs drop it, exactly as for bulk assign. `assignRep` is unchanged: giving a lead to someone else, or taking one from another rep, still needs `canAssignReps`.

### Interested leads (units 1.2b, 1.6, 1.7)

`/interested` is the shared lead table (`SmartTable`) locked to `INTERESTED_STATUSES` in `src/lib/statuses.ts`: the four warm statuses, **Interested, Requested more info, Email requested and Meeting booked** (user decision 2026-12-19, unit 1.7; until then it was Interested and Meeting booked only). Any status in the URL outside the set is dropped, and with none chosen the page asks for all four. Visibility is `listLeads`'s: reps see their own and unassigned leads, admins all. It has the same search, filters (status limited to the four), sort, saved views, bulk actions and Download CSV as Organizations; the download link carries the locked statuses, so the file holds only what the page lists (still without do-not-call leads). With `workColumns` the table shows next step, due date and agreed time (ET) as their own columns, and on phone cards as labelled lines; agreed time sorts (`sort=agreed`, empty last). The organization name opens the slide-over and "Full record" the organization record.

### Review (first version, unit 1.4)

`/review` lists unresolved `review_items` grouped by reason (rep not matched, shared phone, no usable phone, CSV rows that weren't imported, and the call reasons phase 2 adds), the latest 100 per reason. The organization's name opens its lead in the slide-over. Admins see every item; reps see items on their own and unassigned leads (items without a lead are for admins). **Mark resolved** sets `resolvedAt` and `resolvedById`; admins and the rep the lead is assigned to may do it (`resolveReviewItem` checks, in a transaction that locks the item). Items on deleted organizations or leads are left out, and can't be resolved. A shared-phone item names the other organizations to admins only; a rep sees how many there are, because they may be another rep's (`listReviewItems` removes the names on the server).

**Unit 1.7.** A row of chips above the list filters by reason (`/review?reason=duplicate_phone`; `ReviewFilter` in `src/components/review/review-filter.tsx`): "All" and one chip per reason with its count, the counts always for every reason the person may see. `parseReviewReason` drops anything in the URL that isn't a known reason, so a bad link shows everything. An organization moved to Trash takes its items off Review at once (they are still stored, and come back if it is restored); resolving one while it is in Trash is still refused.

## Trash, Do Not Call and Add organization (unit 1.7)

### Trash

Nothing is hard-deleted from the UI. "Move to Trash" (`src/server/trash.ts`) sets `deletedAt` and `deletedById` on the organization and on its leads, so every list, the board, Today, Interested, Review, search and Download CSV, which already leave deleted rows out, drop it.

- **Where.** On the organization record (bottom of the left column) and in the lead slide-over, with an inline confirmation that says what happens ("It leaves every list, Today, Review and downloads. Its status, do-not-call flag and timeline are kept, and it can be restored from Trash."); on the board, through a card's slide-over. Admins also get "Move to Trash" in the table's bulk bar (Organizations and Interested), with its own confirmation. Every move shows a toast with Undo (a restore).
- **Who.** One organization: admins, and reps on organizations they can edit (`canEditOrganization`: their own and unassigned). Several at once (`trashOrganizations`): admins only; each organization is checked on its own and refusals come back with their reasons. Restore (`canRestoreOrganization`): admins anything; a rep only what they moved to Trash themselves, while they can still see it. Bulk restore (the Undo of a bulk move) is admins only. Everything is checked in the server functions; a rep calling them directly gets `ForbiddenError` or `NotFoundError` (for an organization they can't see).
- **Locks.** Leads first (through `applyLeadChangeInTx`, which locks each row and checks `canEditLead`), then the organization, the same order as every other writer, so concurrent writers can't deadlock.
- **Timeline.** Each lead gets a `trashed` row ("Sehar moved it to Trash") or a `restored` row ("Waleed restored it from Trash") and a new version. Today's "What changed" leaves out every change to a lead while it is in Trash, and shows "restored from Trash" once it is back.
- **Restore** clears `deletedAt` and `deletedById` on the organization and on the leads that went to Trash with it (same `deletedAt`). It never touches status, the do-not-call flag or the timeline, so a do-not-call lead comes back still do-not-call (done rules 2 and 5).
- **Live.** After the commit each lead's `lead.changed` event carries `trashed: true`; `eventForViewer` turns it into `lead.hidden` with `reason: "trashed"` for everyone who could see the lead, and their open tables, boards, slide-overs and records drop it (the browser store's `trashed` set; `useLeadTrashed`; a record that is open says "This organization was just moved to Trash"). A restore publishes ordinary `lead.changed` events, which bring the rows back.
- **The Trash page** (`/trash`, `listTrash`): deleted organizations, newest first, at most 200, with the lead's status, a do-not-call mark, the rep, when and by whom it was moved, and Restore for those allowed (others read "The person who moved it here or an admin can restore it"). Admins see all of it; a rep sees deleted organizations that were theirs or unassigned. A deleted organization's record page says it is in Trash, by whom and when, with Restore and a link to Trash.

### Do Not Call

`/do-not-call` (`listDoNotCall` in `src/server/do-not-call.ts`) lists leads with `doNotCall = true` that aren't in Trash: a rep's own and unassigned ones, every one for admins, at most 500, by organization name. Each row shows the organization (opens the slide-over), the person, phone and email as plain text (no `tel:` or `mailto:` links, done rules 2 and 5), the status, the rep, when and by whom it was marked and the reason. Those come from the latest `lead_status_history` row with `marksDoNotCall = true`: its time, its author (or "Import" / "JustCall" for system rows) and its note. A lead flagged before that column existed and not caught by the migration's backfill reads "When it was marked isn't recorded."

**Clearing the flag** is admin-only. Admins see "Clear do not call" on each row, which opens a confirmation stating the legal weight (the lead asked not to be contacted; once cleared anyone can call, text, email or export it again; contacting someone who asked not to be contacted can bring fines under US telemarketing law, so clear it only if they have clearly asked to hear from us again or it was marked by mistake) and a required reason. `clearDoNotCall(leadId, reason)` refuses anyone but an admin with `ForbiddenError` (reps never see the button), requires a reason (up to 2,000 characters), and goes through `writeLeadChange` with `{ clearDoNotCall: true }`, the only path that can set the flag to false (`applyLeadChangeInTx` throws `ForbiddenError` for that option unless the person is an admin). The status becomes New, unless the lead is in another open status, which it keeps (Do not call and the other closed statuses, such as Not interested, go to New). One `dnc_cleared` timeline row records who, the new status and the reason, and `lead.changed` is published so open screens update; the lead can be called, emailed and downloaded again.

### Add organization

"Add organization" on Organizations opens `/organizations/new` for every approved user: the same fields as the record's edit form (`ORGANIZATION_FORM_GROUPS`), including the lead's phone and emails, validated by `parseNewOrganization` (name required, then `parseOrganizationEdit`, so the phone is normalised exactly as the import does). The rep defaults to the person adding it. A rep without "Can assign reps" can only add for themselves (the field isn't shown); admins and reps with the permission pick any approved person or Nobody. `createOrganization` (`src/server/organizations.ts`) re-checks all of that, then in one transaction creates the organization, one lead with status New and a `status_change` timeline row "Added by Sehar.", and publishes `lead.changed` so open lists gain it.

**Duplicate warning.** Before creating it, `findDuplicateOrganizations` looks for organizations (not in Trash) with the same EIN, the same name and domain (the import's dedupe rule: ignoring case and spacing, and scheme, `www.` and path; not when both have EINs and they differ), or a lead with the same phone. Any match returns the matches instead of creating anything, and the form shows "This may already be in the CRM" with a link to each match the person may see and the reasons ("same EIN"). A match the person can't see (another rep's) reads "An organization assigned to another rep", with no name or link. It warns and doesn't block: "Add anyway" sends the form again with `acknowledgeDuplicates`, and no Review item is created.

### Test-only routes

`POST /api/test/seed` loads the mock data, `POST /api/test/fixtures` creates one organization with one lead, so each Playwright test works on a lead of its own, and `POST /api/test/users` puts one properlypr.com user into a given role and status (`GET` answers the pending count the admins' badge should show). Both answer 404 unless `E2E_TEST_ROUTES=1` (only `playwright.config.ts` sets it) and the code was built for development or test: `src/server/test-routes.ts` uses the same build-time `process.env.NODE_ENV` guard as the sign-in stub, so a `next build` compiles them to "not found".

## Do-not-call

`leads.doNotCall` is the single flag. Setting status to "Do not call" (or "No call-back") sets it, and so does importing a CSV row whose Status says so (the lead is still New), and only an admin clears it: moving the lead to another status later keeps the flag (`writeLeadChange` only ever sets it, except with the admin-only `clearDoNotCall` option used by "Clear do not call" on `/do-not-call`, unit 1.7, which needs a reason and leaves a `dnc_cleared` timeline row). Moving a lead to Trash and restoring it keep the flag. Any server function that would email or text a lead checks the flag first and throws `DoNotCallError`. The UI also hides the actions (no `tel:` or `mailto:` links, a hatched "Do not call" banner in the slide-over, left out of Today's call lists), but the server check is the one that counts. The CSV download leaves do-not-call leads out on the server. DNC also blocks calls (Sales Dialer, click-to-call) and export to JustCall; the same server-side check applies.

## Database in each environment

| Environment | Driver | Where |
| --- | --- | --- |
| Production | `pg` | `DATABASE_URL` (host decided later) |
| Development | PGlite | `.data/dev/` (gitignored) |
| Tests | PGlite | in memory, migrated fresh per test file |

`src/db/client.ts` chooses by `DATABASE_URL`. Drizzle schema and migrations are shared, so the same SQL runs everywhere.

### Team test deployment (2026-12-19)

- App: Vercel project `properlypr-crm` in the `waleedarifsiddiquis-projects` account, connected to GitHub `waleedarifsiddiqui/ProperlyPR-CRM-System`; every push to `master` deploys production. Production URL: https://properlypr-crm-gold.vercel.app (`properlypr-crm.vercel.app` was taken). Node 26.
- Database: Railway project "ProperlyPR CRM database" (ProperlyPR workspace), Postgres 18 service with a public TCP proxy (`acela.proxy.rlwy.net:41363`, database `railway`). Vercel's `DATABASE_URL` points at the proxy.
- Vercel production variables: `DATABASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_SECRET`, `INITIAL_ADMIN_EMAILS`, `AUTH_TRUST_HOST=true`. Set with `vercel env add` from a logged-in CLI; values never go in the repo.
- Migrations and seed are run from a developer machine with `DATABASE_URL` set in the shell: `npm run db:migrate` then (test data only) `npm run db:seed`. The seed refuses to run with `NODE_ENV=production`; it was run once on 2026-12-19 (60 organizations, 60 leads, 5 sample users). Wipe and re-migrate before real use.
- Google OAuth: the redirect URI `https://properlypr-crm-gold.vercel.app/api/auth/callback/google` must be registered on the OAuth client.
- Live updates use the in-process event bus; on Vercel each function instance has its own bus, so cross-user live updates are not reliable there until the LISTEN/NOTIFY transport (Live updates, above) exists. Single-user flows and the SSE reconnect fallback still work.
## Testing

- Unit/integration (Vitest): helpers, CSV import (`tests/unit/org-import.test.ts` reads files; `tests/unit/imports.test.ts` covers the server side: reps, do-not-call, phones, dedupe, one transaction, the Download CSV round trip, 5,000 rows, Review), authorization in server functions, the do-not-call refusal, the domain check at sign-in.
- E2E (Playwright, port 3100, mobile viewport included): sign-in refusal for non-properlypr accounts (via a test-only auth stub enabled by `E2E_AUTH_STUB=1`, never in production builds), pending-approval page, admin approving a user, import → assign → status change flow. `tests/e2e/import.spec.ts` covers the import screen (preview counts, import, summary, the batch filter, Review, another browser's open board, unusable and oversized files, and, since unit 1.6, a rep's own import with rows for other reps and another rep's organization) with no sideways scrolling at each step. A `seed` project loads the mock data into the test server's in-memory database first; the workspace tests (`tests/e2e/workspace.spec.ts`) cover live updates across two browser sessions, dragging on the board, Move to on phones, the slide-over, the palette, dark mode and do-not-call. `tests/e2e/users.spec.ts` covers Settings → Users: approving a sign-up (the person's waiting page moves on by itself, admins' counts follow live), the rep's "Admins only" page, disabling someone (live sign-out, next navigation, the leftover cookie on `/sign-in`), adding a user (gmail.com refused on screen; a properlypr.com address gets straight in), the assign-reps permission and no sideways scrolling with a row menu open. `tests/unit/user-admin.test.ts` runs the server functions through the real `requireUser()`/`requireAdmin()`. Unit 1.5: `tests/unit/organizations.test.ts` (the record, its visibility and Trash state, review items, editing and its permissions, approved-only team list, Overdue without do-not-call, hidden-row events for bulk assign), `tests/unit/export-cap.test.ts` (10,001 rows against the 10,000 cap) and `tests/e2e/organization.spec.ts` (the record from the table, board and slide-over, live status, editing, rep permissions, do-not-call and Trash, the rep filter, rows leaving a rep's screens after a bulk assign and after an import), each screen checked for sideways scrolling on the phone and desktop projects. Unit 1.6: `tests/unit/lead-record.test.ts` (the working-field rules and Eastern time, `updateLeadWork` and `markLeadDoNotCall` with their permissions, events and timeline rows, a status change with a note, the Interested list's visibility and agreed-time sort, `claimLead` with its events and refusals), the rep-import cases in `tests/unit/imports.test.ts` ("a rep's import": assignments to other reps, another rep's organization left alone but marked do not call, the preview's redaction, the batch list per person) and `tests/e2e/lead-record.spec.ts` (editing the working fields from the slide-over and the record with a live update on another open record, a rep editing an unassigned lead, status with a note from the slide-over and Move to, Mark do not call with Cancel and Undo, Assign to me from the slide-over and the record with another rep's open list dropping the lead, the Interested list's columns, sort, slide-over, record, download and a rep's view), each form checked for sideways scrolling on both projects. Note for e2e authors: the test sign-in renames whoever signs in after their address ("sehar"), so tests that pick a seeded rep by name ("Eman") must not sign in as that rep. The board's phone column select is disabled until the board hydrates, which fixed the flaky `workspace.spec.ts` "Move to saves the status on a phone-sized board". Unit 1.7: `tests/unit/records.test.ts` (Move to Trash and restore with their permissions, events, timeline rows and what a trashed lead leaves (lists, Interested, Today, CSV, Review); restore keeping status, flag and history; the Trash list; the Do Not Call list and the `marks_do_not_call` backfill; clearing do not call (admins only, reason required, status rules, events); adding an organization with its permissions and duplicate warning; Review's filter and redaction) and `tests/e2e/records.spec.ts` (a rep's Move to Trash from the record with another rep's open list dropping it live, the Trash page and Restore; an admin's bulk Move to Trash with Undo and from a board card; the Do Not Call list for a rep and an admin, clearing with a required reason; adding an organization as a rep and as an admin with the duplicate warnings; Review's filter, a rep's redacted view and an item leaving Review when its organization goes to Trash), each screen checked for sideways scrolling on the phone and desktop projects.
- `npm run check` runs lint, typecheck, tests and build. Every unit must pass it before review.

## Time

Store UTC. Display in `America/New_York` with `Intl.DateTimeFormat`. CSV dates (`YYYY-MM-DD`) are dates, not instants; "Agreed time (ET)" is parsed as Eastern.

## Integrations (later phases)

- JustCall: webhook route `api/justcall/webhook` verifies the signature, matches the call's phone to leads, writes `calls`, updates lead status, and pushes the change to open clients (SSE) so no refresh is needed. No match or several matches → `review_items` for admins and reps.
- N8N: `api/n8n/notes` with a shared secret header.
- Twilio SMS and email: outbound only through `src/server/messaging.ts`, which enforces do-not-call.
