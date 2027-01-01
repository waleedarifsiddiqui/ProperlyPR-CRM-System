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

Order: built as 3.35, after 3.34 (Help for this page); the two share the top bar and the Help content.
