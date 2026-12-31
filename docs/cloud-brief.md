# Cloud brief

Read by the ProperlyPR CRM cloud worker (a claude.ai cloud scheduled task fired on demand). The orchestrator writes one unit's brief here, commits it to `staging`, then fires a run. The cloud worker builds exactly what this file says and nothing else.

## Status

**No unit assigned.** Stop without building anything and report that the brief is empty.
