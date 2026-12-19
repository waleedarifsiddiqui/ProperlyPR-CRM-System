# Design: the ProperlyPR CRM workspace

The plan every screen follows. Written for unit 1.2b with the frontend-design skill (`~/.claude/skills/frontend-design/SKILL.md`): a first plan, a review against the skill's list of generic tells, and the revised plan that was built. Later units extend it; change it here first, then in code.

## Brief

- **Subject.** ProperlyPR's sales team calls organizations (New Jersey nonprofits first, any business later) about PR work. Every lead's life is a run of phone calls and their outcomes: no answer, voicemail, interested, meeting booked, do not call.
- **Audience.** Reps on calls all day, often on a phone, in US Eastern time; admins who assign and watch the pipeline.
- **Primary job.** At any moment, answer "who do I call now, and what happened with the last one?", and let the answer change under your eyes when a teammate (or, later, JustCall) changes a lead.
- **Vernacular.** The paper this replaces is the office phone-message pad: the pink "While you were out" slip, carbon copies in indigo ink, pale blue ruled lines, a time and a "please call back" box. The working rhythm is the clock: call-backs agreed for 2:30, follow-ups due today, things that slipped yesterday.

## First plan (before review)

- Palette: white surfaces, a dark navy text, one strong accent, coloured status chips.
- Type: Inter for everything, tabular numbers.
- Today: a row of four stat tiles (calls due, meetings, overdue, changed), a large clock, then lists.
- Sidebar: section list with numbers 01 to 16 (as in 1.1), hairline rules between everything, zero radius.
- Cards everywhere with the same 8px radius and a soft shadow.

## Review against the brief and the skill's tells

| In the first plan | Why it's a default, not a choice | Revision |
| --- | --- | --- |
| Inter | The family reached for on any dashboard. Nothing about it serves people reading phone numbers mid-call. | **Atkinson Hyperlegible Next**, designed by the Braille Institute so that 0/O, 1/l/I and 5/S can't be confused. That is the job: reading names and ten-digit numbers at a glance while talking. One family, weights 400 to 800. |
| Four stat tiles and a big clock on Today | The "big number, small label" hero the skill names as the default. A count of overdue items doesn't tell a rep who to call. | Today's hero is the **day rail**: the working day from 8 am to 7 pm Eastern as a vertical timeline, agreed times placed on it, and a **pink Now line** that moves. Counts become one plain sentence. The clock is small, in the header. |
| Section numbers 01 to 16 in the sidebar and as giant page folios | Numbered markers on content that is not a sequence (a listed tell); oversized folios were the old look's signature. | No numbers. Sections sit in four unlabelled groups by what they are for (daily work; calls and messages; records such as Review, Do Not Call and Trash; planning: Forecast and Settings), separated by space and a rule rather than headings, so the sidebar stays short on a laptop. |
| Hairline rules everywhere, zero radius | The broadsheet tell (#3), and the look the user asked to move away from. | Rules only where the message pad has them: between rows of a list. A **radius scale that encodes hierarchy**: 4px for chips, inputs and buttons; 10px for panels, cards and sheets; round for status lamps and avatars. |
| Same shadow under every card | The SaaS-card kit (#4). | Cards sit flat on a tinted surface. Only a card **being dragged** lifts with a shadow, because that motion answers the person's action. |
| A generic "accent" | No reason for it. | The message slip's **pink**, used for one thing only: *now and just-changed*. The Now line, the live dot, the flash on a row that a teammate just changed. Everything interactive is carbon indigo. |
| Status chips in a rainbow | Ten unrelated hues are noise. | Status colour **encodes the outcome family**: ochre for still-trying (New, No answer, Voicemail, Not connected), greens and teals for going-somewhere (Interested, Requested more info, Email requested, Meeting booked), grey for closed (Not interested). Do not call is **hatched**, like a crossed-out entry, and never colour alone: a label always sits next to the lamp. |

Also checked: no tracked-out capital labels above headings, no "A · B · C" meta strings, no "word — fragment" labels, no monospace for data, no arrows appended to links or buttons, no gradients, no cream background, no near-black-with-acid-green.

## Final plan

### Colour

Light ("Day"):

| Token | Hex | Role |
| --- | --- | --- |
| `pad` | `#F4F5FA` | App background: the message pad's cool white |
| `sheet` | `#FFFFFF` | Panels, cards, rows, dialogs |
| `carbon` | `#1F2557` | Text, primary buttons, selected states: carbon-copy indigo |
| `copy` | `#565C86` | Secondary text (6.3:1 on pad) |
| `ruling` | `#D6DAEB` | Row rules and control borders: the pad's blue lines |
| `slip` | `#D6336C` | The pink slip: Now line, live dot, just-changed flash. Nothing else. |
| `focus` | `#3946D4` | Keyboard focus ring, 2px with 2px offset |
| `stop` | `#B42318` | Do-not-call text and errors |

Dark ("Night shift"): `pad #121531`, `sheet #1B1F42`, `carbon #E7E9F8`, `copy #A6ABD4`, `ruling #30365F`, `slip #FF6B9E`, `focus #8F9BFF`, `stop #FF8A7A`. Deep indigo, not black, so the identity carries over.

Status lamps (light / dark): New `#6B7194 / #9CA2C8`; No answer `#B7791F / #E0A84A`; Voicemail `#A0731C / #D9A441`; Not connected `#8C5A2B / #C98D5A`; Interested `#2F855A / #5FC48E`; Requested more info `#2C7A7B / #57BDBE`; Email requested `#2B6CB0 / #6CA6E8`; Meeting booked `#1E6B45 / #48B57B`; Not interested `#8A8FA8 / #8A8FA8`; Do not call `#B42318 / #FF8A7A` with a hatch.

Dark mode follows the system preference; the toggle in the account area overrides it (System, Light, Dark), stored in `localStorage` and applied by an inline script before first paint so there is no flash.

### Type

Atkinson Hyperlegible Next, self-hosted through `next/font/local` from `@fontsource-variable/atkinson-hyperlegible-next` (no network at build time). Scale on a 1.2 ratio from a 16px base: 12, 14, 16, 19, 23, 28, 40. Body 16/1.5 on phones, 15/1.45 in dense tables. Weights: 400 text, 600 labels and names, 750 headings. Sentence case everywhere. Headings are left-aligned; nothing is centred except empty states' single line.

### Layout

Desktop (1024px and up): sidebar, a slim top bar, the page.

```
+----------+-------------------------------------------------------------+
| Properly | [Search or jump to…  Ctrl K]        Live, updated 2 min ago  9:41 AM ET |
| PR CRM   +-------------------------------------------------------------+
|          | Today                                                        |
| Work     | Friday, December 19. You have 4 calls at agreed times and    |
|  Today   | 6 more due today. 3 follow-ups are overdue.                  |
|  Organiz.| +------------------------------+  +-------------------------+ |
|  Interest| | 8 AM                         |  | Overdue follow-ups      | |
| Calls &  | | 9  ● 101 INC  9:30 agreed    |  |  176 CARES   3 days     | |
|  messages| |10 ━━━━━━━━ Now (pink) ━━━━━━ |  |  ...                    | |
|  ...     | |11  ● Hoboken Arts  11:00     |  +-------------------------+ |
| Records  | | ...                          |  | Changed today (live)    | |
|  ...     | | Due today, no time set       |  |  Sehar moved X to Int.. | |
| [account]| +------------------------------+  +-------------------------+ |
+----------+-------------------------------------------------------------+
```

Organizations: a Table / Board switch, filter chips above both.

```
| Organizations                     [Table | Board]  [Download CSV]       |
| [Search…] [Status ▾] [Work tab ▾] [Rep ▾] [Due ▾]   Saved views ▾       |
| Board: New (12) | No answer (6) | Voicemail | ... | Do not call         |
|  [card]           [card]                                                |
```

Phone (below 1024px): top bar with brand, Search and Menu; content in one column. The board shows **one column at a time** with a status switcher (a select listing every status and its count), and each card has **Move to…**. Table rows become stacked cards. Nothing scrolls sideways; on desktop the board scrolls inside its own region when ten columns don't fit.

The lead slide-over is a sheet from the right on desktop (28rem) and full-screen on phones. Dialogs (palette, shortcuts, slide-over) are native `<dialog>` elements: focus moves in, Escape closes, the page behind is inert.

### Principles

1. **Time is the spine.** Everything is anchored to US Eastern: the header clock, the Now line, "due today", "3 days overdue", agreed times. Times always say ET where there is room.
2. **Status is a lamp plus a word.** The same lamp colour and label on the board, the table, Today, the slide-over and toasts. Never colour alone.
3. **Pink means now.** One accent, one meaning: what is happening at this moment, or what a teammate just changed. Boldness is spent there and nowhere else.
4. **Quiet chrome, dense content.** Lists are ruled rows, not boxes. No decoration that doesn't carry information.
5. **Do not call is unmistakable.** Hatched lamp, a banner in the slide-over, no call or email actions anywhere for that lead.
6. **Motion answers people.** A dragged card lifts; a changed row flashes pink once; sheets slide in. Nothing moves on its own except the Now line. All of it stops under `prefers-reduced-motion`.
7. **Plain words.** "Move to", "Add note", "Download CSV", "Moved 101 INC to Interested". Errors say what happened and what to do; empty states say what to do next.

## Tokens in code

`src/app/globals.css` defines the tokens as Tailwind theme colours (`bg-pad`, `text-carbon`, `border-ruling`, `text-slip`, ...), overridden for dark mode under `[data-theme="dark"]` and `prefers-color-scheme: dark`. Status colours are CSS variables (`--status-new`, ...) read through `src/lib/statuses.ts`. Use the tokens, never Tailwind's default palette.

## Notes for the next pass

- Tried and dropped: stat tiles, giant folio numbers, a big header clock.
- If the pipeline grows past ten statuses, group the board into the three families before shrinking columns.
- Charts (phase 3) should use the same three status families, not a new palette.
