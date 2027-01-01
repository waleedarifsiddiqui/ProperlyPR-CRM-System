---
title: Write the call scripts
section: admins
order: 45
screens: /settings
---
Call scripts tell reps what to say on a call: an opener, the questions to ask, and answers to objections. Reps see the script beside the JustCall dialer during the call and tick each question as they ask it. Only admins write them, on [Settings](/settings).

## Steps

1. Open [Settings](/settings) and find **Call scripts**. Press **Add a script**.
2. Type a **Name**, for example "First call" or "Callback".
3. Choose what it **Applies to**:
   - **First calls (default)**: the script for leads with no follow-up yet, and for any step that has no script of its own. There can be only one.
   - A follow-up step with a call, for example **Callback requested: Call at the agreed time** or **No answer: Day 3 call, new time of day**. Nurture's check-ins have three: **Nurture: 30 days**, **Nurture: 60 days** and **Nurture: every 90 days**. Email steps aren't listed: they have no call.
4. Write the **Opener**: what the rep says first.
5. Under **Questions to ask**, write one question per box. **Add a question** adds a box. **Up** and **Down** change the order. **Remove** takes one out.
6. Under **Objections and answers**, press **Add an objection**, then write what the lead might say and the **Answer** to give.
7. Press **Add script**. To change one later, press **Edit**, change it and press **Save script**. **Up** and **Down** on the list change the order of the list. **Delete** asks first.

## What happens next, by itself

- When a rep presses **Call** on a lead, the CRM picks the script for the step the lead's follow-up is on. If that step has no script, or the lead has no follow-up, the rep gets the default. For incoming calls the rep always gets the default.
- Reps tick the questions as they ask them. The ticks are saved on that call, under **Calls** on the lead, as "Questions asked: 3 of 5". The [Calls](/calls) list shows the count.
- If you edit or delete a script later, calls already ticked keep the questions exactly as the rep saw them.
- Reps can read scripts but can't change them. This page and the card are for admins only.

## If something went wrong

- "… is already the default for first calls." Only one script can be the default. Edit that one, or choose a step for the new one.
- "… already covers" a step. Each step has one script. Edit the one that has it.
- "Write an opener or at least one question." A script needs at least one of them.
- You see "No script for this step" beside the dialer or on a lead? No script applies and there is no default. Add one for **First calls (default)**. Reps see nothing there.
- A rep says the script didn't show during a call? It only shows beside the dialer on a computer, for calls started with **Call** in the CRM, and for incoming calls once the caller card shows which lead is calling. For other calls the rep opens **Script** on the lead.
