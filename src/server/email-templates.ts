import { eq, inArray } from "drizzle-orm";
import { getDb, type Database } from "@/db/client";
import { emailTemplates, users } from "@/db/schema";
import {
  DEFAULT_FOLLOW_UP_TEMPLATES,
  FOLLOW_UP_TEMPLATE_INFO,
  FOLLOW_UP_TEMPLATE_KEYS,
  isFollowUpTemplateKey,
  parseRepPhone,
  parseTemplateInput,
  type FollowUpTemplateKey,
  type TemplateText,
  type TemplateView,
} from "@/lib/email-templates";
import { requireAdmin, requireUser } from "./auth";
import { InvalidInputError, NotFoundError } from "./errors";
import { displayName } from "./lead-summary";
import type { Tx } from "./leads";

/**
 * Email templates on the server (unit 3.7a-2; done rule follow-up.md 7).
 *
 * - `loadTemplate`: the template for a key (the row, else the default that
 *   ships), for the compose panel's "body for this step" (src/server/step-email.ts).
 * - `listFollowUpTemplates`, `saveFollowUpTemplate`, `resetFollowUpTemplate`:
 *   Settings → "Follow-up email templates", admins only (`requireAdmin`
 *   first, so a rep calling the actions directly is refused).
 * - `getMyDetails`, `saveMyPhone`: Settings → "Your details", every signed-in
 *   person, their own row only. Since unit 5.2 (done rule follow-up.md 9b) no
 *   email uses it: since unit 3.23 every email ends with Hunza Khan's
 *   signature and the company phone (src/server/company-settings.ts). The
 *   phone is kept for the person's own record.
 */

type Reader = Database | Tx;

/** The template for a key: the saved row, or the default that ships with the CRM. */
export async function loadTemplate(reader: Reader, key: FollowUpTemplateKey): Promise<TemplateText> {
  const [row] = await reader
    .select({ subject: emailTemplates.subject, body: emailTemplates.body })
    .from(emailTemplates)
    .where(eq(emailTemplates.key, key))
    .limit(1);
  return row ?? { ...DEFAULT_FOLLOW_UP_TEMPLATES[key] };
}

async function templateViews(reader: Reader): Promise<TemplateView[]> {
  const rows = await reader
    .select({
      key: emailTemplates.key,
      subject: emailTemplates.subject,
      body: emailTemplates.body,
      updatedById: emailTemplates.updatedById,
      createdAt: emailTemplates.createdAt,
      updatedAt: emailTemplates.updatedAt,
      editorName: users.name,
      editorEmail: users.email,
    })
    .from(emailTemplates)
    .leftJoin(users, eq(emailTemplates.updatedById, users.id))
    .where(inArray(emailTemplates.key, [...FOLLOW_UP_TEMPLATE_KEYS]));
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return FOLLOW_UP_TEMPLATE_KEYS.map((key) => {
    const row = byKey.get(key);
    const text = row ? { subject: row.subject, body: row.body } : DEFAULT_FOLLOW_UP_TEMPLATES[key];
    const fallback = DEFAULT_FOLLOW_UP_TEMPLATES[key];
    // The migration's rows were never saved by anyone: no editor, and updated_at still their created_at.
    const edited = Boolean(row && (row.updatedById !== null || row.updatedAt.getTime() > row.createdAt.getTime()));
    return {
      key,
      ...FOLLOW_UP_TEMPLATE_INFO[key],
      subject: text.subject,
      body: text.body,
      isDefault: text.subject === fallback.subject && text.body === fallback.body,
      updatedAt: edited && row ? row.updatedAt.toISOString() : null,
      updatedByName: row?.editorEmail ? displayName({ name: row.editorName, email: row.editorEmail }) : null,
    };
  });
}

/** Settings' templates (admins). */
export async function listFollowUpTemplates(): Promise<TemplateView[]> {
  await requireAdmin();
  return templateViews(await getDb());
}

async function upsertTemplate(key: FollowUpTemplateKey, text: TemplateText, userId: string): Promise<TemplateView> {
  const db = await getDb();
  const values = { subject: text.subject, body: text.body, updatedById: userId, updatedAt: new Date() };
  await db
    .insert(emailTemplates)
    .values({ key, ...values })
    .onConflictDoUpdate({ target: emailTemplates.key, set: values });
  const view = (await templateViews(db)).find((t) => t.key === key);
  if (!view) throw new NotFoundError("That template doesn't exist.");
  return view;
}

/** Saves one follow-up template (admins). The next compose panel opened from that step uses it. */
export async function saveFollowUpTemplate(key: unknown, input: unknown): Promise<TemplateView> {
  const user = await requireAdmin();
  if (!isFollowUpTemplateKey(key)) throw new NotFoundError("That template doesn't exist.");
  const parsed = parseTemplateInput(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  return upsertTemplate(key, parsed.template, user.id);
}

/** Puts back the text a template ships with (admins). */
export async function resetFollowUpTemplate(key: unknown): Promise<TemplateView> {
  const user = await requireAdmin();
  if (!isFollowUpTemplateKey(key)) throw new NotFoundError("That template doesn't exist.");
  return upsertTemplate(key, DEFAULT_FOLLOW_UP_TEMPLATES[key], user.id);
}

// --- Your details --------------------------------------------------------------------

export interface MyDetails {
  /** The account's name, else the address's local part. */
  name: string;
  /** 10 digits, or null. */
  phone: string | null;
}

/** The person's name and saved phone (Settings → Your details; no email uses them since unit 5.2). */
export async function loadRepDetails(reader: Reader, userId: string): Promise<{ name: string | null; phone: string | null } | null> {
  const [row] = await reader.select({ name: users.name, email: users.email, phone: users.phone }).from(users).where(eq(users.id, userId)).limit(1);
  return row ? { name: displayName(row), phone: row.phone } : null;
}

/** Settings → Your details, for the signed-in person. */
export async function getMyDetails(): Promise<MyDetails> {
  const user = await requireUser();
  const details = await loadRepDetails(await getDb(), user.id);
  return { name: details?.name ?? displayName(user) ?? user.email, phone: details?.phone ?? null };
}

/** Saves (or clears, with an empty value) the signed-in person's own phone. Nobody else's. */
export async function saveMyPhone(input: unknown): Promise<MyDetails> {
  const user = await requireUser();
  const parsed = parseRepPhone(input);
  if (!parsed.ok) throw new InvalidInputError(parsed.error);
  const db = await getDb();
  await db.update(users).set({ phone: parsed.phone, updatedAt: new Date() }).where(eq(users.id, user.id));
  return getMyDetails();
}
