---
title: Import organizations from a CSV file
section: reps
order: 170
screens: /organizations/import
---
You can add many organizations at once from a spreadsheet saved as CSV, with the same columns as the organizations sheet. You see exactly what will happen before anything is saved.

## Steps

1. Open [Organizations](/organizations) and press **Import CSV**.
2. Under **Choose a file**, pick your CSV file. Only the **Organization** column is required. Up to 10 MB. A file from **Download CSV** works too.
3. **Check the preview**. It says how many rows **Will import cleanly**, **Will import with review items** (and why), are **Already in the CRM**, or are **Invalid and skipped**. It also lists the columns found, missing or ignored, and the first rows as they will be stored.
4. Happy with it? Press **Import** (the button says how many organizations).
5. When it's done, press **View imported** to see them, or open [Review](/review) for the items it created.

## What happens next, by itself

- Every imported lead starts as **New**. The row's status from the file is kept on the lead as a note. The row's person becomes the lead's one contact, the primary.
- A row whose status says "do not call" or "DNC" marks that lead do not call, to be safe.
- An organization already in the CRM (same EIN, or same name and website) is not copied. Only its empty fields are filled in.
- The rep named in **Assigned rep** gets the lead. A name the CRM can't match leaves it unassigned, with a Review item. A row with **Assigned rep** left empty goes to the next rep in the lead rotation, who is told on the bell; the result says how many went that way.
- Missing phones, shared phones and do-not-call phone matches each create a Review item. A phone counts as shared when any contact of another lead has it.
- Importing never calls, texts or emails anyone.

## If something went wrong

- The preview says the Organization column is missing? Check the first row of the file has the column names.
- Rows are **Invalid and skipped**? The preview says why, for example a date it can't read. Fix them in the file and import it again.
- Leads left your list after the import? The file gave them to another rep.
- Another rep's organization was in the file? It is left as it is, except that a do-not-call mark still applies.
