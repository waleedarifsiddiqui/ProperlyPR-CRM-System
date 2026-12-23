# Done rules: lead's local time next to the rep's time (unit 3.0)

Requested by the user on 2026-12-23: "do a thing where it shows the time where the exact lead is from and your time as in the reps". The user then chose two options the orchestrator offered (quoted below as they were shown). The rules are the orchestrator's wording of those answers. Only the user changes this file.

User's choices (2026-12-23):
- Lead's zone: "Address state, then area code": "Use the organization's mailing-address state; if none, the phone's area code; if neither, show "Lead's time unknown". Works for US leads with the data already in the CRM."
- Scheduling: "Own unit first, then 3.1": "A small unit now: lead record and slide-over show the lead's current local time and your time side by side, and the agreed time shows in both zones. Then 3.1's task due times reuse the same two-zone display."

## Rules

1. The lead record and the slide-over show, side by side, the lead's current local time with its zone and place ("Lead's time 9:15 AM ET, Houston, TX") and the viewer's current time with its zone ("Your time 7:15 PM PKT"), ticking without a refresh.
2. The lead's zone comes from the organization's mailing-address state; when there is no usable state, from the phone's area code; when neither gives a zone, the record says "Lead's time unknown" and nothing is guessed.
3. The viewer's zone is the browser's zone; nothing is stored per user.
4. The agreed time is shown in both zones wherever it appears (record, slide-over, Today), the lead's zone first, and the form that sets it says which zone it is being entered in.
5. The same two-zone display is a shared component that unit 3.1 can reuse for task due times.
6. `all-features.md` rules apply as always.
