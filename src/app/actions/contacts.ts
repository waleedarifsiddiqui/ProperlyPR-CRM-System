"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ContactInput, ContactView } from "@/lib/contacts";
import type { ActionResult } from "@/lib/lead-types";
import { isExpectedError } from "@/server/errors";
import { addLeadContact, listLeadContacts, makePrimaryContact, removeLeadContact, updateLeadContact, type ContactResult } from "@/server/lead-contacts";

/**
 * Server Actions for the Contacts list on the record and the slide-over
 * (unit 3.10, done rules several-contacts.md 1 and 2). Thin wrappers: the
 * server functions run `requireUser()`, the edit permission and Trash checks
 * under the lead's lock, so calling these directly can't get round them.
 */

async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Contact change failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "That change wasn't saved. Check your connection and try again." };
  }
}

export async function addContactAction(leadId: string, input: ContactInput, makePrimary?: boolean): Promise<ActionResult<ContactResult>> {
  return run(() => addLeadContact(leadId, input, { makePrimary: makePrimary === true }));
}

export async function updateContactAction(leadId: string, contactId: string, input: ContactInput): Promise<ActionResult<ContactResult>> {
  return run(() => updateLeadContact(leadId, contactId, input));
}

export async function makePrimaryContactAction(leadId: string, contactId: string): Promise<ActionResult<ContactResult>> {
  return run(() => makePrimaryContact(leadId, contactId));
}

export async function removeContactAction(leadId: string, contactId: string, newPrimaryId?: string | null): Promise<ActionResult<ContactResult>> {
  return run(() => removeLeadContact(leadId, contactId, newPrimaryId ?? null));
}

/**
 * The lead's contacts for the outcome buttons on screens that don't carry them (unit 3.10: "Who decides?",
 * "Who asked?"). Reads only, so the page isn't re-rendered.
 */
export async function leadContactsAction(leadId: string): Promise<ActionResult<ContactView[]>> {
  try {
    return { ok: true, data: await listLeadContacts(leadId) };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Reading a lead's contacts failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The lead's contacts couldn't be read. You can still skip, or type someone new." };
  }
}
