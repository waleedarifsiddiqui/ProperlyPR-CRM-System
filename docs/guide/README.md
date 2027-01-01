# The Help guide: how to add or change a page

The CRM's **Help** page (`/help`, unit 3.12, done rules `docs/done/help.md`) is built from the markdown files in this folder. The app reads them on the server, so the guide always ships with the version of the app it describes. This README is not shown in the app.

Done rule 6 (`docs/done/all-features.md` rule 6): **every unit that changes what a rep or admin sees updates the pages it affects before it is done.**

## Where pages live

- `docs/guide/reps/<slug>.md`: the **For reps** section. Reps and admins see these.
- `docs/guide/admins/<slug>.md`: the **For admins** section. Only admins see these; a rep who opens one gets "not found".
- The file name is the page's address: `docs/guide/reps/log-a-call.md` is `/help/reps/log-a-call`. Lowercase words joined by hyphens.

## Front matter

Every page starts with:

```
---
title: Book a meeting
section: reps
order: 75
screens: /meetings, /today
---
```

- `title`: the task, in the words a rep would use ("Handle an Email requested", not "Email requested track"). Put it in quotes if it contains a colon.
- `section`: `reps` or `admins`, matching the folder.
- `order`: a whole number; pages are listed by it within their section. Leave gaps (10, 20, 30) so pages can go in between.
- `screens`: the app paths the page is about, comma-separated. Each becomes an **Open in the CRM** button at the top of the page. Only real app paths (`/today`, `/settings/users`, ...) are accepted.

No other keys are allowed.

## The body

1. **One short paragraph** first: what the task is for. It is the page's summary on `/help` and in search results.
2. **`## Steps`**: a numbered list of what to do.
3. **`## What happens next, by itself`**: what the CRM does afterwards without being asked. Say plainly when something is surprising.
4. **`## If something went wrong`**: the common problems and what to do about each. `docs/known-limits.md` is a good source.

The three `##` headings are required, spelled exactly like that, once each, in that order, at the end of the page. Use `###` inside a block if you need a sub-heading; never `#` (the title comes from the front matter).

## Style (from the reference page the user approved in `docs/done/help.md`)

- One task per page, and no longer than about a screen and a half on a laptop. Split a long page into two tasks.
- **Bold** for anything the person clicks or reads on screen, spelled exactly as the app shows it (grep the components for the label before writing it).
- Every time is **US Eastern**, spelled out.
- Short sentences, plain English, no jargon. Write for someone who has never used a CRM.
- Describe how the app works, never data: no real leads, people or numbers.
- No screenshots (rule 7). Link to the live screen instead.
- Write only about what is built. If a feature isn't on the branch yet, leave its page out; no "coming soon".

## Links

- To a screen: an ordinary app path, `[Today](/today)`.
- To another guide page: `[Book a meeting](book-a-meeting.md)` in the same section, or `[Users](../admins/users.md)` across sections. These also work when reading the files on GitHub.
- A page for reps must never link to a page for admins (a rep would land on "not found").

## What the build checks

`npm run build` reads every page (`src/server/guide.ts`, `src/lib/guide.ts`) and fails, naming the file, when a page:

- has missing or unknown front matter, a `section` that doesn't match its folder, or a bad file name;
- contains raw HTML or an `<autolink>` (write plain markdown; the renderer drops HTML anyway), or a reference-style link definition (`[ref]: url`; write links inline);
- lacks the three blocks, or has them out of order, or not at the end;
- has no opening paragraph;
- links to a guide page that doesn't exist, to an app path that isn't a screen, or (from a reps page) to an admins page.

Images are not rendered. Tables are fine and scroll inside their own box on a phone.

In `next dev`, the guide is read once per server start: restart `npm run dev` to see an edited page.
