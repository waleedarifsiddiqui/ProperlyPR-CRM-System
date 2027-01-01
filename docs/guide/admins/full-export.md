---
title: Download everything in the CRM (full export)
section: admins
order: 130
screens: /settings
---
A full export is a copy of everything in the CRM as spreadsheet files: one CSV file per table (organizations, leads, the timeline, calls, emails, tasks, tags, users and more) in one zip, plus a list of the files on leads with a download link for each. Use it for a backup or to look at the data in a spreadsheet.

## Steps

1. Open [Settings](/settings) and find **Full export**.
2. Press **Start export**. The card shows the progress, for example "Exporting: 12 of 55 files (now leads.csv), 3,400 rows so far." You can leave the page; it keeps going.
3. When it's done, the export is at the top of the list with its time (US Eastern), who started it, how many tables and rows, and its size. Press **Download** to save the zip.
4. Open the zip. **README.txt** says when it was made, by whom, how many rows each file has and which columns were left out. Each table is a file named after it, such as **leads.csv**. **files.csv** lists the files on leads.
5. Or press **Send to Google Sheet** instead of **Start export**: the same tables go to one new Google Sheet in your own Drive, one tab per table. If your Google account isn't connected under **Google Sheets** yet, Google's page opens in a small window; once you've connected, the export starts by itself (on a phone, connect under **Google Sheets** first). When it's done, press **Open the Sheet** on its line.

## What happens next, by itself

- Any admin can download an export for 7 days. After that it shows **Expired** and the CRM deletes the zip at midnight US Eastern. The list of past exports stays.
- Each export, and each download, is recorded with who did it. Settings → Users shows these lines in its history.
- Times in the CSV files are in UTC (they end in Z), so spreadsheets read them. Subtract 5 hours (4 in summer) for US Eastern. In a Google Sheet export, times are already US Eastern (they end in ET).
- A Google Sheet export stays in your Drive until you delete it; nobody else sees it unless you share it. It has no list of files on leads.
- Passwords, keys and tokens are never in the export, nor the **Permission evidence** of leads. Do-not-call leads are included, with their do-not-call mark, so nothing is lost.
- The files themselves are not in the zip. Their links in **files.csv** work only for the admin who started the export, signed in, and only for 10 minutes after it was made. After that, download a file from its lead.

## If something went wrong

- "Too large for a Google Sheet" Google allows 10 million cells in one Sheet, and the CRM holds more. Press **Start export** for the zip instead.
- A cell in the Google Sheet ends with "[cut here: …]"? Google allows 50,000 characters in one cell, so a very long text, such as a long call transcript, is cut there. The zip has the full text.
- A Google Sheet export failed and says a partly written Sheet is in your Drive? Delete that Sheet, then try again.
- "Connect Google Sheets on Settings first" Connect your own Google account under **Google Sheets** on [Settings](/settings), then press **Send to Google Sheet** again.
- "Google connection cancelled" Google's window was closed before it finished. Nothing was connected or exported. Press **Send to Google Sheet** again when you're ready.
- "Your browser blocked the Google window." Allow pop-ups for the CRM and press **Send to Google Sheet** again, or press **Connect in this tab** on the message, then press **Send to Google Sheet** again.
- The button is greyed out and says **Export running…**? An export is already running, perhaps started by another admin. Only one runs at a time; wait for it to finish.
- The export shows **Failed:** with a reason? Press **Start export** to try again. "The export stopped before it finished" means the server restarted during it.
- A link in **files.csv** says it has expired or isn't valid? The 10 minutes have passed, or another admin opened it. Open the lead in the CRM and download the file there.
- Reps don't see **Full export**. Only admins can start or download one.
