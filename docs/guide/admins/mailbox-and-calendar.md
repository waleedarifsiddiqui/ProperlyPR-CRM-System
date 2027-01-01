---
title: Connect the shared mailbox and the company calendar
section: admins
order: 80
screens: /settings
---
Two Google connections make email and meetings work for the whole team. The shared mailbox, hunza.k@properlypr.com, sends every email and reads the replies. The company meetings calendar holds every meeting booked from the CRM. Both are on [Settings](/settings).

## Steps

1. Sign in to the CRM as hunza.k@properlypr.com. Only that account can connect the mailbox.
2. On [Settings](/settings), under **Sending email**, press **Connect hunza.k@properlypr.com**. Google's page opens in a small window over the CRM. Allow sending and leave "View your email messages and settings" ticked, so replies can be read. The window closes by itself when you're done.
3. Under **Company meetings calendar**, press **Connect the company calendar**. In Google's window, choose hunza.k@properlypr.com and allow the CRM to see when the calendar is busy and add events. Any admin can do this step.
4. Check each card says connected. You don't need to reload the page. The mailbox card also says when the inbox was last checked.

On a phone, Google's page opens in the same tab instead, and brings you back to Settings when you're done.

## What happens next, by itself

- Every email from the CRM goes out as Hunza Khan, hunza.k@properlypr.com, whoever writes it. The lead's timeline names the rep who sent it.
- The CRM reads the inbox about once a minute. Replies go on their leads; mail from unknown addresses goes to Review for admins.
- Every meeting goes on the company calendar with a Google Meet link, and Google sends the invite. Reps connect nothing.
- The CRM checks the calendar every 2 minutes for moved or cancelled meetings.
- While the calendar isn't connected, a meeting a rep agrees reads **Time agreed · Invite pending** and its box of blockers says the company calendar isn't connected (or needs connecting again), on Today, Meetings, Emails due and the lead. Reps are told an admin connects it; you see **Connect the company calendar**. Once you connect, the rep presses **Prepare invite** and the meeting becomes **Confirmed**.
- If Google doesn't answer while a meeting is being put on the calendar, the meeting reads **Needs verification** instead of pending or missed. Pressing **Check the calendar** (or **Prepare invite** again) looks for that exact meeting on the calendar first, so nothing is ever created or sent twice. Each such case is on [Audit](/audit) as "Calendar invite: result unknown", and the check that settled it as "Calendar invite: checked with Google Calendar".
- The CRM never sees the password, and doesn't read what other calendar events are about.

## If something went wrong

- "Google connection cancelled" You pressed Cancel on Google's page or closed its window before it finished. Nothing changed. Press **Connect** again when you're ready.
- "Your browser blocked the Google window." Allow pop-ups for the CRM in your browser and press **Connect** again, or press **connect in this tab instead** to do it in this tab.
- "hunza.k@properlypr.com is not connected." Nobody can send email until it is. Connect it as in step 2.
- "Reading replies needs hunza.k@properlypr.com to connect again." Press **Connect hunza.k@properlypr.com again** and leave the reading permission ticked.
- "Google no longer lets the CRM use this calendar." Press **Connect the company calendar** again.
- **Disconnect** on either card stops sending or booking for everyone until it is connected again. Meetings already booked stay on the calendar.
- While either is not connected, every owed email (or, for the calendar, every pending invite) on Today, Emails due, the lead, its tasks and Meetings says so in its box, after any stronger reason such as Email allowed No. Hunza sees **Connect the shared mailbox** there; admins see **Connect the company calendar**. Each opens this page.
- Connecting or disconnecting **Google Sheets** (anyone's, or the live reporting Sheet) never touches the mailbox or the calendar.
