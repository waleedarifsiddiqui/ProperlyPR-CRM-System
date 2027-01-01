# Done rules: Google connects in a popup (unit 3.36)

Drafted by the orchestrator on 2027-01-01 from the user's request and approved by the user ("yes").

The user's words: "i want the google auth screen that opens when connecting to google to be a popup window instead" (with a screenshot of Google's "You're signing back in to ProperlyPr-CRM" page opened full-page from Settings → Live reporting Sheet → Connect).

1. Pressing any Connect Google button in the CRM (mailbox, calendar, Google Sheets, the live reporting Sheet, and the first press of Send to Google Sheet) opens Google's sign-in and consent in a popup window, centred, about 500 × 650, not a full-page redirect. The CRM page stays where it is.
2. When Google finishes, the popup closes itself and the CRM page shows the new connection at once (the card says Connected, the Send to Google Sheet that started it carries on), with no reload and no loss of what the person had on screen.
3. Cancel in the popup, or closing it, leaves the CRM exactly as it was, with a short message "Google connection cancelled".
4. If the browser blocks the popup, the CRM says so and offers a link that does the same connection the full-page way, so nobody is stuck.
5. On a phone, the full-page way stays (popups don't work well there).
6. Nothing else changes: the scopes asked, where tokens are stored, the audit rows for connect and disconnect, and sign-in to the CRM itself (the first screen after opening the CRM) are as today.
7. The popup hands its result to the CRM page only on the CRM's own address; a message from anywhere else is ignored.
