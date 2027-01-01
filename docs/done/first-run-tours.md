# Done rules: first-run tours (unit 3.35)

Drafted by the orchestrator on 2027-01-01 from the user's request and approved by the user ("yes do them asap").

The user's words: "and do a tutorial for them when they first sign in for every page they click on that they can opt out of but it gets them upto speed on what every page does by guiding them like how football manager does when you play it for the first time".

1. The first time a person opens each screen, a tour starts on its own: a few steps, each pointing at one part of the screen with a sentence or two on what it does and what to do there, with Next, Back and Skip.
2. Every screen in the sidebar and every Settings sub-page has a tour. Reps see the rep parts; admins also see the admin parts.
3. Every step has "Turn off tours". That stops tours on every screen. A Tours switch on the person's own settings turns them back on, and "Restart tours" plays them all again from the start.
4. What a person has seen is stored per person on the server, so it follows them to another browser or their phone.
5. A tour never blocks work: Esc or Skip closes it and marks that screen seen; the page stays usable underneath.
6. Works at 390 px: on a phone the steps show as a bottom sheet with the pointed-at part scrolled into view.
7. The last step of each tour links to that screen's Help page. /help and the Help panel stay as they are.
8. Tour text lives in the repo like the Help pages and is checked at build time, so a screen can't ship without one.
9. (added by the user 2027-01-01 while 3.35 was being built: "have the first run reset for everyone so it starts fresh right now even if you are already logged in/have an account") When this ships, every person starts with nothing seen: existing accounts and people already signed in get the tours from the start on the next screen they open, without signing in again. No backfill marks anyone as having seen a tour.
10. (added by the user 2027-01-01 after seeing "Hunza Khan has 4 overdue follow-ups" on the bell while signed in as Waleed, an admin, and asking why; told it is the admin digest of notifications.md rule 9(b): "keep it but notify in the tours guide") The tour explains the bell to admins: besides their own overdue and due-today tasks, each admin gets one daily digest line per rep who has overdue follow-ups ("<rep> has 4 overdue follow-ups"), which opens Today filtered to that rep; reps see only their own. The digest itself stays as it is. Built as unit 3.35b.
11. (added by the user 2027-01-01 after release 6, with a screenshot of the Organizations list and the lead panel open on the right: "there should be a tour for when you click on an org and the sidebar opens up") The lead panel (the slide-over that opens from a list row) has its own tour, starting the first time a person opens it, with the same buttons, seen-state, phone layout and Help link as the screen tours (rules 1, 3-8). It points at the panel's parts: the lead header and Call / email, the status buttons and outcome note, the script, Contacts, Outreach and Edit details, and Previous / Next / Close. The full record page keeps its own tour. Built as unit 3.35c.

Order: built as 3.35, after 3.34 (Help for this page); the two share the top bar and the Help content.
