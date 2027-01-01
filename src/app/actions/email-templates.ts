"use server";

import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { TemplateView } from "@/lib/email-templates";
import type { ActionResult } from "@/lib/lead-types";
import {
  resetEmailSignature,
  saveCompanyPhone,
  saveEmailSignature,
  type CompanyPhoneView,
  type EmailSignatureView,
} from "@/server/company-settings";
import { resetFollowUpTemplate, saveFollowUpTemplate, saveMyPhone, type MyDetails } from "@/server/email-templates";
import { isExpectedError } from "@/server/errors";

/**
 * Settings → "Follow-up email templates" (admins) and "Your details" (every
 * signed-in person), unit 3.7a-2 (done rule follow-up.md 7). Thin wrappers:
 * the server functions run `requireAdmin()` / `requireUser()` themselves, so
 * a rep calling the template actions directly is refused, and "Your details"
 * only ever changes the caller's own row.
 */

export async function saveFollowUpTemplateAction(key: string, input: { subject: string; body: string }): Promise<ActionResult<TemplateView>> {
  try {
    const data = await saveFollowUpTemplate(key, input);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving an email template failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The template wasn't saved. Check your connection and try again." };
  }
}

export async function resetFollowUpTemplateAction(key: string): Promise<ActionResult<TemplateView>> {
  try {
    const data = await resetFollowUpTemplate(key);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resetting an email template failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The template wasn't put back. Check your connection and try again." };
  }
}

/**
 * Unit 5.2 (done rule follow-up.md 9b): Settings → "Company phone", the one
 * shared number every email is signed with. `saveCompanyPhone` runs
 * `requireAdmin()` itself, so a rep calling this is refused.
 */
export async function saveCompanyPhoneAction(phone: string): Promise<ActionResult<CompanyPhoneView>> {
  try {
    const data = await saveCompanyPhone(phone);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the company phone failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The company phone wasn't saved. Check your connection and try again." };
  }
}

/**
 * Unit 3.23 (done rule sender-identity.md 2): Settings → "Email signature",
 * Hunza Khan's signature under every email. `saveEmailSignature` and
 * `resetEmailSignature` run `requireAdmin()` themselves, so a rep calling
 * these is refused.
 */
export async function saveEmailSignatureAction(signature: string): Promise<ActionResult<EmailSignatureView>> {
  try {
    const data = await saveEmailSignature(signature);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving the email signature failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The signature wasn't saved. Check your connection and try again." };
  }
}

export async function resetEmailSignatureAction(): Promise<ActionResult<EmailSignatureView>> {
  try {
    const data = await resetEmailSignature();
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Resetting the email signature failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "The default signature wasn't put back. Check your connection and try again." };
  }
}

export async function saveMyPhoneAction(phone: string): Promise<ActionResult<MyDetails>> {
  try {
    const data = await saveMyPhone(phone);
    refresh();
    return { ok: true, data };
  } catch (error) {
    unstable_rethrow(error);
    if (isExpectedError(error)) return { ok: false, error: error.message };
    console.error("Saving a phone number failed", error instanceof Error ? error.name : "error");
    return { ok: false, error: "Your phone wasn't saved. Check your connection and try again." };
  }
}
