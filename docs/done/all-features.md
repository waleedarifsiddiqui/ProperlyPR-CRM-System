# Done rules: every feature

Set by the user. These apply to every feature and every unit of the ProperlyPR CRM. Only the user changes them.

1. "any email not just gmail it should only be a properlypr.com google workspace account anything else is refused at sign-in/log-in"

2. "No SMS or email can be sent to a DNC lead." Once a lead is marked do-not-call, the app itself must refuse to text or email them. Greying out the Send button isn't enough. The server has to reject the request, so a bug or a workaround can't contact them by accident. This rule protects you legally: texting someone who asked not to be contacted can bring fines under US telemarketing law.

3. "Works on mobile." Reps can use every screen on a phone without content being cut off or needing sideways scrolling. Without this rule, the workers will build for desktop and might not check phones.

4. "Has automated tests." Every feature comes with test code that checks it still works, and the tests must pass before the feature counts as done. For example, one test would try to sign in with a gmail.com account and confirm it's refused. Later changes then can't quietly break something that used to work.

5. "dnc should also block calls and export to justcall" (added 2026-12-19)
6. **The Help page stays current** (added 2026-12-31 with unit 3.12, `docs/done/help.md` rule 6; the user approved the draft rules: "this works"; orchestrator's wording). From unit 3.12 on, every unit that changes what a rep or admin sees updates the Help pages it affects (`docs/guide/`) before it is done. Units built before 3.12 are covered by 3.12 itself.

## Rule 4 suspended for the demo-fix batch (2027-01-01)

The user: **"no tests at all"** (for the units and runs built from Run 4 on, towards the 2027-01-01 6 pm deadline). Rule 4 is not deleted; it resumes when the user says. The orchestrator's application is recorded in `docs/decisions.md`.
