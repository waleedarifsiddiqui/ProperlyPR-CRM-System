---
title: The daily digest and the scheduled jobs
section: admins
order: 100
screens: /settings, /today
---
The CRM does some work by itself on a timer: reading replies, drafting emails, telling reps what's due, and sending admins a daily digest of overdue follow-ups. You set the digest's time and watch the jobs on [Settings](/settings).

## Steps

1. Open [Settings](/settings) and find **Daily digest**. Set **Time (ET)** in US Eastern and press **Save time**.
2. Find **Scheduled jobs**. Each job says what it does and when it last ran:
   - **Read replies from hunza.k@properlypr.com**: about once a minute.
   - **Draft follow-up emails from call transcripts**: about every 30 seconds. Its description names the AI model that writes the drafts (Claude Opus 5.5 unless the server is set to another).
   - **Score calls for coaching from their transcripts**: about every 30 seconds, at most three calls a run. Its description names the AI model that reads the calls (Claude Haiku 5.5 unless the server is set to another). See [Read the coaching notes on a call](../reps/coaching-notes.md).
   - **Tell reps about leads past their due date**: at midnight US Eastern.
   - **Tell reps when a follow-up step is due**: about every 30 seconds.
   - **Send admins the daily digest of overdue follow-ups**: once a day, at the digest time.
   - **Read meeting changes from Google Calendar**: about every 2 minutes.
   - **Delete read notifications after 30 days**: at midnight US Eastern.
   - **Delete removed files after 30 days**: at midnight US Eastern.
   - **Build full exports**: starts an export an admin asked for; see [Download everything in the CRM (full export)](full-export.md).
   - **Delete full exports after 7 days**: at midnight US Eastern.
   - **Send webhook deliveries**: about every 10 seconds; see [Let other tools read the CRM: API keys and webhooks](api-and-webhooks.md).
   - **Delete API logs after 30 days**: at midnight US Eastern.
   - **Refresh the live reporting Sheet**: every 15 minutes, once social@properlypr.com has connected it ([Connect the live reporting Sheet](live-sheet.md)).
3. Press **Run now** on a job to run it at once, for example after fixing a connection.
4. When the digest arrives on your bell ("Ali has 7 overdue follow-ups"), press it to open that person's tasks on [Today](/today).

## What happens next, by itself

- Every admin gets one digest line per person with overdue follow-ups, once a day. Nobody with none is listed. Reps get no digest.
- After a restart, each job catches up on anything that was due.
- No job ever emails or calls a lead. The drafting job sends call transcripts and the lead's emails to the AI service to write drafts; a rep still sends each one. The coaching job sends each new call transcript to the AI service with written phone numbers, email addresses and names taken out. It changes nothing on the lead.

## If something went wrong

- A job shows **Last error:**? It says why, for example that the mailbox isn't connected. Fix that, then press **Run now**.
- "Off: AI drafting isn't set up on this server." The AI key isn't set on the server. Reps get the templates instead. The coaching job then says "Off: call scoring isn't set up on this server" and no calls get coaching notes.
- The digest didn't come? It goes once a day, from its time. **Run now** sends today's at once if it hasn't gone yet.
