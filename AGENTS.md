# ProperlyPR CRM: notes for agents

A CRM for the ProperlyPR sales team. Read `docs/decisions.md` (product decisions) and `docs/roadmap.md` (what gets built, in what order) before changing anything. `docs/architecture.md` explains how the code is organised: never read it whole; search it, or read only the lines you need. The user's "done" rules live in `docs/done/`; only the user edits those.

## Stack

- Next.js (App Router, TypeScript, React Server Components, Server Actions). Before writing Next.js code, read the relevant guide in `node_modules/next/dist/docs/`; do not rely on memory of older versions.
- Tailwind CSS. UI follows the frontend-design skill at `~/.claude/skills/frontend-design/SKILL.md`. Mobile-first: every screen must work on a phone with no horizontal scrolling.
- Drizzle ORM. Postgres in production (`pg` driver, `DATABASE_URL`). Locally and in tests, an embedded Postgres via PGlite in `.data/` (dev) or in memory (tests), so nothing needs installing. Migrations are generated with `drizzle-kit` and committed in `drizzle/`.
- Auth.js (next-auth v5) with the Google provider. Only `@properlypr.com` Google Workspace accounts are allowed; the check is enforced server-side in the `signIn` callback, and a new user is `pending` until an admin approves them.
- Tests: Vitest for unit and integration tests (against PGlite), Playwright for end-to-end tests on port **3100**. Tests run against a fresh database each run.
- Dates are stored in UTC and displayed in US Eastern (`America/New_York`).

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the app on http://localhost:3000 with the embedded dev database |
| `npm run build` | Production build (must pass) |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest, once |
| `npm run test:e2e` | Playwright on port 3100 (starts its own server) |
| `npm run db:generate` | Generate a migration from schema changes |
| `npm run db:migrate` | Apply migrations |
| `npm run db:seed` | Load mock data for development |
| `npm run check` | lint + typecheck + test + build, the gate every unit must pass |

## Rules of the road

- One worker at a time. Workers share this checkout, the embedded database and port 3100.
- Keep server-side authorization close to the data: every query that returns leads, organizations or users goes through `src/server/` functions that take the current session and enforce role (Admin/Rep) and approval status. UI hiding is never the only check.
- Do-not-call is enforced in the server layer: any function that sends email or SMS, places or dials a call, or exports to JustCall must refuse a lead with `doNotCall = true`. These are done rules (`docs/done/all-features.md`, rules 2 and 5).
- Every feature ships with tests. A feature without passing tests is not done (`docs/done/all-features.md`, rule 4).
- Soft delete only: `deletedAt` on organizations and leads. "Trash" lists them; nothing is hard-deleted from the UI.
- Workers never commit, push or deploy. The orchestrator makes one commit per unit, right after the unit passes its review gate (user decision, 2026-12-19). Push and deploy only when the user asks. Never commit `.env*` files or `.data/`.

## Windows notes

Windows Controlled Folder Access blocks Git Bash tools (`touch`, `mkdir`, `>` redirects) from writing in this folder, and the error is a misleading "No such file or directory". Create and edit files with the Write and Edit tools. Node, npm and PowerShell write normally. Do not try to turn the protection off.
