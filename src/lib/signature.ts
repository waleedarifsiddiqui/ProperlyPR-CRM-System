import { formatPhone } from "./phone";
import { SHARED_SENDER_NAME } from "./shared-sender";

/**
 * Hunza Khan's signature on every email the CRM sends (unit 3.23; done rules
 * `docs/done/sender-identity.md` 1 and 2: "have every email that is sent out
 * with hunza khan and signed with his name"). Pure and safe in the browser:
 * Settings' editor and the compose panel use these, and the server
 * (src/server/company-settings.ts, src/server/email.ts) uses them again.
 *
 * - The text lives in `company_settings.signature` (migration 0040), edited
 *   by an admin on Settings → "Email signature". Null (never saved) means
 *   `DEFAULT_SIGNATURE`: what the CRM knows (his name, the company, the
 *   company phone); his title and the website are for the admin to add.
 * - `{company_phone}` is the only placeholder: the number set on Settings →
 *   "Company phone", so it is kept in one place. With no company phone, a
 *   line that is only the placeholder is left out.
 * - The server appends the filled signature to every email it sends through
 *   the shared mailbox (`appendSignature`), whoever writes it and from
 *   whichever panel; the compose panel shows it read-only under the message.
 * - Templates and AI drafts end with a closing ("Best,") and nothing after
 *   it, so there is no second signature; `withoutSignOff` takes a sign-off
 *   off the end of a template or draft (the ProperlyPR sign-off of unit 5.2,
 *   or a copy of the signature) before the compose panel shows it. Never the
 *   rep's name or phone (follow-up.md 9b's point that still stands).
 */

/** The longest signature, in characters, and in lines. */
export const SIGNATURE_MAX = 500;
export const SIGNATURE_MAX_LINES = 8;

/** The one placeholder a signature may hold. */
export const SIGNATURE_PHONE_TOKEN = "{company_phone}";

/** The company, as the signature names it. */
export const COMPANY_NAME = "ProperlyPR";

/** The signature until an admin saves one: what the CRM knows. The title and the website are for the admin to add. */
export const DEFAULT_SIGNATURE = [SHARED_SENDER_NAME, COMPANY_NAME, SIGNATURE_PHONE_TOKEN].join("\n");

const PLACEHOLDER = /\{([a-z_]+)\}/g;
const PHONE_LINE = /^[ \t]*\{company_phone\}[ \t]*$/;

export type SignatureInputResult = { ok: true; signature: string } | { ok: false; error: string };

/**
 * Reads a signature from Settings: line breaks kept (any line endings),
 * spaces at the ends of lines and blank lines at the start and end dropped,
 * other control characters refused. 1 to `SIGNATURE_MAX` characters and at
 * most `SIGNATURE_MAX_LINES` lines; `{company_phone}` is the only
 * placeholder. Empty is refused: every email ends with the signature.
 */
export function parseSignatureInput(input: unknown): SignatureInputResult {
  if (typeof input !== "string") return { ok: false, error: "Write the signature." };
  const text = input
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
  if (!text.trim()) return { ok: false, error: "The signature can't be empty: every email from the CRM ends with it." };
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) return { ok: false, error: "The signature can only hold plain text." };
  if (text.length > SIGNATURE_MAX) return { ok: false, error: `The signature can be up to ${SIGNATURE_MAX} characters.` };
  if (text.split("\n").length > SIGNATURE_MAX_LINES) return { ok: false, error: `The signature can be up to ${SIGNATURE_MAX_LINES} lines.` };
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match[0] !== SIGNATURE_PHONE_TOKEN) {
      return { ok: false, error: `${match[0]} can't go in the signature. The only placeholder it takes is ${SIGNATURE_PHONE_TOKEN}, the company phone.` };
    }
  }
  return { ok: true, signature: text };
}

/**
 * The signature as it goes out: `{company_phone}` replaced with the company
 * phone (10 digits, shown "(609) 555-0142"); with none set, a line that is
 * only the placeholder is left out and the placeholder is removed elsewhere.
 * `text` null: the default.
 */
export function fillSignature(text: string | null, companyPhone: string | null): string {
  const source = text ?? DEFAULT_SIGNATURE;
  const phone = companyPhone ? formatPhone(companyPhone) : "";
  const lines = phone ? source.split("\n") : source.split("\n").filter((line) => !PHONE_LINE.test(line));
  return lines
    .map((line) => line.split(SIGNATURE_PHONE_TOKEN).join(phone).replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/**
 * The body as it is sent: the message, then the signature. Directly under a
 * short closing line that ends in a comma ("Best,"); after a blank line
 * otherwise.
 */
export function appendSignature(body: string, signature: string): string {
  const text = body.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  const sig = signature.trim();
  if (!sig) return text;
  if (!text) return sig;
  const last = text.slice(text.lastIndexOf("\n") + 1).trim();
  const joiner = last.endsWith(",") && last.length <= 40 ? "\n" : "\n\n";
  return `${text}${joiner}${sig}`;
}

/** Lines that only sign off: the company, the sender, or a line of the signature itself. */
function signOffLines(signature: string): Set<string> {
  const names = new Set([COMPANY_NAME, `The ${COMPANY_NAME} team`, SHARED_SENDER_NAME, SHARED_SENDER_NAME.split(" ")[0], SIGNATURE_PHONE_TOKEN]);
  for (const line of signature.split("\n")) if (line.trim()) names.add(line.trim());
  return new Set([...names].map((name) => name.toLowerCase()));
}

/** A line that is only a phone number. */
function isPhoneLine(line: string): boolean {
  return /^[+\d\s().-]+$/.test(line) && line.replace(/\D/g, "").length >= 10;
}

/**
 * A template's or AI draft's text without a sign-off at its end, so the
 * signature appended on sending isn't a second one: trailing lines that are
 * only "ProperlyPR", the sender's name, a phone number, or a line of the
 * signature are dropped (with the blank lines among them), up to the closing.
 * A body that would be left empty is returned as it was.
 */
export function withoutSignOff(body: string, signature: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const names = signOffLines(signature);
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (line === "" || names.has(line.toLowerCase()) || isPhoneLine(line)) end--;
    else break;
  }
  const kept = lines.slice(0, end).join("\n");
  return kept.trim() ? kept : body;
}
