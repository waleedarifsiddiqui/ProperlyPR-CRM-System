import { extensionOf, FILE_KINDS, FILE_RULE, type FileKind } from "@/lib/files";

/**
 * The type check of an upload (unit 3.6; done rules files.md 2 and 6): by
 * the bytes, not the name. Nothing else in the file is read.
 *
 * Two steps, so a file can be streamed to storage as it arrives:
 *
 * 1. `sniffHead(head, name)` looks at the first bytes (at least
 *    `HEAD_BYTES`, or the whole file if smaller) before anything is stored:
 *    PDF (`%PDF-`), PNG, JPEG, GIF, WebP (`RIFF….WEBP`), HEIC (an ISO
 *    `ftyp` box naming a HEIF/HEVC brand), the OLE compound file of the old
 *    `.doc/.xls/.ppt`, the zip of `.docx/.xlsx/.pptx`, and, only when the
 *    name ends in `.txt` or `.csv`, text. The name's extension must belong
 *    to the type found ("report.pdf" that is really a program is refused
 *    here, as is a PDF named "invoice.exe"); for images, any image
 *    extension will do, and the stored type is always the content's.
 * 2. For the types whose proof is further in, a `FileSniffer` watches every
 *    chunk as it streams past and `finish()` gives the verdict:
 *    - zip Office files: the central directory (kept from the last 1 MB of
 *      the file) must name `[Content_Types].xml` and the Office part
 *      (`word/`, `xl/` or `ppt/`);
 *    - OLE Office files: the compound file's directory must name the
 *      document's stream (`WordDocument`, `Workbook`/`Book`,
 *      `PowerPoint Document`, stored as UTF-16);
 *    - text and CSV: the bytes must decode as UTF-8 and hold no NUL byte.
 */

/** How many leading bytes step 1 wants (HEIC's `ftyp` box can list many brands). */
export const HEAD_BYTES = 4096;

/** The zip's central directory must sit in this many bytes at the end of the file. */
const ZIP_TAIL_BYTES = 1024 * 1024;

type Refusal = { ok: false; reason: string };
export type SniffResult = { ok: true; kind: FileKind; needsFullCheck: boolean } | Refusal;
export type Verdict = { ok: true; kind: FileKind } | Refusal;

function refuse(detail: string): Refusal {
  return { ok: false, reason: `${FILE_RULE}. ${detail}` };
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);

function isHeic(bytes: Uint8Array): boolean {
  if (ascii(bytes, 4, 4) !== "ftyp") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxSize = view.getUint32(0);
  if (boxSize < 16 || boxSize > bytes.length) return false;
  const brands = [ascii(bytes, 8, 4)];
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) brands.push(ascii(bytes, offset, 4));
  return brands.some((brand) => HEIF_BRANDS.has(brand));
}

type Family = "pdf" | "png" | "jpeg" | "gif" | "webp" | "heic" | "ole" | "zip" | "text";

function familyOf(head: Uint8Array): Family | null {
  if (ascii(head, 0, 5) === "%PDF-") return "pdf";
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "jpeg";
  const gif = ascii(head, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return "webp";
  if (isHeic(head)) return "heic";
  if (startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  return null;
}

const FAMILY_WORDS: Record<Family, string> = {
  pdf: "a PDF",
  png: "a PNG image",
  jpeg: "a JPEG image",
  gif: "a GIF image",
  webp: "a WebP image",
  heic: "a HEIC image",
  ole: "an older Office document (.doc, .xls or .ppt)",
  zip: "a zip archive",
  text: "text",
};

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(
  (["png", "jpeg", "gif", "webp", "heic"] as const).flatMap((kind) => [...FILE_KINDS[kind].extensions]),
);

const OFFICE_BY_EXTENSION: Record<string, { ole?: FileKind; zip?: FileKind }> = {
  doc: { ole: "doc" },
  xls: { ole: "xls" },
  ppt: { ole: "ppt" },
  docx: { zip: "docx" },
  xlsx: { zip: "xlsx" },
  pptx: { zip: "pptx" },
};

function kindFor(family: Family, extension: string): FileKind | null {
  switch (family) {
    case "ole":
      return OFFICE_BY_EXTENSION[extension]?.ole ?? null;
    case "zip":
      return OFFICE_BY_EXTENSION[extension]?.zip ?? null;
    case "text":
      return extension === "csv" ? "csv" : extension === "txt" ? "txt" : null;
    default:
      // A misnamed image (a WebP saved as .jpg, a screenshot named .png that is a JPEG) is still an image:
      // any image extension will do for any image content, and the stored type is the content's.
      if ((FILE_KINDS[family].extensions as readonly string[]).includes(extension)) return family;
      return family !== "pdf" && IMAGE_EXTENSIONS.has(extension) ? family : null;
  }
}

/** Step 1 (see the module comment). `head` is the first `HEAD_BYTES` bytes, or all of a smaller file. */
export function sniffHead(head: Uint8Array, name: string): SniffResult {
  const extension = extensionOf(name);
  const found = familyOf(head);
  if (!found) {
    if (extension === "txt" || extension === "csv") return { ok: true, kind: extension, needsFullCheck: true };
    return refuse("This file's content isn't one of those types.");
  }
  const kind = kindFor(found, extension);
  if (!kind) {
    if (found === "zip") return refuse("This file is a zip archive, not an Office document named .docx, .xlsx or .pptx.");
    const name = extension ? `ends in .${extension}` : "has no extension";
    return refuse(`This file's content is ${FAMILY_WORDS[found]}, but its name ${name}.`);
  }
  return { ok: true, kind, needsFullCheck: found === "ole" || found === "zip" };
}

function article(word: string): string {
  return `${/^[AEIOU]/.test(word) ? "an" : "a"} ${word}`;
}

function utf16(name: string): Uint8Array {
  const out = new Uint8Array((name.length + 1) * 2);
  for (let i = 0; i < name.length; i++) out[i * 2] = name.charCodeAt(i);
  return out;
}

const OLE_STREAMS: Partial<Record<FileKind, Uint8Array[]>> = {
  doc: [utf16("WordDocument")],
  xls: [utf16("Workbook"), utf16("Book")],
  ppt: [utf16("PowerPoint Document")],
};

const ZIP_PREFIX: Partial<Record<FileKind, string>> = { docx: "word/", xlsx: "xl/", pptx: "ppt/" };

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Step 2 (see the module comment): fed every chunk of the file in order, then asked for the verdict. */
export class FileSniffer {
  private total = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private textOk = true;
  private readonly patterns: Uint8Array[];
  private readonly overlap: number;
  private carry = new Uint8Array(0);
  private found = false;
  private tail: Uint8Array[] = [];
  private tailLength = 0;

  constructor(private readonly kind: FileKind) {
    this.patterns = OLE_STREAMS[kind] ?? [];
    this.overlap = Math.max(0, ...this.patterns.map((p) => p.length)) - 1;
  }

  push(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    if (this.kind === "txt" || this.kind === "csv") {
      if (!this.textOk) return;
      if (chunk.includes(0)) {
        this.textOk = false;
        return;
      }
      try {
        this.decoder.decode(chunk, { stream: true });
      } catch {
        this.textOk = false;
      }
    } else if (this.patterns.length) {
      if (this.found) return;
      const window = new Uint8Array(this.carry.length + chunk.length);
      window.set(this.carry);
      window.set(chunk, this.carry.length);
      if (this.patterns.some((p) => indexOf(window, p) >= 0)) this.found = true;
      this.carry = window.slice(Math.max(0, window.length - this.overlap));
    } else if (ZIP_PREFIX[this.kind]) {
      this.tail.push(chunk);
      this.tailLength += chunk.byteLength;
      while (this.tail.length > 1 && this.tailLength - this.tail[0].byteLength >= ZIP_TAIL_BYTES) {
        this.tailLength -= this.tail[0].byteLength;
        this.tail.shift();
      }
    }
  }

  finish(): Verdict {
    const kind = this.kind;
    if (kind === "txt" || kind === "csv") {
      if (this.textOk) {
        try {
          this.decoder.decode();
        } catch {
          this.textOk = false;
        }
      }
      return this.textOk ? { ok: true, kind } : refuse(`This ${kind === "csv" ? "CSV" : "text"} file isn't plain UTF-8 text.`);
    }
    if (this.patterns.length) {
      return this.found ? { ok: true, kind } : refuse(`This file isn't ${article(FILE_KINDS[kind].label)} document.`);
    }
    const prefix = ZIP_PREFIX[kind];
    if (prefix) {
      const names = zipNames(this.tailBytes(), this.total);
      if (!names) return refuse("This file's zip structure couldn't be read.");
      const office = names.includes("[Content_Types].xml") && names.some((n) => n.startsWith(prefix));
      return office ? { ok: true, kind } : refuse(`This file is a zip archive, not ${article(FILE_KINDS[kind].label)} document.`);
    }
    return { ok: true, kind };
  }

  private tailBytes(): Uint8Array {
    const out = new Uint8Array(this.tailLength);
    let offset = 0;
    for (const part of this.tail) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }
}

/**
 * The entry names in a zip's central directory, from the file's last bytes
 * (`tail`; `total` is the file's length). Null when the directory can't be
 * found in them, or is zip64 (no Office file under 25 MB needs it).
 */
export function zipNames(tail: Uint8Array, total: number): string[] | null {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const tailStart = total - tail.length;
  // The end-of-central-directory record: 22 bytes plus a comment of up to 65,535.
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0 && i >= tail.length - 22 - 0xffff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = view.getUint16(eocd + 10, true);
  const size = view.getUint32(eocd + 12, true);
  const offset = view.getUint32(eocd + 16, true);
  if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) return null;
  let at = offset - tailStart;
  if (at < 0 || at + size > eocd) return null;
  const names: string[] = [];
  const decoder = new TextDecoder("utf-8");
  for (let n = 0; n < entries && n < 20_000; n++) {
    if (at + 46 > eocd || view.getUint32(at, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    if (at + 46 + nameLength > eocd) return null;
    names.push(decoder.decode(tail.subarray(at + 46, at + 46 + nameLength)));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}
