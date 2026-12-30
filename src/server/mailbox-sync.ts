import { eq } from "drizzle-orm";
import type { Database } from "@/db/client";
import { mailboxSync, sharedMailbox } from "@/db/schema";
import { GMAIL_READ_SCOPE, hasScope, type InboxReadView } from "@/lib/email";
import type { Tx } from "./leads";

/**
 * Where the inbox poll of the shared mailbox is (unit 5.4; docs/done/email-replies.md
 * rules 2 and 7): the one `mailbox_sync` row, and what Settings shows about
 * reading. Kept apart from `shared_mailbox` (the permission) so that
 * reconnecting, which replaces the permission, keeps the place the poll had
 * reached: nothing is missed and nothing is read twice.
 */

export const SYNC_ID = "shared";

type Reader = Database | Tx;
export type MailboxSyncRow = typeof mailboxSync.$inferSelect;

/** The sync row, made on first use. */
export async function loadSync(db: Reader): Promise<MailboxSyncRow> {
  const [row] = await db.select().from(mailboxSync).where(eq(mailboxSync.id, SYNC_ID)).limit(1);
  if (row) return row;
  await db.insert(mailboxSync).values({ id: SYNC_ID }).onConflictDoNothing({ target: mailboxSync.id });
  const [made] = await db.select().from(mailboxSync).where(eq(mailboxSync.id, SYNC_ID)).limit(1);
  return made!;
}

export async function updateSync(db: Reader, patch: Partial<Omit<MailboxSyncRow, "id" | "createdAt">>): Promise<void> {
  await loadSync(db);
  await db
    .update(mailboxSync)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(mailboxSync.id, SYNC_ID));
}

/**
 * Settings' view of reading (rules 1, 2 and 7). `configured`: whether this
 * server has a Google client at all.
 */
export async function loadInboxReadView(db: Reader, { configured }: { configured: boolean }): Promise<InboxReadView> {
  const [mailbox] = await db.select({ id: sharedMailbox.id, scope: sharedMailbox.scope }).from(sharedMailbox).limit(1);
  const [sync] = await db.select().from(mailboxSync).where(eq(mailboxSync.id, SYNC_ID)).limit(1);
  const times = {
    lastCheckedAt: sync?.lastCheckedAt?.toISOString() ?? null,
    lastSuccessAt: sync?.lastSuccessAt?.toISOString() ?? null,
    lastError: sync?.lastError ?? null,
  };
  if (!configured || !mailbox) return { state: "off", ...times };
  if (sync?.readLostMailboxId && sync.readLostMailboxId === mailbox.id) {
    return { state: "lost", ...times, lastError: sync.readLostReason ?? sync.lastError ?? null };
  }
  if (!hasScope(mailbox.scope, GMAIL_READ_SCOPE)) return { state: "needs_reconnect", ...times };
  return { state: "on", ...times };
}
