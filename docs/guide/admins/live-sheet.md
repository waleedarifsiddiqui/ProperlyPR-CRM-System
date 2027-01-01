---
title: Connect the live reporting Sheet
section: admins
order: 85
screens: /settings
---
One Google Sheet keeps the team's numbers up to date for everyone: Pipeline, Sales Analytics, Forecast, and Goals & leaderboard, one tab each. It lives in social@properlypr.com's Google Drive, and every approved admin and rep can edit it. It is set up once, on [Settings](/settings).

## Steps

1. Sign in to the CRM as social@properlypr.com. Only that account can connect the live Sheet. If it can't sign in, add social@properlypr.com to a person on [Users](users.md) first.
2. On [Settings](/settings), under **Live reporting Sheet**, press **Connect social@properlypr.com**. On Google's page, choose social@properlypr.com and leave every box ticked.
3. Back on Settings, the card says it is connected. Under **Scheduled jobs**, press **Run now** on **Refresh the live reporting Sheet**, or wait up to 15 minutes.
4. Press **Open the live Sheet** on the card to check the four tabs.

## What happens next, by itself

- Every 15 minutes the CRM rewrites all four tabs. Each tab starts with "Refreshed" and the time, in US Eastern.
- Every approved admin and rep becomes an editor. They find it under "Shared with me" in Google Drive, and the link is on their Settings and on the Help page. No email is sent.
- When you disable or remove someone on Users, the next refresh takes away the access the CRM gave them. Access someone added by hand in Google is left alone.
- Everyone sees everyone's numbers in this Sheet, by the team's choice, even though a rep sees only their own numbers in the CRM.
- Anything typed into the four tabs is overwritten at the next refresh. Add your own tabs for notes; the CRM leaves them alone.

## If something went wrong

- "Only social@properlypr.com, signed in to the CRM as that account, can connect the live Sheet." Sign out and sign in as social@properlypr.com.
- "Choose social@properlypr.com on Google's page" Connect again and pick that account in Google's list.
- **Connect again.** Google stopped accepting the permission, for example it was removed at Google. social@properlypr.com presses **Connect again**.
- "Google Sheets isn't switched on for the CRM yet" The Google Sheets API or Google Drive API isn't enabled in the CRM's Google Cloud project. Ask whoever manages it, then press **Run now**.
- **Disconnect the live Sheet** stops the refresh. The Sheet, its link and its editors stay. It never touches the shared mailbox or the company calendar.
