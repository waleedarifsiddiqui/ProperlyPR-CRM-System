# Done rules: AI model per feature (unit 3.37)

Drafted by the orchestrator on 2027-01-01 after the user asked what the API key costs ("we want like thousands of call a week") and approved by the user ("go ahead") to the proposal: "Call scoring uses Haiku 5.5; AI email drafts stay on Opus 5.5; the model for each is set in one place (with an environment variable override) so it can be changed without a code change."

1. Call scoring (unit 4.6) uses Claude Haiku 5.5 (`claude-haiku-5-5`).
2. The AI email drafts (unit 3.7b and the four meeting emails of 3.13) stay on Claude Opus 5.5 (`claude-opus-5-5`).
3. The model for each feature is set in one place in the code, and an environment variable can override each one (one variable for call scoring, one for the drafts), so either can be changed without a code change. Where the CRM describes the feature (Settings → Scheduled jobs for the scoring job; the drafts' notes), it names the model in use.
4. Nothing else changes: the prompts, the redaction, where results are stored, and what the rep sees. It all runs in the background; no button or other new UI is added (user 2027-01-01: "no no calls with haiku and emails with opus all in the background dont need to add a ui button in the frontend at all").

Order: built after 4.6 lands on staging (it changes 4.6's scoring code).

## Amendment 2027-01-01 (user)

After 3.37 landed, the user saw the rep-visible note beside an AI draft ("Drafted by Claude Opus 5.5 from …") and said: "i dont want this: The note beside an AI draft now reads "Drafted by Claude Opus 5.5 from …"". So rule 3 no longer applies to the drafts' notes: they must not name the model. The note goes back to its wording before 3.37. Settings → Scheduled jobs (admins only) still names each job's model. Built as unit 3.37b.
