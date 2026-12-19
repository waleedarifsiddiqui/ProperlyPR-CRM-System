# Deployment

How the CRM is hosted and how a change gets from a developer's machine to the team. Last updated 2026-12-19.

## Status

- 2026-12-19: the app was uploaded to Railway and is being tested by the team at the production URL, https://crm-app-production-574b7b26.up.railway.app. Google sign-in works there. The database holds mock data from `npm run db:seed`; it will be wiped and replaced with the real CSV import before the team starts working in it.
- `crm.properlypr.com` is attached to the production service on Railway but not live: the DNS records at Bluehost are still to be added (see Custom domain).
- The earlier Vercel test site (`properlypr-crm-gold.vercel.app`) is still up and will be retired once the team has moved to the Railway URL.

## Where it runs

Railway project **ProperlyPR CRM database** (workspace "ProperlyPR's Projects", region us-west2). Two services, each present in two environments:

| | production | staging |
| --- | --- | --- |
| Git branch | `master` | `staging` |
| App URL | https://crm-app-production-574b7b26.up.railway.app (later https://crm.properlypr.com) | https://crm-app-staging-5b952540.up.railway.app |
| Database | Postgres 18, own data | Postgres 18, own data, seeded with mock data |

- **crm-app**: the Next.js app, built from the GitHub repo `waleedarifsiddiqui/ProperlyPR-CRM-System` with Railpack. Every push to the environment's branch builds and deploys it. Before each deploy Railway runs `npx tsx src/db/migrate.ts` (the pre-deploy command), so the database schema is always migrated before new code serves traffic. Health check: `GET /api/health`, 120 s timeout; restart on failure up to 5 times.
- **Postgres**: Railway's `postgres-ssl` image. The app reaches it over Railway's private network through the `DATABASE_URL` reference variable. A public TCP proxy exists per environment for running migrations or the seed from a developer machine; credentials are only in the Railway dashboard, never in the repo.

## Environment variables (names only)

Set per environment on `crm-app`: `DATABASE_URL` (reference to the Postgres service), `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST=true`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INITIAL_ADMIN_EMAILS`, `NODE_ENV=production`.

`AUTH_URL` must be the public URL of that environment (production and staging differ). Without it, Auth.js builds its OAuth callback from the host Railway's proxy presents to the container (`localhost:8080`) and Google sign-in bounces to a dead address. When the custom domain goes live, change production's `AUTH_URL` to `https://crm.properlypr.com`.

Values are copied from the developer's `.env` with the Railway CLI (`railway variables --set NAME=value`), never pasted into files in the repo. `.env*` is git-ignored.

## Google OAuth

The OAuth client must list one redirect URI per environment: `https://<app url>/api/auth/callback/google` for the production URL, the staging URL and `crm.properlypr.com`. Only `@properlypr.com` accounts can sign in; a new account waits as "pending" until an admin approves it.

## Release flow

1. Every unit of work is committed on `staging` and pushed. Railway deploys it to the staging URL within about two minutes. The team checks it there against staging data.
2. A release is `staging` merged into `master` and pushed. Railway deploys production the same way, running migrations first.
3. If a production deploy goes wrong, Railway can roll back to the previous deployment from the dashboard (database migrations are not rolled back automatically; write them so the old code still works).

## Custom domain

`crm.properlypr.com` is attached to the production `crm-app` service. For it to resolve, two records go into the properlypr.com zone at Bluehost:

- CNAME `crm` → `5jt61am1.up.railway.app`
- TXT `_railway-verify.crm` → `railway-verify=3742e90b7d498066582849ae845a1546f89e509b6a6bd0c419a8dea33a147c71`

Railway issues the TLS certificate once the records are visible. Then set production `AUTH_URL` to `https://crm.properlypr.com` and redeploy.

## Running migrations or the seed against a hosted database

From the repo, with the Railway CLI logged in and linked to the project:

```
railway run --environment staging --service Postgres -- powershell -NoProfile -Command "$env:DATABASE_URL=$env:DATABASE_PUBLIC_URL; npm run db:migrate; npm run db:seed"
```

The seed refuses to run with `NODE_ENV=production` and is for staging only. Production is migrated by the pre-deploy command; it is never seeded with mock data once real data is in.

## Known limits

- Live updates use an in-process event bus. With a single Railway instance per environment that is fine; before running more than one instance, roadmap unit 1.10 (Postgres LISTEN/NOTIFY transport) must be done.
