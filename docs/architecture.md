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
      settings/users/       Admin user management
    api/                    Route handlers for webhooks and exports
      events/               Live updates (server-sent events), signed-in users only
      account/status/       Where this browser belongs now (approved, pending, signed out)
      leads/[id]/           One lead with its timeline (the slide-over loads this)
      leads/export/         CSV download of the current filter (24 sample columns)
      search/               Command palette search
      test/seed, test/fixtures, test/users   Test-only (see "Test-only routes")
    actions/leads.ts        Server Actions: change status (one or bulk), add note, assign rep
    actions/users.ts        Server Actions for Settings → Users
  components/
    shell/                  Sidebar, top bar (live signal, Eastern clock), page frame, theme toggle
    workspace/              Workspace provider: live store (SSE), toasts, command palette,
                            shortcuts, slide-over host, modal, theme script
    leads/                  Smart table, filter bar, saved views, pipeline board, slide-over
    today/                  Today view
  server/                   All data access and business rules. Each function takes the
                            session and enforces role + approval. UI never queries the DB.
    auth.ts                 NextAuth(), requireUser(), requireAdmin(), session state
    auth-config.ts          Auth.js providers and callbacks (domain check at sign-in)
    sign-in-policy.ts       Pure rules: domain check, initial admins, access decisions
    leads.ts                List/filter/sort/page leads, board, Today, get one lead, change
                            status (writes history), notes, assign rep, CSV export
    organizations.ts        Organization-level list and lookup
    team.ts  search.ts      Team list for filters; palette search
    user-admin.ts           Settings → Users: approve, reject, add, roles, permissions,
                            disable, enable, remove, history (admins only)
    user-rules.ts           Pure rules: the user-management safety rails
    lead-access.ts          Pure rules: who can see, change and reassign a lead
    events.ts               Event bus for live updates (see "Live updates")
    errors.ts               ForbiddenError, NotFoundError, InvalidInputError, DoNotCallError
    api-auth.ts             401 JSON for route handlers instead of a redirect
    test-routes.ts          Guard for the test-only routes
    users.ts  imports.ts  review.ts  trash.ts
  proxy.ts                  Optimistic redirect to /sign-in when there is no session cookie
  db/
    schema.ts               Drizzle schema
    client.ts               Picks pg (DATABASE_URL set) or PGlite (otherwise)
    seed-data.ts            Mock data (deterministic, idempotent, refuses production)
    seed.ts                 `npm run db:seed`: migrates, then loads seed-data.ts
  lib/                      Pure helpers, safe in the browser: csv, phone, Eastern time,
                            statuses, lead query (URL ⇄ filters), shared lead types
drizzle/                    Generated migrations (committed)
tests/
  unit/                     Vitest: helpers and server functions against PGlite
  e2e/                      Playwright: flows in a real browser on port 3100
docs/                       Decisions, roadmap, done rules, sample CSVs
```

## Data model (phase 1)

All tables have `id` (uuid), `createdAt`, `updatedAt`. Organizations and leads also have `deletedAt` for soft delete.

- **users**: `email` (unique, must end `@properlypr.com`), `name`, `image`, `role` (`admin` | `rep`), `status` (`pending` | `approved` | `disabled`), `approvedBy`, `approvedAt`, `lastSignInAt`, `canAssignReps`, `disabledReason`. First admins come from the `INITIAL_ADMIN_EMAILS` env var: on their first sign-in they are created as approved admins. Everyone else is created `pending`, unless an admin added them first (then they are approved already).
- **user_events**: the user-management audit trail (`actorId`, `subjectId`, `subjectEmail`, `action`, `details`); see "User management".
- **organizations**: `name`, `industry` (free text; general category for any kind of business), `ein` (optional), `website`, `domain`, `mailingAddress`, `focusArea` (IRS code, optional), `mission`, `reportedRevenueUsd` (optional), `taxPeriod` (optional), `researchNotes`, `researchSource`, `assignedRepId` (FK users, nullable), `importBatchId`.
- **leads**: `organizationId` (FK; one lead per organization today, but the FK is on the lead so an organization can have many later), `personName`, `contactRole`, `phone` (normalised to 10 digits, nullable), `workingEmail`, `publishedEmailCandidate`, `emailAllowed` (`yes` | `no` | `unknown`), `permissionEvidence`, `workTab`, `status` (the call-outcome statuses in `decisions.md`), `nextStep`, `dueDate`, `agreedTime` (timestamptz), `doNotCall` (bool, set when status becomes Do not call; stays true even if status changes later; a CHECK constraint refuses `status = do_not_call` without the flag), `assignedRepId` (denormalised copy of the organization's rep for fast filtering), `version` (integer bumped on every change, so live clients keep the newest copy of a lead).
- **lead_status_history**: `leadId`, `kind` (`status_change` | `note` | `assignment`), `fromStatus`, `toStatus`, `changedById` (nullable for system/JustCall), `source` (`manual` | `justcall` | `import`), `note`, `createdAt`. This is the lead's timeline: a note or a rep change writes a row with the status unchanged.
- **import_batches**: `fileName`, `uploadedById`, `rowCount`, `importedCount`, `reviewCount`, `createdAt`.
- **review_items**: `organizationId` or `leadId`, `reason` (`rep_not_matched` | `duplicate_phone` | `missing_phone` | `csv_row_invalid` | `wrong_number` | …), `details` (json), `resolvedAt`, `resolvedById`. The Review section lists unresolved items.

Phase 2 adds `calls`, `call_recordings`, `unmatched_calls`. Phase 4 adds `messages`.

## Authorization

- Not signed in → redirected to `/sign-in`.
- Signed in but `status = pending` → `/pending`. `disabled` → signed out with a message.
- Rep: sees organizations and leads assigned to them, plus unassigned ones; can change status, notes, do-not-call on their leads; cannot manage users or reassign reps unless an admin grants it.
- Admin: sees everything, manages users, imports CSVs, assigns reps.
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
                                                                           │ one subscription per open stream
GET /api/events (SSE, per signed-in browser) ◀── eventForViewer() filters by who may see the lead
   │ lead.changed { lead summary, change } / lead.hidden { leadId }
   ▼
LiveProvider (src/components/workspace/live.tsx): one EventSource per tab, a lead store
(useSyncExternalStore) that patches lead summaries by version, then a debounced router.refresh()
```

- **The stream.** `src/app/api/events/route.ts` answers 401 without an approved session, sends `retry: 3000` and a `ready` event, then each event the viewer may see. Every 20 s it sends a heartbeat comment and re-reads the user, closing the stream if they were disabled or removed. A rep who loses a lead (reassigned to someone else) gets `lead.hidden`, so it leaves their screens.
- **The browser.** Tables, the board, Today and the slide-over read leads through `useLiveLeads`, which overlays the newest copy from the store on the server-rendered list, so a change shows within a second without a reload. Because a patch can't tell whether a changed lead now matches a sorted, paged query, the provider also calls `router.refresh()` 700 ms after remote events to re-run the server query. A change this tab made itself is applied locally and not flashed. The top bar shows "Live", then "Updated just now" after a remote change, or "Reconnecting" when the stream drops (EventSource retries; the provider backs off if the browser gives up).
- **One process today.** The bus is in-process (kept on `globalThis` so dev hot reloads don't split it). Production with more than one instance needs a shared channel: implement `EventTransport` on Postgres `LISTEN/NOTIFY` (one listening connection per instance; NOTIFY payloads are capped at 8000 bytes, so send the lead id and re-read the summary) or Redis pub/sub, and install it at start-up with `setEventTransport()`. Phase 2's JustCall webhook publishes through the same function.

### Screens and state

- **URL is the state** for filters, sort, page and the board/table switch (`src/lib/lead-query.ts` parses and sanitises it), so views can be shared and the back button works. The open lead is `?lead=<id>`; the slide-over host reads it, so a reload reopens the record.
- **Saved views** are stored in the browser (`localStorage`, key `ppcrm:views:<userId>:<path>`), per user and per page. Chosen over a table because a view is only a URL query string, it needs no sharing yet, and it keeps this unit free of another migration. If views need to follow people across devices or be shared with the team, move them to a `saved_views` table keyed by user; the UI only needs a different read/write pair.
- **Theme.** System, light or dark, stored in `localStorage` (`ppcrm:theme`); an inline script in `<head>` sets `data-theme` on `<html>` before the first paint so there is no flash. Colours are CSS variables (`src/app/globals.css`, design in `docs/design.md`).
- **Keyboard.** Ctrl/⌘ K or `/` opens the command palette (organizations, people, sections, recently opened leads); `g t`, `g o`, `g i`, `g b` go to Today, Organizations, Interested and the board; `?` lists the shortcuts.

### CSV download

`GET /api/leads/export` returns the current filter (same query string as the table) in the 24 columns of `docs/samples/` so it re-imports cleanly. It never includes do-not-call leads; the count left out is in the `X-Left-Out-Do-Not-Call` header and the table says so. Cells are quoted and any cell starting with `=`, `+`, `-`, `@`, tab or CR (other than a number) gets a leading `'` so spreadsheets don't run it as a formula.

### Test-only routes

`POST /api/test/seed` loads the mock data, `POST /api/test/fixtures` creates one organization with one lead, so each Playwright test works on a lead of its own, and `POST /api/test/users` puts one properlypr.com user into a given role and status (`GET` answers the pending count the admins' badge should show). Both answer 404 unless `E2E_TEST_ROUTES=1` (only `playwright.config.ts` sets it) and the code was built for development or test: `src/server/test-routes.ts` uses the same build-time `process.env.NODE_ENV` guard as the sign-in stub, so a `next build` compiles them to "not found".

## Do-not-call

`leads.doNotCall` is the single flag. Setting status to "Do not call" (or "No call-back") sets it, and nothing clears it: moving the lead to another status later keeps the flag (`writeLeadChange` only ever sets it). Any server function that would email or text a lead checks the flag first and throws `DoNotCallError`. The UI also hides the actions (no `tel:` or `mailto:` links, a hatched "Do not call" banner in the slide-over, left out of Today's call lists), but the server check is the one that counts. The CSV download leaves do-not-call leads out on the server. DNC also blocks calls (Sales Dialer, click-to-call) and export to JustCall; the same server-side check applies.

## Database in each environment

| Environment | Driver | Where |
| --- | --- | --- |
| Production | `pg` | `DATABASE_URL` (host decided later) |
| Development | PGlite | `.data/dev/` (gitignored) |
| Tests | PGlite | in memory, migrated fresh per test file |

`src/db/client.ts` chooses by `DATABASE_URL`. Drizzle schema and migrations are shared, so the same SQL runs everywhere.

## Testing

- Unit/integration (Vitest): helpers, CSV import, authorization in server functions, the do-not-call refusal, the domain check at sign-in.
- E2E (Playwright, port 3100, mobile viewport included): sign-in refusal for non-properlypr accounts (via a test-only auth stub enabled by `E2E_AUTH_STUB=1`, never in production builds), pending-approval page, admin approving a user, import → assign → status change flow. A `seed` project loads the mock data into the test server's in-memory database first; the workspace tests (`tests/e2e/workspace.spec.ts`) cover live updates across two browser sessions, dragging on the board, Move to on phones, the slide-over, the palette, dark mode and do-not-call. `tests/e2e/users.spec.ts` covers Settings → Users: approving a sign-up (the person's waiting page moves on by itself, admins' counts follow live), the rep's "Admins only" page, disabling someone (live sign-out, next navigation, the leftover cookie on `/sign-in`), adding a user (gmail.com refused on screen; a properlypr.com address gets straight in), the assign-reps permission and no sideways scrolling with a row menu open. `tests/unit/user-admin.test.ts` runs the server functions through the real `requireUser()`/`requireAdmin()`.
- `npm run check` runs lint, typecheck, tests and build. Every unit must pass it before review.

## Time

Store UTC. Display in `America/New_York` with `Intl.DateTimeFormat`. CSV dates (`YYYY-MM-DD`) are dates, not instants; "Agreed time (ET)" is parsed as Eastern.

## Integrations (later phases)

- JustCall: webhook route `api/justcall/webhook` verifies the signature, matches the call's phone to leads, writes `calls`, updates lead status, and pushes the change to open clients (SSE) so no refresh is needed. No match or several matches → `review_items` for admins and reps.
- N8N: `api/n8n/notes` with a shared secret header.
- Twilio SMS and email: outbound only through `src/server/messaging.ts`, which enforces do-not-call.
