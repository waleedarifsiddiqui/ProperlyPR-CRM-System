---
title: Share out new leads automatically
section: admins
order: 32
screens: /settings, /organizations
---
New leads that arrive with no rep are shared out in turn among the people in the lead rotation, so nobody has to hand them out. You choose who is in the rotation, and you can share out every unassigned lead in one go.

## Steps

1. Open [Settings](/settings) and find **Lead rotation**. It says how many people receive leads now.
2. Look at the two lists, **In the rotation** and **Out of the rotation**. Each person shows how many leads they got in the last 30 days and when they last got one (US Eastern).
3. To add someone, press **Add to rotation**. To pause someone who is away, press **Take out (on leave)**. To bring them back, press **Put back in**. Each press saves at once.
4. To share out the leads that have no rep now, open [Organizations](/organizations) and press **Assign unassigned leads** at the top.
5. The box asks, for example, "Assign 40 unassigned leads to 4 reps?" and lists what it will leave unassigned, such as do-not-call or paused leads. Press **Assign** with the number of leads.
6. Wait for the result, for example "Assigned 40 leads to 4 reps.", with the count per rep. Press **Close**.

## What happens next, by itself

- These new leads with no rep go to the rotation: CSV rows with an empty **Assigned rep**, organizations added by hand on **Next rep in the rotation**, N8N, the Sales Dialer campaign import when the campaign has no single agent, and **Create lead from this call** on Review when the call's JustCall agent isn't in the CRM.
- Each lead goes to whoever in the rotation got one longest ago. You can't set the order by hand.
- Reps are in and admins are out unless you change it. People waiting for approval, or disabled, never get leads.
- The rep is told on the bell (**Lead assigned to you**), and the lead's timeline says "The assignment rules" assigned it. Only the rep changes; the status stays as it was.
- Taking someone out keeps their leads with them.

## If something went wrong

- "Nobody receives leads now: new leads stay unassigned until someone is in." Add reps to the rotation.
- "Nobody is in the lead rotation, so there is no one to give" the leads to. Put reps in on **Lead rotation** first, then press **Assign unassigned leads** again.
- Closed the box while it was running? It stops after the current batch, and what was assigned is kept. Press **Assign unassigned leads** again for the rest.
- A lead stayed unassigned? Do-not-call, paused and trashed leads are never given out. The box lists how many it skipped and why.
- A lead from a file went to the wrong person? The file named a rep, and named reps always win. Reassign it. See [Assign and unassign reps](assign-reps.md).
