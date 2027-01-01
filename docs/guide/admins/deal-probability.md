---
title: Set how much each status counts in the forecast
section: admins
order: 127
screens: /settings, /forecast
---
Each lead's weighted value is its deal value times a probability, and that probability comes from the lead's status. You set the % for each status once, and every lead follows it. Reps don't set probabilities per lead.

## Steps

1. Open [Settings](/settings) and find **Probability by status**.
2. Each status shows its %. The starting values are New 5%, Interested 20%, Meeting booked 40%, and 0% for the rest.
3. Type a whole number from 0 to 100 for any status you want to change.
4. Press **Save probabilities**.

## What happens next, by itself

- Every lead's weighted value changes at once, on the lead's **Deal** section and on the [Forecast](/forecast) the next time it loads.
- **Won** always counts 100%: its deal value is the amount won. You can't change it.
- Not interested, Closed for now and Do not call never count in forecasts. Their leads keep their deal value, but it isn't added up.
- The card says when it was last changed (US Eastern) and by whom.

## If something went wrong

- A status can't be edited? It says why: **Always 100%: the value is the amount won**, or **Never counted in forecasts**.
- Looking for Contacted or Proposal sent? The CRM has no such statuses, so they aren't listed.
- The forecast didn't move? Reload [Forecast](/forecast). Leads with no deal value add nothing whatever the %; reps add values on the lead. See [Read the team's forecast](forecast.md).
