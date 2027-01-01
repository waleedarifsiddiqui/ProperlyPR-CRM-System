/**
 * Files and attachments on a lead (unit 3.6; done rules `docs/done/files.md`;
 * docs/architecture.md "Files and attachments (unit 3.6)"): what the browser
 * and the server share. No Node.js APIs here, so the client component
 * (src/components/leads/lead-files.tsx) can import it.
 */

/** Rule 2: 25 MB per file. The server stops reading a body at this size. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Rule 2: the one sentence every refusal starts with. */
export const FILE_RULE = "Only PDF, Office documents, images, text and CSV files, up to 25 MB";

/** Rule 3: how long a download link works once made. */
export const FILE_LINK_TTL_MS = 10 * 60_000;

/** Rule 4: how long a removed file's object is kept before the purge job deletes it. */
export const FILE_PURGE_AFTER_DAYS = 30;

/** The file picker's hint (the server checks the content; this only narrows the picker). */
export const FILE_PICKER_ACCEPT = [
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".txt",
  ".csv",
].join(",");

/** The types the CRM accepts, as sniffed from the bytes (src/server/file-sniff.ts), with their MIME type. */
export const FILE_KINDS = {
  pdf: { mime: "application/pdf", extensions: ["pdf"], label: "PDF" },
  doc: { mime: "application/msword", extensions: ["doc"], label: "Word" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extensions: ["docx"], label: "Word" },
  xls: { mime: "application/vnd.ms-excel", extensions: ["xls"], label: "Excel" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extensions: ["xlsx"], label: "Excel" },
  ppt: { mime: "application/vnd.ms-powerpoint", extensions: ["ppt"], label: "PowerPoint" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extensions: ["pptx"], label: "PowerPoint" },
  png: { mime: "image/png", extensions: ["png"], label: "Image" },
  jpeg: { mime: "image/jpeg", extensions: ["jpg", "jpeg"], label: "Image" },
  gif: { mime: "image/gif", extensions: ["gif"], label: "Image" },
  webp: { mime: "image/webp", extensions: ["webp"], label: "Image" },
  heic: { mime: "image/heic", extensions: ["heic", "heif"], label: "Image" },
  txt: { mime: "text/plain; charset=utf-8", extensions: ["txt"], label: "Text" },
  csv: { mime: "text/csv; charset=utf-8", extensions: ["csv"], label: "CSV" },
} as const;

export type FileKind = keyof typeof FILE_KINDS;

/**
 * The MIME types that may be shown inline as a preview (rule 3: images only).
 * Not HEIC: most browsers other than Safari can't show it, so it is a download.
 */
const INLINE_TYPES: ReadonlySet<string> = new Set([
  FILE_KINDS.png.mime,
  FILE_KINDS.jpeg.mime,
  FILE_KINDS.gif.mime,
  FILE_KINDS.webp.mime,
]);

export function isPreviewableType(contentType: string): boolean {
  return INLINE_TYPES.has(contentType);
}

/** The lowercase extension of a file name, without the dot ("" when there is none). */
export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : "";
}

/** The longest display name kept (the stored original can be longer). */
const DISPLAY_NAME_MAX = 180;

/**
 * Rule 6: the name as shown, in the list, the timeline and the download's
 * file name. Control characters, bidirectional overrides and zero-width
 * characters (which can disguise "exe.pdf" as "fdp.exe") and path separators
 * are removed, spaces are collapsed, and a long name is shortened in the
 * middle so its extension stays visible. The original is stored as given.
 */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .normalize("NFC")
    // C0/C1 controls, bidi embeddings/overrides/isolates, zero-width characters, BOM.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\\/]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const safe = cleaned || "file";
  if (safe.length <= DISPLAY_NAME_MAX) return safe;
  const ext = extensionOf(safe);
  const tail = ext && ext.length < 12 ? `.${ext}` : "";
  return `${safe.slice(0, DISPLAY_NAME_MAX - tail.length - 1).trimEnd()}…${tail}`;
}

/** "2.4 MB", "830 KB", "512 bytes". */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** One file in the Files section (rule 3: name, size, who, when). */
export interface LeadFileView {
  id: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  /** "PDF", "Word", "Image", ... */
  typeLabel: string;
  uploadedByName: string | null;
  uploadedAt: string;
  /** Rule 4: the uploader and admins. */
  canRemove: boolean;
  /** Rule 3: images may be previewed inline. */
  canPreview: boolean;
}

/** GET /api/leads/:id/files. */
export interface LeadFilesData {
  leadId: string;
  files: LeadFileView[];
  /** Rule 2: anyone who can edit the lead. */
  canUpload: boolean;
}

/** What an upload answers: the file, or why it was refused. */
export type UploadAnswer = { ok: true; file: LeadFileView } | { ok: false; error: string };
