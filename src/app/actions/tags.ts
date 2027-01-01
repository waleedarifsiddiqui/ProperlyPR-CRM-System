"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { ActionResult, LeadSummary } from "@/lib/lead-types";
import type { TagAdminView, TagChip } from "@/lib/tags";
import { isExpectedError } from "@/server/errors";
import { createTag, deleteTag, listTags, listTagsForAdmin, setLeadTag, updateTag } from "@/server/tags";

/**
 * Tags (unit 3.4b). Thin wrappers: src/server/tags.ts checks the person
 * (admins for the tags themselves, `canEditLead` for a lead's tags).
 */

async function run<T>(what: string, work: () => Promise<T>, { refreshPage = true } = {}): Promise<ActionResult<T>> {
  try {
    const data = await work();
    if (refreshPage) refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error(`${what} failed`, error);
    return { ok: false, error: "That wasn't saved. Check your connection and try again." };
  }
}

/** Every tag, for the picker (any approved user). */
export async function listTagsAction(): Promise<ActionResult<TagChip[]>> {
  return run("Listing tags", () => listTags(), { refreshPage: false });
}

/** Every tag with its number of leads, for Settings (admins). */
export async function listTagsForAdminAction(): Promise<ActionResult<TagAdminView[]>> {
  return run("Listing tags", () => listTagsForAdmin(), { refreshPage: false });
}

export async function createTagAction(name: string, color: string): Promise<ActionResult<TagAdminView>> {
  return run("Creating a tag", () => createTag({ name, color }));
}

export async function updateTagAction(tagId: string, changes: { name?: string; color?: string }): Promise<ActionResult<TagAdminView>> {
  return run("Changing a tag", () => updateTag(tagId, changes ?? {}));
}

export async function deleteTagAction(tagId: string, expectedCount: number): Promise<ActionResult<{ id: string; removedFrom: number }>> {
  return run("Deleting a tag", () => deleteTag(tagId, expectedCount));
}

/** Adds (`on`) or removes a tag on a lead (anyone who may edit the lead). */
export async function setLeadTagAction(leadId: string, tagId: string, on: boolean): Promise<ActionResult<LeadSummary>> {
  return run("Changing a lead's tags", () => setLeadTag(leadId, tagId, on));
}
