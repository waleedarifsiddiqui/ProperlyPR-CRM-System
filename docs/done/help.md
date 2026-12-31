# Done rules: in-app Help page (unit 3.12)

Drafted by the orchestrator on 2026-12-31. The user's words: "i want a guide built for the admins and the sales rep what is the best way to do it?"; of the three ways offered, "in app help page yes"; on the draft rules and a sample page, "okay show me the markdown files are they understandablle? easy to understand i want it to be very untuitive rewrite if you have to", then on the sample page below, "this works". Rules 1 to 8 are the orchestrator's wording, approved by the user as drafted; the reference page is the standard the user approved. Only the user changes this file.

## Rules

1. **Where.** A "Help" entry in the CRM's navigation, on computer and phone. The pages are markdown files in the repo (`docs/guide/`), rendered by the app, so the guide ships with the version it describes.
2. **For whom.** Two sections: *For reps* and *For admins*. The user, 2026-12-31: "reps only see their sections and admins see both". Nothing in the guide reveals data, only how the app works.
3. **Shape.** Written task by task, not screen by screen: "Log what happened on a call", "Handle an Email requested step", "Book a meeting", "Import a campaign", "Change the follow-up templates", and so on. Each page: what it's for, the steps, what happens automatically afterwards, and what to do when something goes wrong. Plain English, for someone who has never used a CRM. The user's standard: "very intuitive"; the reference page below is the level to match.
4. **Links.** Where a page refers to a screen, it links to that screen in the app. The guide has a search box.
5. **Coverage at launch.** Every feature built by then has its page; the follow-up system, calls and JustCall, email and AI drafts, the board, import, Review and Settings in particular.
6. **Stays current.** From this unit on, every unit that changes what a rep or admin sees updates the guide pages it affects before it is done (added to `all-features.md` as rule 6).
7. **No screenshots** in the first version (they go stale; the text links to the live screen instead). Pictures can be added later.
8. `all-features.md` rules apply as always.

## Reference page (approved by the user: "this works")

Style points it fixes: one screen per page; **bold** for anything you click; "US Eastern" spelled out every time; the three blocks *Steps*, *What happens next, by itself*, *If something went wrong* on every task page; short sentences; no jargon.

---

### After a call: log what happened

Every call ends with one click that tells the CRM what happened. That click decides what the CRM does next for you, so don't skip it.

**Steps**

1. When the call ends, the lead's record shows **What happened?** with the outcomes as buttons.
2. Pick the one that fits:
   - **No answer** — nobody picked up.
   - **Voicemail** — you left a message.
   - **Callback requested** — they asked you to call at a specific time. Enter the time (US Eastern).
   - **Email requested** — they want something in writing.
   - **Interested** — they want to keep talking.
   - **Meeting booked** — you agreed on a meeting. Enter the meeting time (US Eastern).
   - **Not interested** / **Do not call** — see *When someone says no*.
3. Add a note in your own words: what they said, what they care about. One or two lines is enough. The AI uses this later when it drafts your emails.
4. Press **Save**.

**What happens next, by itself**

- The lead moves to that status on the board.
- The CRM creates your follow-up steps and puts them on **Today** on the right days. For example, *No answer* gives you a call on Day 3 and Day 6, at a different time of day.
- If you picked *Email requested*, an email draft written from the call appears on the step within about a minute. You read it, change it, and send it. The CRM never sends anything on its own.

**If something went wrong**

- Picked the wrong outcome? Open the lead, change the status again and write why in the note. The old follow-up steps are cancelled and the new ones start.
- Don't see the lead the call belongs to? The call is waiting on **Review**. Open it and choose **Attach to a lead** or **Create lead from this call**.
- The call isn't showing at all? Wait a minute; JustCall sends calls to the CRM shortly after they end. If it still isn't there, tell an admin.
