# Done rules: AI model per feature (unit 3.37)

Drafted by the orchestrator on 2027-01-01 after the user asked what the API key costs ("we want like thousands of call a week") and approved by the user ("go ahead") to the proposal: "Call scoring uses Haiku 5.5; AI email drafts stay on Opus 5.5; the model for each is set in one place (with an environment variable override) so it can be changed without a code change."

1. Call scoring (unit 4.6) uses Claude Haiku 5.5 (`claude-haiku-5-5`).
2. The AI email drafts (unit 3.7b and the four meeting emails of 3.13) stay on Claude Opus 5.5 (`claude-opus-5-5`).
3. The model for each feature is set in one place in the code, and an environment variable can override each one (one variable for call scoring, one for the drafts), so either can be changed without a code change. Where the CRM describes the feature (Settings → Scheduled jobs for the scoring job; the drafts' notes), it names the model in use.
4. Nothing else changes: the prompts, the redaction, where results are stored, and what the rep sees.
5. Added after the user asked about the difference with Haiku and approved the add-on ("go ahead"): a scored call has a **Score again with Opus** button for the call's rep and admins. It re-scores that one call with Claude Opus 5.5; the new result replaces the Haiku one, and the call shows which model scored it and when.

Order: built after 4.6 lands on staging (it changes 4.6's scoring code).
