/**
 * Normalises a US phone number to its 10 digits, e.g. "(555) 123-4567",
 * "+1 555.123.4567" and "15551234567" all become "5551234567".
 *
 * Rules: strip everything that is not a digit; if that leaves 11 digits
 * starting with 1 (the US country code), drop the 1; return the result only
 * if exactly 10 digits remain, otherwise null (blank, too short, too long,
 * extensions, non-US numbers).
 */
export function normalizePhone(input: string | null | undefined): string | null {
  if (input == null) return null;
  let digits = input.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    digits = digits.slice(1);
  }
  return digits.length === 10 ? digits : null;
}

/** "6095200900" → "(609) 520-0900". Anything that isn't 10 digits is returned as is. */
export function formatPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  return /^\d{10}$/.test(phone) ? `(${phone.slice(0, 3)}) ${phone.slice(3, 6)}-${phone.slice(6)}` : phone;
}
