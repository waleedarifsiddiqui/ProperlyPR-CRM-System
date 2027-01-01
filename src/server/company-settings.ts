import { eq, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { companySettings, users } from "@/db/schema";
import { parseCompanyPhone } from "@/lib/email-templates";
import { DEFAULT_SIGNATURE, fillSignature, parseSignatureInput } from "@/lib/signature";
import { requireAdmin, type CurrentUser } from "./auth";
import { audit, auditDiff } from "./audit";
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
 *
 * Unit 3.23 (done rule `docs/done/sender-identity.md` 2) adds Hunza Khan's
 * signature to the same row (`signature`, below): every email ends with it,
 * and its `{company_phone}` is this phone. Since then the phone is signed
 * under Hunza's name, not "ProperlyPR" alone.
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
    .select({
      phone: companySettings.phone,
      createdAt: companySettings.createdAt,
      updatedAt: companySettings.updatedAt,
      editorName: users.name,
      editorEmail: users.email,
    })
    .from(companySettings)
    .leftJoin(users, eq(companySettings.updatedById, users.id))
    .where(eq(companySettings.id, "default"))
    .limit(1);
  // Unit 3.23: a row first written by saving the signature has never had its phone saved.
  if (!row || (row.phone === null && !row.editorEmail && row.updatedAt.getTime() === row.createdAt.getTime())) {
    return { phone: null, updatedAt: null, updatedByName: null };
  }
  return {
    phone: row.phone,
    updatedAt: row.updatedAt.toISOString(),
    updatedByName: row.editorEmail ? displayName({ name: row.editorName, email: row.editorEmail }) : null,
  };
}

// --- Hunza Khan's signature (unit 3.23) -----------------------------------------------------

/**
 * Unit 3.23 (done rule `docs/done/sender-identity.md` 2): the signature every
 * email the CRM sends ends with, filled in (`{company_phone}` replaced with
 * the company phone, src/lib/signature.ts). Read on every use, so a change
 * applies to the next compose panel and the next send.
 *
 * - `loadSignature`: for the send paths (src/server/email.ts, dock.ts), the
 *   compose panel's read-only copy, and the template and draft fills
 *   (src/server/step-email.ts, ai-draft-any.ts), which take a sign-off off
 *   their end so there is no second one.
 * - `getEmailSignature`, `saveEmailSignature`, `resetEmailSignature`:
 *   Settings → "Email signature", admins only (`requireAdmin` first).
 */
export async function loadSignature(reader: Reader): Promise<string> {
  const [row] = await reader
    .select({ phone: companySettings.phone, signature: companySettings.signature })
    .from(companySettings)
    .where(eq(companySettings.id, "default"))
    .limit(1);
  return fillSignature(row?.signature ?? null, row?.phone ?? null);
}

export interface EmailSignatureView {
  /** The text as an admin edits it (`{company_phone}` left in); the default while none is saved. */
  text: string;
  /** Whether it is the default (never saved, or put back). */
  isDefault: boolean;
  /** ISO instant of the last save, or null if never saved. */
  savedAt: string | null;
  savedByName: string | null;
}

async function signatureView(reader: Reader): Promise<EmailSignatureView> {
  const [row] = await reader
    .select({
      signature: companySettings.signature,
      savedAt: companySettings.signatureUpdatedAt,
      editorName: users.name,
      editorEmail: users.email,
    })
    .from(companySettings)
    .leftJoin(users, eq(companySettings.signatureUpdatedById, users.id))
    .where(eq(companySettings.id, "default"))
    .limit(1);
  const text = row?.signature ?? DEFAULT_SIGNATURE;
  return {
    text,
    isDefault: text === DEFAULT_SIGNATURE,
    savedAt: row?.savedAt ? row.savedAt.toISOString() : null,
    savedByName: row?.savedAt && row.editorEmail ? displayName({ name: row.editorName, email: row.editorEmail }) : null,
  };
}

/** Settings' "Email signature" card (admins). */
export async function getEmailSignature(): Promise<EmailSignatureView> {
  await requireAdmin();
  return signatureView(await getDb());
}

async function writeSignature(signature: string | null, user: CurrentUser): Promise<EmailSignatureView> {
  const db = await getDb();
  // The signature's own "last saved"; the phone's `updatedAt` / `updatedById` are left as they are.
  // (`updatedAt` is kept explicitly: Drizzle's `$onUpdate` would otherwise move it on the upsert.)
  const values = { signature, signatureUpdatedById: user.id, signatureUpdatedAt: new Date() };
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ signature: companySettings.signature }).from(companySettings).where(eq(companySettings.id, "default")).for("update").limit(1);
    await tx
      .insert(companySettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: companySettings.id, set: { ...values, updatedAt: sql`${companySettings.updatedAt}` } });
    // Unit 6.3: the signature as it was and as it is (null: the default).
    const changes = auditDiff({ signature: before?.signature ?? null }, { signature });
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "settings.signature_changed",
        target: { type: "settings", id: "email_signature", label: "Email signature" },
        ...changes,
        details: signature === null ? { reset: true } : null,
      });
    }
  });
  return signatureView(db);
}

/** Saves the signature (admins). Empty, unknown placeholders and over-long text are refused (`parseSignatureInput`). */
export async function saveEmailSignature(input: unknown): Promise<EmailSignatureView> {
  const user = await requireAdmin();
  const parsed = parseSignatureInput(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return writeSignature(parsed.signature, user);
}

/** Puts back the default signature (admins). */
export async function resetEmailSignature(): Promise<EmailSignatureView> {
  const user = await requireAdmin();
  return writeSignature(null, user);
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
  await db.transaction(async (tx) => {
    const [before] = await tx.select({ phone: companySettings.phone }).from(companySettings).where(eq(companySettings.id, "default")).for("update").limit(1);
    await tx
      .insert(companySettings)
      .values({ id: "default", ...values })
      .onConflictDoUpdate({ target: companySettings.id, set: values });
    const changes = auditDiff({ phone: before?.phone ?? null }, { phone: parsed.phone });
    if (changes) {
      await audit(tx, {
        actor: user,
        action: "settings.company_phone_changed",
        target: { type: "settings", id: "company_phone", label: "Company phone" },
        ...changes,
      });
    }
  });
  return view(db);
}
