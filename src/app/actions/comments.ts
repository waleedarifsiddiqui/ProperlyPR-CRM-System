"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { CommentView } from "@/lib/comments";
import type { ActionResult } from "@/lib/lead-types";
import { addComment, deleteComment, editComment } from "@/server/comments";
import { isExpectedError } from "@/server/errors";

/**
 * Server Actions for comments on a lead (unit 3.5; done rules
 * `docs/done/comments.md`). Thin wrappers like src/app/actions/tasks.ts: the
 * server functions in src/server/comments.ts run `requireUser()` and every
 * check (who may see the lead, author or admin, the body, the mentions)
 * themselves. Expected refusals come back as `{ ok: false, error }`;
 * `refresh()` re-renders the current page (the organization record) in the
 * same response. The slide-over re-reads the lead itself.
 */

async function run<T>(work: () => Promise<T>, failed: string): Promise<ActionResult<T>> {
  try {
    const data = await work();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Comment action failed", error);
    return { ok: false, error: failed };
  }
}

export async function addCommentAction(leadId: string, body: string): Promise<ActionResult<CommentView>> {
  return run(() => addComment(leadId, body), "The comment wasn't saved. Check your connection and try again.");
}

export async function editCommentAction(commentId: string, body: string): Promise<ActionResult<CommentView>> {
  return run(() => editComment(commentId, body), "The change wasn't saved. Check your connection and try again.");
}

export async function deleteCommentAction(commentId: string): Promise<ActionResult<{ id: string; leadId: string }>> {
  return run(() => deleteComment(commentId), "The comment wasn't removed. Check your connection and try again.");
}
