# Known limits and deferred fixes

One list of everything that was deliberately left as it is: fixes deferred to a later unit, limits accepted by the user, edge cases documented instead of built, and behaviour that could not be verified without a real service. Started 2026-12-20 at the user's request ("make a note of it and everything else like this across the app"). Each line says which unit it comes from. When a later unit fixes an item, move it to the "Fixed since" list at the end rather than deleting it.

Unit notes in `docs/roadmap.md` stay the detailed record; this file is the index.

## Deferred: to be built later

| Item | From | Where it goes |
| --- | --- | --- |
| Address-level email suppression: an address that unsubscribed on one lead does not mark a lead added later with the same address. 2.8 refuses adding such an address to a campaign; the lead itself is not marked. Every email channel (2.9 replies, 2.10 Gmail) must run the address check. | 2.7 | later unit (user: "fo the full addressl level suppression late") |
| Removing a lead from an Instantly campaign from the CRM. | 2.8 | later |
| A limit on how often "Check Instantly" can be pressed (Instantly allows 20 `GET /emails` a minute; today 1–2 requests per press, a 429 is waited out). User 2026-12-21: "add cooldown for sure". Built in 2.13: per person (30 s per lead, 10 a minute), in memory per instance; Instantly's 20-a-minute limit is per workspace, so several people together can still reach it (then the client waits out the 429). | 2.9, 2.13 | done; a shared counter only if it ever bites |
| Matching a delivered reply to Instantly's listed copy more robustly (on `timestamp_created` or the reply's own id, and checking that the delivery's `email_id` isn't the campaign email's), showing why Reply is hidden for an address mismatch, paging long conversations (over 200 emails) from the newest. Staging step 3 of "Replies from Instantly" settles what `email_id` is. | 2.9 | after the staging check |
| Editing an organization can create a duplicate name or EIN with no Review item (phone-vs-DNC is covered since 2.3c). | 1.5 | 3.4 duplicates |
| Edit details accepts a working email that has unsubscribed (sending to it is still refused; "Use as working email" refuses it up front). | 2.13 | with the suppression unit |
| "Add a note" after drag-and-drop on the board. | 1.6, 1.8 | 3.x |
| Polling fallback for Instantly events if webhooks ever stop (the account is on Hyper Growth, so webhooks are used). | 2.7 | only if needed |
| Not built on purpose: syncing changes back from JustCall. Removing the JustCall contact when a lead is trashed or marked do-not-call: user 2026-12-21 "yes". Sales Dialer campaigns: done in 2.16. | 2.4 | contact removal done in 2.12, campaigns in 2.16; the rest later |
| Replies into the CRM (5.4): attachments are listed by name only (open them in Gmail); emails hunza.k sends from Gmail itself, Instantly mail and Gmail push are out of scope; `received_emails` keeps a dismissed email's headers (no text) for good, and nothing else cleans the table up. | 5.4 | if asked |
| Replies into the CRM (5.4): the inbox is read reliably only by the timer inside a long-running app (Railway `crm-app`); on the Vercel test site the timer runs only while a function instance is warm, so it may poll now and then (set `DISABLE_SCHEDULED_JOBS=1` there to stop it; not checked on Vercel). After more than about a week offline only the last two days (at most 200 messages) are read; "more than 200" is said only in that run's summary on the Scheduled jobs card, which the next run replaces. A Reply whose subject the rep edits may start a new conversation in Gmail (Gmail's threading also wants the subject to match), and a reply to an email that had no Message-ID carries no `In-Reply-To`/`References`. | 5.4 | if it ever matters |
| Sales Dialer (2.16): no "remove from campaign" button in the CRM (only the automatic removal on do not call, paused or Trash); campaigns are created and assigned in JustCall only; Sales Dialer's own DNC list isn't used. | 2.16 | if asked |
| Storing the dialer's `call_sid` on the timeline row (needs a migration) so a webhook can be tied to the exact click. | 2.6b | with a later JustCall unit |
| Unsubscribe removes leads from campaigns by deleting the Instantly lead, not through Instantly's block list (the key has no block-list scope); may lose the Unibox thread. | 2.7 | revisit in 2.9 |
| Instantly campaigns are read live, never cached, capped at 1,000. | 2.8 | if the list grows |
| Single emails from the CRM (2.10) refuse an address that is do-not-email on another lead or unsubscribed through Instantly, the same way 2.8 does, until address-level suppression is decided. | 2.10 | with the suppression unit |
| Lifting an address-level unsubscribe: an address Instantly reported unsubscribing before any lead had it stays refused for good, and clearing do not email on one lead doesn't lift it while another lead with the address is still marked; needs a new admin action. | 2.8 | with the suppression unit |
| Taking a lead out of an Instantly campaign automatically when it is marked do not call, paused, do not email, set to Email allowed No, given another working email or trashed (today: a red warning on the record; remove it in Instantly by hand). User 2026-12-21: "yes". | 2.8 | done in 2.12 |
| Closing a campaign row on unsubscribe publishes no live event; an open record keeps the campaign line until its next refresh. | 2.8 | with a removal timeline row |
| `justcall_webhook_events`, `n8n_push_log` and `instantly_webhook_events` are never cleaned up. | 2.1, 2.5, 2.7 | housekeeping unit |
| Full address-level matching of Instantly events uses `btrim` (spaces only), not all whitespace. | 2.7 | trivial, with the suppression unit |
| A stored time zone per user (today the browser's zone) or per organization (today worked out from the address state, then the area code). | 3.0 | if reps travel or the derived zone is wrong too often |
| Split states (TX, FL, IN, KY, MI, TN, KS, NE, ND, SD, ID, OR, NV, AK) use their main zone even when the area code or city says otherwise, since the rule puts the address state first; refining by city or area code. | 3.0 | if El Paso-style leads matter |
| The inline agreed-time views (board cards, Today rail, Next up) show no date when the lead's calendar day differs from Eastern's (Hawaii, early-morning ET). | 3.0 | later |
| ZIP-prefix exceptions (El Paso 885xx fails the ZIP-fits-state check and falls back to the area code, which happens to give the right MT). | 3.0 | later |
| Tasks stay with their owner when the lead is reassigned; the old owner can still act on them. | 3.1a | if it confuses reps |
| Tasks on a lead in Trash are not shown anywhere (no record or slide-over there) until 3.1b's Today list. | 3.1a | 3.1b |
| Every `task.changed` refreshes the page (debounced) for everyone who can see the lead; for admins that is every task change. | 3.1a | if it gets slow |
| "Change status with a note" set to Do not call with the default Call back task still in the form is refused with the do-not-call task message and nothing saved. | 3.1a | later |
| Past due times are accepted. | 3.1a | later |
| The "Do not call: no call or email from this task." line shows only to people who can manage the task; others have no actions there and see the lead's do-not-call banner. | 3.1a | later |
| Every import recounts every connected bell; the first bell count is taken just before the stream subscribes (a change in that gap waits for the next event, the same pattern as the admins' pending count); "newest summary wins" compares server clocks across instances. | 3.1b | if it gets slow or wrong |
| The bell panel carries at most 100 rows (counts stay exact; with more than 100 new tasks the seen mark can cover some not shown); Today loads at most 300 open tasks; rows held under "Assigned to you" stay until the panel closes even if completed elsewhere meanwhile. | 3.1b | later |
| Admins have no team-wide bell (everyone's tasks are on Today instead); tasks the old release writes during a deploy overlap aren't marked as re-assigned; open tasks assigned by someone else before 3.1b show as new until the person first opens the bell. | 3.1b | later |
| Follow-up emails (3.7a-2): a template's `{rep_phone}` is empty until each rep saves their phone under Settings → Your details; until then it stays in the text and Send is refused until the rep types it. `{agreed_time}` is empty on a lead with no agreed time saved. Templates are plain text (no formatting, no attachments), one per step key, shared by everyone; personal snippets and more templates are unit 5.2. | 3.7a-2 | 5.2 |
| Follow-up emails (3.7a-2): an email sent from the CRM without opening it from the step (a plain Email, the dock, a reply) doesn't complete the step on its own; the panel offers "Use its template" while nothing is typed, otherwise the rep completes the step under Tasks. An email sent outside the CRM isn't seen at all. | 3.7a-2 | later, if reps need it |
| Follow-up emails (3.7a-2): when the step was completed, deleted or given to someone else while the email was being written, the email still goes and the toast says the step wasn't marked done; the rep checks the step under Tasks. A nurture call-and-email step is completed by its email by default (untick "Mark this step done" to call as well first). | 3.7a-2 | later |
| Follow-up panel (3.7a-2): a stopped or replaced track's steps aren't listed once it ends (only how it ended, from `lead_tracks`); the cancelled step stays in Tasks and the timeline. Nurture lists its open check-in and the next one, not all past check-ins. | 3.7a-2 | later |
| Follow-up tracks: a status change that started, moved, replaced or stopped the follow-up has no Undo on its toast (a plain change back couldn't put the follow-up back); the rep logs the right outcome instead. | 3.7a-1 | a real Undo of the follow-up, if reps need it |
| Follow-up tracks: only a status change with a note or a JustCall disposition logs an outcome; a plain status select, a board drag or a bulk change doesn't start or move a track (they still stop one when they set a stopping status). | 3.7a-1 | if reps expect otherwise |
| Follow-up tracks: the board's Move to has no agreed-time field, so Callback requested there (like a JustCall disposition) uses the lead's saved agreed time if it is still ahead, even one left from an earlier callback, otherwise its first step is due now and says to agree a time. A JustCall call with no disposition still writes no timeline row (it is on the Calls panel), as before 3.7a-1. | 3.7a-1 | later |
| Follow-up tracks: changing the lead's agreed time in Work details doesn't move the callback step; edit the step's due time. Changing Settings' times doesn't move steps already set. | 3.7a-1 | later |
| Follow-up tracks: a JustCall call with no disposition doesn't reopen a Closed for now lead (only an outcome does); a same-status disposition writes a `note` row while the in-CRM repeat writes a `status_change` row from and to the same status. | 3.7a-1 | later |
| Follow-up tracks: a step is created even on a lead paused for a do-not-call number (`dnc_phone` review); calling from it is still refused by the outreach guard. Leads already in a status before 3.7a-1 have no track until their next logged outcome. | 3.7a-1 | later |
| The Nurture section (`/nurture`) is still the placeholder page. | 3.7a-1 | a later unit |
| AI email draft (3.7b): a newer JustCall AI report for a call already drafted isn't drafted again (the second email and nurture's check-ins are drafted since 3.7b-2; see "Fixed since"). | 3.7b | later, if reps want more |
| AI drafts for follow-up emails (3.7b-2): the draft is made from the start of the Eastern day before the step is due; a rep working further ahead gets the template (the step says when the draft comes). A step is drafted again only when a new call transcript or reply reaches the lead, at most 3 drafts per step; after the third, anything newer isn't in a draft (the rep reads it on the timeline). A newer JustCall report for a call already used, a reply attached from Review with an older date than the 4 newest, or an email sent from the CRM never starts a new draft. | 3.7b-2 | later, if reps want more |
| AI drafts for follow-up emails (3.7b-2): what a draft is made from is capped at the lead's 3 newest call transcripts (the newest up to 24,000 characters, older ones up to 8,000, start and end kept), 4 newest emails sent and 4 newest replies (3,000 characters each). Instantly campaign messages and replies to them aren't used (each campaign's messages are shown only to its reps), nor the dock's emails to addresses that matched no lead. | 3.7b-2 | later |
| AI drafts for follow-up emails (3.7b-2): emails sent before migration 0032 have no kept text, so a draft knows only their subject (the prompt says so); the first email sent from a 3.7b draft before 0032 is one of these. | 3.7b-2 | none (new emails keep their text) |
| AI drafts for follow-up emails (3.7b-2): a draft replaced by a newer one while the rep has the compose panel open isn't swapped in; reopening the email brings the newer draft. Earlier drafts are kept on the lead but not shown anywhere. A draft made before the step was given to another rep stays signed with the first rep's name and phone (the rep edits it before sending). | 3.7b-2 | later |
| AI drafts for follow-up emails (3.7b-2): only written email addresses and phone numbers (US formats, or written with a `+` country code) are replaced before a transcript, email or reply goes to Anthropic. An address or number spoken on a call and transcribed as words ("maria at acme dot com"), a 7-digit local number without its area code, or a non-US number written without its `+` code, goes as it is (it is still only this lead's material, only to Anthropic). | 3.7b-2 | later, if wanted |
| AI drafts for follow-up emails (3.7b-2): a run looks at the 50 latest-due steps with something to do. Steps on leads in Trash, do not call, do not email, Email allowed No or without a working email aren't counted; steps on a lead paused by a do-not-call phone or whose address unsubscribed on another lead are, and come back each run (their history is read again each time) until the block is lifted or the step closes, so with more than 50 of those due later, an earlier step waits. | 3.7b-2 | a queue or a separate worker, if volume grows |
| AI drafts for follow-up emails (3.7b-2): unlike the first email (steps up to 7 days old), follow-up steps have no age limit, so when this is first switched on every open, already-overdue "Email again" and nurture step on a lead with a transcript is drafted, 3 per 30-second run: a one-off Anthropic cost on top of the daily one. | 3.7b-2 | none (one-off) |
| AI drafts for follow-up emails (3.7b-2): a draft isn't remade when the step's due date is moved later; only a new call transcript or reply starts a new draft, so a draft made weeks before the new date is still the one shown (its note gives the date of the newest material it used). | 3.7b-2 | later, if reps move steps often |
| AI email draft (3.7b): a compose panel already open when the draft becomes ready keeps the template; the step line and button update live, and reopening the email brings the draft. Choosing the template or the draft is per compose, not saved: reopening the email brings the draft again. | 3.7b | later |
| AI email draft (3.7b): a refusal, an answer cut off at max_tokens, an unusable answer or a refused key is not tried again for that call (the step says why and uses the template); a busy, slow or failing API is tried at most three times, two minutes or more apart. A wrong `ANTHROPIC_API_KEY` marks every draft attempted meanwhile as failed for good; fixing the key helps only calls drafted afterwards. | 3.7b | later |
| AI email draft (3.7b): the drafting job runs on the same in-app timer as the inbox poll; a run drafts at most 3 emails and starts none after 2 minutes, but while it waits on Anthropic (up to about 90 s per draft with the one retry) the timer's other jobs wait too. Steps created more than 7 days ago aren't looked at; a run looks at the 50 newest steps still waiting for a draft (steps with a ready draft, or one that failed for good, don't count), so with more than 50 waiting the oldest wait for a later run. | 3.7b | a queue or a separate worker, if volume grows |

## Accepted by the user as built

| Item | From | User's answer |
| --- | --- | --- |
| Download CSV includes paused leads (only do-not-call leads are left out). | 2.3c | "both are fine as is" |
| Reps cannot resolve Review items on their own unassigned hand-added organizations. | 2.3c | "both are fine as is" |
| Missed inbound calls matching several organizations get no Review item. | 2.3b | "both are fine as is" |
| A disposition on a do-not-call lead moves its status while the flag and the outreach block stay. | 2.1, 2.3b | "both are fine as is" |
| A paused lead's timeline note names the person who marked (or re-numbered) the other lead, while Review hides it from reps. | 2.4b, 2.4d | "1) a keep as is" |
| Stop-reply detection: a reply counts as a stop request only when its own words are one; a signature glued under "stop", a one-line pipe signature or a long confidentiality notice make it an ordinary reply. Instantly's own unsubscribe event is the main signal. | 2.7 | "a" |
| CSV import updates an organization in place on an exact key match (same EIN, or same name and domain), filling empty fields only. | 1.4 | "a" (2026-12-19) |
| A rep's CSV import assigns existing unassigned organizations to the rep the file names. | 1.6 | follows the 1.6 decision |

## Edge cases documented, not built

Same-instant races (two people acting on the same number within the same second) and other narrow windows. Postgres aborts one side and that person retries; none has been seen in use.

| Item | From |
| --- | --- |
| Two leads sharing a number marked do-not-call at the same moment can deadlock; a CSV import and a manual mark at the same moment can do the same. | 2.4b, 2.4d |
| Shared sender: if a send fails on the old permission in the same moment hunza.k connects again, the CRM keeps the new connection, but that rep's open panel shows "not connected" until it is closed and opened again. | 2.15 |
| Shared sender: when Gmail refuses a token and the send retries with a fresh one, the retry updates the single `shared_mailbox` row inside that lead's transaction, so other reps' sends wait for it to finish before they commit (at most Gmail's 15-second timeout). This happens only on the retry path. | 2.15 |
| A lead's phone changed to a do-not-call lead's number at the same moment that lead is marked can leave it without a Review item (same window as 2.3c's phone checks). | 2.4b |
| Another lead with the same address marked do-not-email at the same moment as an add to a campaign is not locked by it; the unsubscribe follow-up cleans up. | 2.8 |
| Two admins connecting Instantly webhooks at once (the loser deletes its own webhook; untested on real Postgres). | 2.7 |
| A concurrent claim during an import would fail the import with 403. | 1.6 |
| Restoring a do-not-call lead from Trash does not pause leads that took its number meanwhile; clearing a lead's own flag does not re-check its phone. | 2.3c, 2.4b |
| Leads paused by a CSV import rely on the import's refresh instead of their own live event. | 2.4b |
| An unsubscribe that matches only leads in Trash makes no Review item (deliberate: nothing needs a person). No bounce Review item past the 50-leads-per-address cap. | 2.7 |
| Only `call.completed` sets "missed"; a `call.updated` that changes the call type does not reclassify the call. A call that only ever receives an AI report stays "Waiting" with no Review item. An AI report on a matched call re-applies the stored disposition to a lead trashed and restored meanwhile. | 2.3, 2.3b |
| New call Review items have no live event (appear on the next navigation); a delivery that publishes `lead.changed` publishes no `call.changed` for a rep whose own call is on another rep's lead. | 2.1, 2.3 |
| An instance that is reconnecting misses other instances' events until the next change (no replay); an instance shutting down stops listening at SIGTERM. | 1.10 |
| Two CSV rows matching one organization by different keys count as "updated: 2" and may create a duplicate Review item; a stray `"` in an unquoted cell blocks the file; a no-change re-import still records an empty batch; re-importing existing organizations is slow (5,000 rows took 5–19 s on PGlite). | 1.4 |
| Every Call tap writes its own timeline row and bumps the version, with no rate limit (button disabled while starting). | 2.6 |
| Turning the dialer dock off applies to the current tab only; other tabs follow on their next load; each open tab loads its own dialer frame. | 2.6b |
| N8N: a throttled IP logs only its first 429; a revoked key from a throttled IP gets 429, not 401; each throttled request costs one key lookup; limits are in memory per instance. | 2.5 |
| JustCall export: the lead row lock is held during the JustCall requests (up to about 2 minutes on a timeout); the 2-minute budget is checked only between leads; the notes read costs one extra request per update; a stored contact that is gone costs four requests; a failed notes read still adds the note, so one duplicate is possible; JustCall notes are never removed (the three duplicates on contact 205074 from the first live test stay). | 2.4, 2.4c |
| Clearing do-not-call restores the status from the newest move into Do not call. | 2.3c |
| The record's Status select is not disabled before hydration; choosing "Do not call" right after load sometimes does nothing. | 2.3c |
| A disabled user's leftover cookie is cleared only when they open an app page; the phone Menu button shows no count of pending users; every `users.changed` event refreshes all admin pages. | 1.2, 1.3 |
| A rep's import preview reveals that an organization exists in the CRM (no name shown). | 1.6 |
| No Content-Security-Policy or Permissions-Policy headers exist in the app (none needed so far; the dialer frame sets its own `allow`). | 2.6b |
| Another lead with the same address marked do not email at the same instant as an add to a campaign is not locked by it, so the add can go through; the unsubscribe follow-up later removes the address from every campaign. | 2.8 |
| Instantly accepts a lead and the CRM's transaction then fails: the two disagree until the next add, which records "Found in Instantly campaign …". | 2.8 |
| Instantly is called inside the lead's transaction, so the row lock is held through timeouts and rate-limit waits; this is what stops a mark made meanwhile from slipping past the check. | 2.8 |
| Gmail accepts the message but the CRM's commit then fails: the email went out with no timeline row. | 2.10 |
| Gmail is called inside the lead's transaction (row lock held up to 15 s); on a timeout nothing is recorded and the rep is told to check Sent before resending, since Gmail may still have sent it. | 2.10 |
| A Google grant issued on a connect that ends in `failed`, `no_send_scope` or `no_refresh` is not revoked; the rep sees it under their Google account's third-party access. | 2.10 |
| Rotating `AUTH_SECRET` makes every stored Gmail permission unreadable; each rep connects again on their next send. | 2.10 |
| Instantly's `timestamp_email` is the sender's own Date header: a reply Instantly lists more than 10 minutes after that time (with a delivery `email_id` that isn't the reply's) can show twice; two replies within 10 minutes with only the first listed hide the second until a later read; a listed reply with no timestamp counts as now. | 2.9 |
| A deploy or restart during the background conversation read after a "stop" reply skips the campaign removal (do-not-email is still set at once in the delivery's transaction). | 2.9 |
| If Instantly answers a reply with 200 and no email id, Instantly's copy later takes over the CRM's row (same mailbox and subject within 15 minutes); a reply Instantly didn't confirm (timeout, 5xx, send outcome unknown) is not recorded and the rep is told to check Unibox first. | 2.9 |
| A replaced stand-in counts as an added email in the "Check Instantly" toast. | 2.9 |
| Removal jobs run after the response through `after()`, which is best-effort: a deploy or restart can leave rows on "Being removed". Settings → Leaving outreach → "Queue removals for existing blocked leads" restarts them; check it after each deploy. | 2.12 |
| A concurrent unsubscribe and a queued removal for the same lead can leave a duplicate timeline line; a removal event refreshes an open record twice. | 2.12 |
| JustCall's own keypad inside its frame can dial any number without the CRM's checks (the dock's field does check). A do-not-call call made that way still raises an admin Review item through the webhook (2.11). | 2.6b, 2.14 |
| A lead given a number at the same instant as an unmatched dock call or email to it leaves an unmatched row in "My calls and emails". | 2.14 |
| Replies into the CRM: a reply whose address is put on a lead in the same moment the poll reads it goes to Review instead (attach it); a lead moved to Trash in that moment does too. A message that keeps failing (Gmail refusing that one message, or the CRM failing to store it) holds the poll's place for three runs (about three minutes; Settings says "try N of 3"), then is set aside with an "Emails the CRM couldn't store" Review item for admins naming it, and is never tried again: it is on no lead until someone deals with it in Gmail. Failures about the connection (rate limit, timeout, network, permission) aren't counted, so a Gmail outage sets nothing aside; but Gmail answering 5xx on one message for three minutes in a row while the rest of Gmail works does. A bug that made every message fail would set them aside one every three minutes, each on Review. Control characters (U+0000 to U+001F except tab, line feed and carriage return) are dropped from everything read from Gmail before it is stored. | 5.4 |
| Sales Dialer (2.16): a lead's phone edited after it was added leaves the old number in the campaign; add it again for the new number. The CRM keeps a row for each number it put in the campaign, so when the lead becomes do not call, paused or trashed both the old and the new number are taken out (by the contact id or number sent). The removal takes the number out of the campaign, not Sales Dialer's contact. The campaign list is cached for 60 s per server, so a campaign completed or reassigned in JustCall can be offered, and added to, for up to a minute after the change (what JustCall answers for an add to a completed campaign isn't known). JustCall's hourly limit is shared with Export and the webhook's reads, and each add makes up to three requests (the "already there?" read, the add, and the export when needed). | 2.16 |
| AI email draft (3.7b): for an Email requested logged in the CRM (not a JustCall disposition), the call drafted from is the lead's latest call not marked missed from 12 hours before the outcome to 2 minutes after; if the rep logs it long after a different call, that call's transcript is used. The draft is signed as the call's agent (else the step's owner), so an admin sending it sends the rep's signature unless they edit it. | 3.7b |
| AI email draft (3.7b): a lead that may not be emailed (do not call, paused, do not email, Email allowed No, unsubscribed address, no working email, Trash) is skipped and nothing is sent to Anthropic (the step says so); if the block is lifted while the step is still open, the next run drafts it. | 3.7b |

## UI and layout

| Item | From |
| --- | --- |
| `/interested`'s Rep column does not wrap a long name with no spaces; long unbroken words in an organization name make the page about 25 px too wide at 1366 px. Real names are short, so it has not shown in use. | 2.4d, 2.7 |
| Rows written in one transaction share a timestamp, so a call's do-not-call note and its disposition row can show in either order. | 2.2 |
| The Interested table overflows sideways on desktop when a rep's display name is one long unbroken string (same fragility as the organization-name and Rep-column cases). | 2.10 |
| At 640–1023 px with the dialer and the email both open, the compose panel covers the dialer; minimise the email. | 2.10, 2.14 |
| Board folding (1.2d): pins that don't fit at 160 px fold into the rail (the seven defaults show 5 columns at 1366 and 1440 px, 6 at 1536, all 7 from 1648 px, 3 at 1024); opening a status from the rail folds one more while it is open. Replaces 1.2c's "window too narrow" fallback to the phone list (open question 68, answered "do 1"). | 1.2d |
| Board first paint (1.2d): the server can't measure the window, so a full load's HTML splits the board for the width it had on this browser's last load (the `board_w` cookie, saved only from windows `lg` or wider), or for a 1366 px window on a first visit. A window of another width shows that guessed split from the first paint until the board hydrates (on a first visit in a 1024–1365 px window that means five columns briefly narrower than 160 px, still with no sideways scroll; 1.2c's CSS-only split was exact before hydration), then corrects before the hydrated board paints (on a busy dev server that can be a second or two; in production usually well under one). A client-side navigation to the board measures before it paints. | 1.2d |
| Board (1.2c, 1.2d): the open status (parked or folded) isn't remembered (it stays open through a search or filter change, but a reload or a new visit starts with everything closed); an open folded pin that gets room for its own column when the window widens is shown in its place and closed, and stays closed if the window narrows again; pins changed on one device show on another open board only after its next load. | 1.2c, 1.2d |
| Board (1.2d): with all 13 statuses pinned the rail appears only when they don't all fit (a 2176 px board); just under that, the rail itself takes 184 px, so two statuses fold at once (11 columns), not one. | 1.2d |
| Board (1.2d): on a board too narrow for even one 160 px column beside the rail (under 352 px; can't happen in today's layout, where at `lg` and up the board is at least 736 px, but the maths covers it) every pin folds, and an opened status shows as a column narrower than 160 px rather than nothing. | 1.2d |
| Board (1.2c): counts in the column heads and the rail count the board's leads, which are capped at 500 as before; past the cap they count only the first 500 (the board says so). | 1.2c |
| Board (1.2c): the rail's 184 px width and the 160 px minimum are CSS px; a browser set to a larger default font keeps those widths, so long names wrap onto more lines rather than widening anything. | 1.2c |

## Not verified against the real service

Checked against documentation and the test fakes only. Staging checks for the user are listed in `docs/deployment.md`.

| Item | From |
| --- | --- |
| JustCall: what an update with `""` values does; whether `across_team` makes one contact or a copy per agent; the create response; whether a PUT without `notes` leaves notes alone; the order and time format of notes; whether the phone lookup carries notes; AI-report delivery and recording URL lifetime; payloads for call types other than missed/answered; whether `call_info.type` changes on update; the webhook signature does not cover the body (third-party design). | 2.1, 2.3, 2.3b, 2.4, 2.4c |
| Click-to-call on real phones (activation expiry after the round trip; `justcall://` reported failing on iOS). Dialer dock: the microphone prompt, whether JustCall allows framing on our domain, whether `dialNumber` starts or only pre-fills the call, the sign-in surviving a reload, real SDK event payloads, several tabs at once. SDK 1.4.2 leaves an old `message` listener behind on rebuild (third-party bug). | 2.6, 2.6b |
| N8N: Railway's edge replacing a caller's `x-real-ip`; in-memory limits across several instances. | 2.5 |
| Instantly: the custom Authorization header sent on every delivery; real payload fields and timestamp format; `reply_text` line breaks; whether a "stop" reply also arrives as `lead_unsubscribed`; the retry policy; `leads/list` with `contacts` matching by address; what `DELETE /leads/{id}` removes; `/leads/add` counts for a lead already in the campaign; `custom_variables` accepted as sent; `website` taking a bare domain; the campaign list returning every status. | 2.7, 2.8 |
| Real Postgres: advisory locks, `FOR UPDATE` order and deadlocks under concurrent load; multi-instance live delivery of paused-lead events; `live:smoke` against staging; a Server Action on one instance reaching another. Migrations 0001–0015 have applied cleanly on staging. | 1.10, 2.4b, 2.4d |
| A real Excel Windows-1252 CSV file; `db:wipe` against real Postgres. | 1.4, 1.8 |
| Dock: the JustCall frame and the `justcall://` hand-off on iOS and Android; tablet widths in app mode. | 2.14 |
| JustCall: whether deleting a contact by id removes a contact created with `across_team: true` for every agent (JustCall's docs say "only for the associated agent"); the real JustCall and Instantly delete responses; migration 0020 on real Postgres. | 2.12 |
| Instantly replies: the real `GET /emails` item shape for a campaign (`lead`, `eaccount`, `ue_type`, `thread_id`, `body`); whether the delivery's `email_id` is the reply's id or the replied email's; the `POST /emails/reply` success body and its `send_outcome_unknown` answer; `email_list` on the campaign list; whether Instantly's list ever lags its webhook. | 2.9 |
| Instantly add: `/leads/add` counts for a lead already in the campaign; whether the `custom_variables` keys are accepted; `website` as a bare domain; whether the campaign list returns campaigns of every status. (`campaigns:read` on the key was verified by the orchestrator on 2026-12-20.) | 2.8 |
| The lead's-time clocks in Safari and Firefox and on real devices (only Chromium ran). The area-code table was checked against Wikipedia's NANP list, not code by code against NANPA. | 3.0 |
| JustCall Sales Dialer (2.16): only read-only `GET`s were made on the live account (campaign list, the `contact_number` filter, campaign contacts). Not verified live: the add's response (`POST /v2.1/sales_dialer/campaigns/contact`), what JustCall does when the number is already in the campaign, the removal's response (`DELETE …/campaigns/contact`) for a number in and not in the campaign, and what name JustCall shows. Migration 0026 on real Postgres. | 2.16 |
| Live task updates between two open browsers and across two server instances on real Postgres; migration 0022 on real Postgres (applied on PGlite only; production applies it on the first release). | 3.1a |
| The Karachi-midnight bell recount in a real browser (its date maths is unit-tested); cross-instance delivery of `tasks.summary` and `tasks.seen` over real Postgres LISTEN/NOTIFY (envelope encoding unit-tested); migration 0023 on real Postgres. | 3.1b |
| Notifications: cross-instance delivery of `notification.changed` over real Postgres LISTEN/NOTIFY (envelope encoding, validation and rehydration unit-tested); migration 0024 on real Postgres (applied on PGlite only); Safari, Firefox and real phones (only Chromium ran). | 3.2a |
| Notifications not built yet (unit 3.2b): the past-due notification at the Eastern rollover (rule 1(c)) and deleting read notifications after 30 days (rule 5's retention half). The table is ready for both (the `lead_overdue` kind, its once-per-lead index and the `read_at` index), but no job writes or deletes rows yet, so read notifications are kept for now. | 3.2a |
| Notifications: during the deploy that brings 3.2a, assignments and Review items written through the old instance notify nobody. | 3.2a |
| Shared sender: built and tested against the fake Google only. Not yet seen for real: Google's consent for hunza.k@properlypr.com, a send arriving as `ProperlyPR <hunza.k@properlypr.com>` (Gmail may rewrite the display name if the account's own "Send mail as" name differs), the copy in hunza.k's Sent folder and replies reaching hunza.k's inbox; `mailbox.changed` across two instances over real Postgres (envelope unit-tested); migration 0025 on real Postgres (applied on PGlite only). Steps in `docs/deployment.md`, "Shared sender (unit 2.15)". | 2.15 |
| Shared sender: from the release until hunza.k@properlypr.com presses Connect on production, nobody can send email from the CRM. | 2.15 |
| Shared sender: the reps' 2.10 Google grants are deleted in the CRM but not revoked at Google (a migration can't); each rep can remove the CRM at myaccount.google.com/permissions. | 2.15 |
| Shared sender: Gmail's sending limit (about 2,000 a day for one Workspace user) is now shared by the whole team, and a Gmail suspension or a policy change on hunza.k's account stops everyone sending. | 2.15 |
| Shared sender: "last email" on the Settings card restarts when hunza.k reconnects; per-rep history is unaffected (the timeline and `lead_emails` keep it). | 2.15 |
| Replies into the CRM: built and tested against a fake Gmail only (Gmail's API reference). Not yet seen for real: Google's consent screen with `gmail.readonly`, real `history.list`/`messages.get` answers, how real mail clients quote (the forms 2.7's stop-reply reader knows are cut: "On … wrote:", `>` lines, "Original Message"/"Forwarded message", an Outlook "From:/Sent:" block after some text, a line of underscores, "Sent from my iPhone"-style footers; anything else stays in the text, and a line of the sender's own starting "From: " ends it early), real newsletters' headers. Staging/production step 4 of "Replies into the CRM (unit 5.4)" in `docs/deployment.md`. | 5.4 |
| Replies into the CRM: from the release until hunza.k@properlypr.com reconnects on production, replies aren't read (sending works). | 5.4 |
| Scheduled jobs: the advisory claim (a conditional `UPDATE` on `scheduled_jobs`) was tested on PGlite, one connection; two real instances claiming at the same instant on Postgres is reasoned, not run. | 5.4 |
| AI email draft (3.7b): built and tested against a fake Claude client and a fake Messages API only (the official SDK runs end to end against the fake in the e2e tests). Not yet seen for real: an answer from `claude-opus-5-5` with `output_config` effort and JSON schema, how good the drafts are on real JustCall transcripts, how long a real request takes, and the real API's answer to a wrong key. Migration 0031 was applied on PGlite only. Steps in `docs/deployment.md`, "AI email draft from the call (unit 3.7b)". | 3.7b |
| AI drafts for follow-up emails (3.7b-2): built and tested against the same fakes only. Not yet seen for real: how well `claude-opus-5-5` avoids repeating earlier emails and answers the newest reply on real histories, how long a request with three long transcripts takes (the caps aim well under the 45 s timeout), and the cost per draft. Migration 0032 was applied on PGlite only. | 3.7b-2 |

## Tooling

| Item | From |
| --- | --- |
| `npm audit`: 4 moderate dev-only advisories (esbuild inside drizzle-kit). | 1.1 |
| Next's `agentRules` / `agentUpgrade` are off. | 1.1 |
| The e2e stub sign-in renames users to their address's local part, so tests create their own reps. | 1.6 |
| Ctrl+C in `npm run test:watch` through the Vitest launcher is unverified. | 2.4d |
| `click-to-call.spec.ts:297` flakes on the phone project when the slide-over is slow on the dev server's first compile; passes on rerun. | 2.14 |
| `organization.spec.ts:104` [desktop] failed once in a full e2e run (a status-change toast never appeared) and passed 33/33 alone; treated as flaky. | 2.12 |
| `click-to-call.spec.ts` and `justcall-export.spec.ts` open the slide-over with a click pattern that can retry onto a covered row when the sheet takes over 2 s on the phone project; 2.11's spec got an `openSheet` helper, the older specs did not. | 2.11 |
| The `next dev` badge covers the phone compose panel's Send button in e2e runs; the spec clicks the button's left edge (no badge in production). | 2.10 |
| `organization.spec.ts:104` (no toast after a status change) failed once in a full run, then passed 64 of 64 repeats; it changes the status before the record has hydrated. Not changed in 3.0. | 3.0 |
| `organization.spec.ts:104` measured in 3.1b: 12 alternating full runs on the base commit and on the unit; it failed 1 of 6 with the unit and 0 of 6 without, then 0 of 5 after the unit's own hydration fix. The trace shows the status select changed before the record's part of the page hydrated (no POST sent); the shell's "Live" signal does not mean the page content has hydrated. The status control has no hydration guard; the same disabled-until-hydrated fix as Today's controls would remove it. Not changed in 3.1b. | 3.1b |
| `organization.spec.ts:104` [desktop] in 3.2a: failed in both full e2e runs (same signature: the status select changed before the record hydrated, no toast), passed when rerun; 2 of 5 in a repeat run alongside the notifications spec, 1 of 10 alone. A comparison on the base commit could not be run (the copy's dev server didn't start). Not changed in 3.2a; the hydration guard in open question 19 would remove it. | 3.2a |
| `dock.spec.ts:389` (the dialer's number field not focused after opening it with the email composer open, at 800 or 1366 px) failed 2 of 6 full runs on the base commit without 3.1b and 1 of 2 with it; passes on repeat. Pre-existing flake. | 3.1b |

## Open questions still waiting for the user

The full list to go through at the end of Phase 2 is `docs/open-questions-phase2.md`; Phase 3's list is `docs/open-questions-phase3.md`.

- CSV re-import of a Download CSV adds a second copy of any organization with neither EIN nor domain. Accept, or should name alone match when both are empty? (1.4)
- The worker's judgement calls listed in each unit note from 1.8 onwards (each unit's "Judgement calls to confirm").
- From 2.11 (2026-12-21): (a) an answered **incoming** call from an unassigned lead also claims it for the rep who answered; rule 1 says "a rep calling". Keep, or outgoing calls only? (b) resolving an admin-only "call with a do-not-call lead" Review item writes a timeline note the lead's rep can read, so the rep can tell such an item existed. Keep, or hide the note from reps?
- From 2.1, answered 2026-12-21: a call claims an unassigned lead ("sure but do give the option to unassign to the admin if not already present") and a call to a do-not-call lead also raises a Review item ("yes") → unit 2.11.
- Answered 2026-12-21: 2.10b (one Email entry point) not built, "that might get confusing or someone in a hurry might click on instantly instead of workspace so two buttons"; "Use as working email": "yes", built in 2.13.
- From 2.12: when a blocked lead shares its JustCall contact with a lead that is still being called, the contact is kept and the blocked lead's timeline names the other organization ("… because “B” uses it too"), even if the rep can't open that organization. Keep, or hide the name?
- From 2.13: the "Use as working email" button also shows on a lead that is itself do-not-email; the server refuses with the reason and writes nothing. Hide it there instead?

## Fixed since

| Item | Fixed in |
| --- | --- |
| Shared-phone gap: a lead sharing a number with a lead marked do-not-call later was not paused. | 2.4b |
| A do-not-call lead given a shared number later did not pause the others. | 2.4d |
| Vitest failing when started from a lowercase-drive working directory. | 2.4d (`scripts/vitest.mjs`) |
| JustCall export stacked duplicate notes. | 2.4c |
| Flaky export e2e test (`history.back()` racing the next navigation). | 2.4c |
| Time-of-day flake in the click-to-call e2e test. | 2.4b |
| Chrome pop-up window for calls replaced by the in-app dialer dock. | 2.6b |
| `mailto:` links (any mail program, any account) replaced by in-app email from the rep's own Google Workspace mailbox. | 2.10 |
| Real Google consent, a real send from the rep's mailbox and the copy in Sent: verified on production by the user ("email works", 2026-12-21). Dark mode and the 640–1023 px panel layering remain unchecked by eye. | 2.10, verified 2026-12-21 |
| Common "stop" replies with footers or signatures not recognised. | 2.7 (second pass) |
| Follow-up tracks (3.7a-1): the record and slide-over didn't show the current track and what comes next (rule 5's panel). | 3.7a-2 |
| Follow-up tracks (3.7a-1): email steps were tasks with no template or compose pre-fill (rule 7). | 3.7a-2 |
| AI email draft (3.7b): only Email requested's first email was drafted; the second email and nurture's check-ins used their templates. | 3.7b-2 (done rule follow-up.md 9a) |
| Tailwind canonical class names (editor hints, 2026-12-31): 67 `break-words` (27 files) and one `-left-[5px]` are flagged by the Tailwind IntelliSense lint as writable as `wrap-break-word` and `-left-1.25`; same CSS either way, `npm run check` is clean. User chose to leave them ("1"); rename during the 7.2 design pass. | 7.2 |
