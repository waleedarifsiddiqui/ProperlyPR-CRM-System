-- Unit 4.1b (done rules reporting.md 2 and 3): the Won status.
-- Only the enum value is added here. Drizzle's migrator runs every pending migration file in ONE
-- transaction, and Postgres refuses to use an enum value in the transaction that added it, so no
-- statement in this file (or in a later file applied in the same run) may write 'won'. None needs to:
-- Won's probability (100, fixed) is a default in code (src/lib/deal.ts), not a status_probabilities row.
ALTER TYPE "public"."lead_status" ADD VALUE 'won';
