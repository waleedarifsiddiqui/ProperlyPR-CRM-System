# Done rules: pipeline board layout (unit 1.2c)

Drafted by the orchestrator on 2026-12-31. The user's words: on seeing the board with 14 status columns, "i dont like that they go off the page and i have to slide all the way to right"; of the three layouts offered, "1" (fit to width with the parked statuses collapsed); on the mockup, "okay do it". The mockup is `docs/mockups/board-fit-to-width.html` (source of the design canvas the user approved); the rest is the orchestrator's wording. Only the user changes this file.

## Rules

1. **No sideways scroll.** On a computer the board never scrolls horizontally: the pinned columns share the available width (each at least 160 px; below that the window is treated as a phone). Cards show the organization name, phone, the step or due line, and the rep, wrapping rather than overflowing.
2. **Pinned and parked.** Statuses are either pinned (a full column) or parked (a row in a "Parked" rail on the right, with the status colour, name and count). Default pinned: New, No answer, Voicemail, Callback requested, Email requested, Interested, Meeting booked. Default parked: Not connected, Requested more info, Missed meeting, Nurture, Closed for now, Not interested. Do not call stays off the board as today.
3. **Opening a parked status.** Clicking a rail row opens that status as a full column beside the rail, the other columns shrinking to make room (still no sideways scroll); clicking again or the column's close control collapses it. One parked status open at a time.
4. **Moving leads.** Dragging a card onto a pinned column or onto a rail row moves the lead to that status with the same "Move to" rules and note prompt as today; dropping on a rail row does not open it. Keyboard "Move to" on the card keeps working for every status.
5. **Per-person pins.** A "Columns" control in the filter bar lets each person pin or unpin any status; the choice is saved per user and restored on every device they sign in on. "Reset to default" exists.
6. **Counts and filters.** Column and rail counts reflect the current search and filters; a parked status with zero leads still shows.
7. **Phone.** On a phone the board stays the single-column list it is today; nothing from this unit changes the phone layout.
8. **Live.** Moves and counts update without a refresh as today.
9. **Design.** Built with the `frontend-design` skill loaded, within the existing theme and components; the mockup is the reference, not a pixel spec.
10. `all-features.md` rules apply as always.
