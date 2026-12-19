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

Everyone else at properlypr.com who signs in is created as a pending rep and sees "Waiting for approval" until an admin approves them (admin user management is roadmap unit 1.3). A disabled user is signed out and told so on the sign-in page.

In production, also set `AUTH_URL` to the app's public URL (or `AUTH_TRUST_HOST=true` behind a trusted proxy).

The end-to-end tests don't use Google: `npm run test:e2e` starts its own server with `E2E_AUTH_STUB=1`, which adds a test-only sign-in form. Production builds ignore that variable.

## Checks

| Command | What it does |
| --- | --- |
| `npm run check` | lint, typecheck, unit tests and production build; every change must pass it |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript |
| `npm test` | Vitest unit and integration tests (`tests/unit/`), each file on a fresh in-memory database |
| `npm run test:e2e` | Playwright end-to-end tests (`tests/e2e/`) on a phone and a desktop viewport. Starts its own server on port 3100 with an in-memory database |

Before the first `npm run test:e2e`, install the browser once: `npx playwright install chromium`.

## Database

| Command | What it does |
| --- | --- |
| `npm run db:generate` | Generate a migration in `drizzle/` after changing `src/db/schema.ts` |
| `npm run db:migrate` | Apply migrations to Postgres (`DATABASE_URL`) or the embedded database |
| `npm run db:seed` | Load mock data for development (see below) |

Commit the generated files in `drizzle/`. Never commit `.env` or `.data/`.

### Mock data

`npm run db:seed` (with `npm run dev` stopped) migrates the database and loads about 60 organizations, each with one lead: the six rows of the sample CSV in `docs/samples/` plus generated New Jersey nonprofits and small businesses. They cover every status and work tab, every rep and some unassigned leads, with due dates and agreed call-back times around today (US Eastern), a status history for each lead, a do-not-call lead that has since moved to another status, two organizations sharing a phone number, and two Review items. The team is the three first admins (`waleed@`, `hunza@`, `social@properlypr.com`), and two approved reps, Sehar and Eman.

Running it again changes nothing (every row has a fixed id). It refuses to run when `NODE_ENV=production`. The seeded users can't sign in with Google until they really have properlypr.com accounts; sign in as one of the first admins to see everything.

## Using the workspace

- **Today** is the day in Eastern time: who to call next, agreed call-back times on a day rail, what is due, overdue follow-ups and what changed today.
- **Organizations** has a table (sort, filter, search, saved views, bulk status and rep changes, Download CSV of the current filter) and a board (`?view=board`): drag a card to another column on a computer, or use **Move to** on a phone. **Interested leads** is the same table limited to Interested and Meeting booked.
- Click any lead to open it in a slide-over: change its status, add a note, see its timeline. Do-not-call leads show a banner and have no call or email links, and are left out of CSV downloads.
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
