# Done rules: files and attachments on a record (unit 3.6)

Drafted by the orchestrator on 2026-12-31 from the user's 2026-12-19 delegation ("determine and implement a secure, reliable and cost-effective file storage solution") and the answers in chat. The user's words are the quoted option labels: storage "Cloudflare R2, 25 MB/file, docs+images"; deletion "The uploader and admins". The rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **Storage.** Files live in a private Cloudflare R2 bucket the user creates; the CRM gets the bucket name, account id and an access key as Railway variables (`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`). The bucket is never public; nothing in it is reachable without the CRM. Metadata (name, size, type, who uploaded, when, which lead) is in Postgres.
2. **Uploading.** Anyone who can edit a lead can add files to it from the record and the slide-over (pick or drag). Limits: 25 MB per file; allowed types PDF, Word, Excel, PowerPoint, images (PNG, JPEG, GIF, WebP, HEIC), plain text and CSV, checked by content, not only by name. Anything else is refused with the reason. Uploads go through the CRM's server, never straight from the browser to R2.
3. **Downloading.** Anyone who can see the lead sees its files (name, size, who, when) and can download each through a short-lived link (minutes) made on request; links are never stored or shown as permanent URLs. Files are served as downloads, never rendered inline, except images which may be previewed.
4. **Deleting.** The uploader and admins can remove a file. Removal is soft: the file leaves the record at once with a timeline row naming who removed it, and the object is purged from R2 after 30 days by the scheduled-jobs timer (5.4). Trashing a lead hides its files; restoring brings them back; a lead purged from Trash purges its files.
5. **Timeline.** Each upload and removal is a timeline row ("<name> added proposal.pdf").
6. **Privacy and safety.** File names are stored as given but sanitised for display; nothing in the file is read by the CRM beyond the type check; files leave the CRM only through the download link to the signed-in person.
7. **Local and tests.** Without the R2 variables, the CRM stores files on local disk under `.data/files/` (dev and tests only) and says so on Settings; tests never touch R2.
8. `all-features.md` rules apply as always.
