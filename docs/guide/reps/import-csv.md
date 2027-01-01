---
title: Import organizations from a CSV file or a Google Sheet
section: reps
order: 170
screens: /organizations/import
---
You can add many organizations at once from a spreadsheet saved as CSV, or straight from a Google Sheet link, with the same columns as the organizations sheet. You see exactly what will happen before anything is saved.

## Steps

1. Open [Organizations](/organizations) and press **Import CSV**.
2. Under **Choose a CSV file**, pick your CSV file. Only the **Organization** column is required. Up to 10 MB. A file from **Download CSV** works too.
3. Or, under **Or paste a Google Sheet link**, paste the Sheet's link and press **Preview the Sheet**. The tab the link opens on is read. Connect Google Sheets on [Settings](/settings) first (see [Send a list to a Google Sheet](send-to-google-sheet.md), step 1).
4. **Check the preview**. It says how many rows **Will import cleanly**, **Will import with review items** (and why), are **Already in the CRM**, or are **Invalid and skipped**. It also lists the columns found, missing or ignored, and the first rows as they will be stored. For a Sheet with several tabs, pick another under **Tab**.
5. Happy with it? Press **Import** (the button says how many organizations).
6. When it's done, press **View imported** to see them, or open [Review](/review) for the items it created.

## What happens next, by itself

- Every imported lead starts as **New**. The row's status from the file is kept on the lead as a note. The row's person becomes the lead's one contact, the primary.
- A row whose status says "do not call" or "DNC" marks that lead do not call, to be safe.
- An organization already in the CRM (same EIN, or same name and website) is not copied. Only its empty fields are filled in.
- The rep named in **Assigned rep** gets the lead. A name the CRM can't match leaves it unassigned, with a Review item. A row with **Assigned rep** left empty goes to the next rep in the lead rotation, who is told on the bell; the result says how many went that way.
- Missing phones, shared phones and do-not-call phone matches each create a Review item. A phone counts as shared when any contact of another lead has it.
- A Google Sheet is read again when you press **Import**. If someone changed it after your preview, nothing is saved and the new preview is shown instead.
- Importing never calls, texts or emails anyone. The CRM never changes your Google Sheet.

## If something went wrong

- The preview says the Organization column is missing? Check the first row of the file or tab has the column names.
- Rows are **Invalid and skipped**? The preview says why, for example a date it can't read. Fix them in the file and import it again.
- "The CRM can't open that Sheet" Share the Sheet with the address it names, or download it as CSV and import the file.
- "That isn't a Google Sheet link" Copy the link from the Sheet's address bar.
- "The Sheet changed since the preview" Check the new preview, then press **Import** again.
- Leads left your list after the import? The file gave them to another rep.
- Another rep's organization was in the file? It is left as it is, except that a do-not-call mark still applies.
