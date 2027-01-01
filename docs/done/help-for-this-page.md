# Done rules: Help for this page (unit 3.34)

Drafted by the orchestrator on 2027-01-01 from the user's request and approved by the user ("yes do them asap").

The user's words: "i want the help to show up on every page corresponding to what that page is so the org page should have a top right button on the navbar that helps reps understand all that you can do there and so on for all pages".

1. Every page in the CRM has a **Help** button at the top right of the top bar, next to the bell, on computer and phone. It is the same button everywhere; it never disappears.
2. Pressing it opens a panel on the right (not a new page, not a new tab) titled with the screen's name, for example "Help: Organizations", listing the Help pages about this screen, each with its one-line summary. The current page stays where it is; the panel closes with the X, Escape, or a tap outside.
3. Picking a page shows it inside the panel, with a back link to the list and a link to open the full Help page. Steps read exactly as on `/help`.
4. Which pages appear comes from each Help page's `screens` line: a page is listed for the screen it names, and for deeper paths under it (a lead's record lists the Organizations pages; `/settings/api-keys` lists its own page first, then the Settings pages). A rep sees the reps pages; an admin sees the reps pages and then the admins pages, marked "Admins".
5. The list is ordered the way `/help` orders them, with the pages that name the exact screen before pages that name a parent screen.
6. If nothing names the screen, the panel says "No help written for this screen yet" with a link to `/help` and its search box. Nothing is invented.
7. Every Help page that exists today is checked against this: every screen in the section list, and every Settings sub-page, lists at least one page. Where a screen has none, the worker writes the missing page in the guide's format (docs/done/help.md rules apply to it).
8. The panel fits a phone (390 px) and scrolls inside itself; the page behind never scrolls sideways.
9. Nothing else changes: the `/help` page, its search, and the sidebar link stay as they are.
