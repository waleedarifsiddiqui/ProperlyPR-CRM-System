import { eq } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { companySettings, users } from "@/db/schema";
import { parseCompanyPhone } from "@/lib/email-templates";
import { requireAdmin } from "./auth";
import { InvalidInputError } from "./errors";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Unit 5.2 (done rule `docs/done/follow-up.md` 9b: "remove rep name theyre
 * all from properly pr", "ProperlyPR + shared phone"): the one shared phone
 * number every email the CRM drafts or prefills is signed with, set by an
 * admin on Settings → "Company phone". One row (`company_settings`, id
 * 'default'); with none, or with the phone cleared, emails are signed
 * "ProperlyPR" alone.
 *
 * - `loadCompanyPhone`: for the template fill (src/server/step-email.ts) and
 *   the AI prompts (src/server/ai-draft*.ts). Read on every use, so a change
 *   applies to the next compose panel and the next draft.
 * - `getCompanyPhone`, `saveCompanyPhone`: the Settings card, admins only
 *   (`requireAdmin` first, so a rep calling the action directly is refused).
 */

type Reader = Database | Tx;

export interface CompanyPhoneView {
  /** 10 digits, or null while none is set. */
  phone: string | null;
  /** ISO instant of the last save, or null if never saved. */
  updatedAt: string | null;
  updatedByName: string | null;
}

/** The company phone, 10 digits, or null while none is set. */
export async function loadCompanyPhone(reader: Reader): Promise<string | null> {
  const [row] = await reader.select({ phone: companySettings.phone }).from(companySettings).where(eq(companySettings.id, "default")).limit(1);
  return row?.phone ?? null;
}

async function view(reader: Reader): Promise<CompanyPhoneView> {
  const [row] = await reader
    .select({ phone: companySettings.phone, updatedAt: companySettings.updatedAt, editorName: users.name, editorEmail: users.email })
    .from(companySettings)
    .leftJoin(users, eq(companySettings.updatedById, users.id))
    .where(eq(companySettings.id, "default"))
    .limit(1);
  if (!row) return { phone: null, updatedAt: null, updatedByName: null };
  return {
    phone: row.phone,
    updatedAt: row.updatedAt.toISOString(),
    updatedByName: row.editorEmail ? displayName({ name: row.editorName, email: row.editorEmail }) : null,
  };
}

/** Settings' "Company phone" card (admins). */
export async function getCompanyPhone(): Promise<CompanyPhoneView> {
  await requireAdmin();
  return view(await getDb());
}

/** Saves (or clears, with an empty value) the company phone (admins). */
export async function saveCompanyPhone(input: unknown): Promise<CompanyPhoneView> {
  const user = await requireAdmin();
  const parsed = parseCompanyPhone(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  const values = { phone: parsed.phone, updatedById: user.id, updatedAt: new Date() };
  await db
    .insert(companySettings)
    .values({ id: "default", ...values })
    .onConflictDoUpdate({ target: companySettings.id, set: values });
  return view(db);
}
