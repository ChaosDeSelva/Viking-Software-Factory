# Limits and known gaps

State after the local recovery integration. See `gates/g4-g7.md` for the acceptance run these gaps come from.

## Limits enforced today

* Bootstrap skips files over 1 MiB (`MAX_FILE_BYTES`), binaries, secret looking files (`.env`, `.netrc`, `.pgpass`, key and service account files), and anything reached through a symlink that leaves the repo. It always lists files with its own gitignore aware walker; git runs only to audit the repo's config for code executing keys. Skips are reported, not silent.
* Structure listing depth is 3.
* Director output budget defaults to 16000 tokens per drafting call.
* One local user, one bearer token; the server listens on loopback by default. Approvals need the pairing code printed by `sindri start` (it changes on every start; every five wrong codes lock pairing for 60 s, doubling with each lockout). The exception is a Jarl job's spec and plan in a project with an active grant.
* Jarl: a grant lasts 30 days. Per project, at most 3 open jobs and 20 new jobs in any 24 hours. One automatic retry per plan task per job, also across a newer run. Reading a message gives up after 2 minutes. A delegated approval is single use and lasts 60 seconds. At most 20 messages wait to be read per project, and 50 in all. Messages that match no project are deleted after 7 days.
* The Steward reads at most 120,000 characters of a spec or plan; a longer one is recommended `hold`.
* After a restart Sindri resumes unfinished executions on its own. While the configured Mimir is unreachable it retries every 5 seconds until Mimir answers.
* Changing the Mimir URL or token in Settings stops runs attached to the old Mimir and resumes only when the target serves the same missions.

## Gaps in the full factory run

* **Quality gates fail closed.** Missing or mismatched task, commit, lock, verification or review evidence blocks delivery. The deterministic acceptance run passes all six gates.
* **PR requests** require passing gates and human approval. Knowledge proposals stay blocked until Mimir records that delivery approval was consumed.
* **Knowledge write back** is available through delivery proposal routes and the Knowledge screen, with the approval factor required for generation and decisions.
* **Brokkr** selection and verification are wired through local release SDKs. Harness install and pin operations remain CLI responsibilities.
* With Mimir's fake runtime, agents do not change code. `sindri demo --with-failing-test` plants a test that fails once, so this demonstrates the retry path, not an agent repair. A separate live Codex test repaired actual code and passed independent Brokkr checks.
* Mimir budgets have no wall clock limit; Sindri records `budget_not_forwarded` for plan wall clock budgets.

## Other gaps

* Jarl cannot start a turn in Claude Code or Codex: its questions appear there when the client next checks. Heimdall shows them without that.
* Sindri cannot tell a worker agent from the operator when a message reaches Jarl. Jarl's limits count new jobs, not revisions or runs; a plan Jarl approved can be run again after the grant is revoked; and revoking does not stop a run. See [security.md](security.md#delegated-approvals-jarl).
* Jarl reads messages one at a time per project, so a slow model call delays a stop sent in chat. The Stop job button does not wait. A message such as "add a stop button" can be misread as a stop.
* A factory call that hangs while Jarl acts on a message holds up that project's other messages. Heimdall's tab strip can stay folded until a reload. Text that only looks like a secret, such as a placeholder, makes the Steward hold.
* Jarl continues only with specs and plans it created. If its draft fails and someone drafts and approves their own spec for the same intake, the work can be done twice. Stop the job to avoid it.
* The Sindri server does not refuse to start against an incompatible Mimir; `sindri doctor` and `/v1/mimir/status` report it.
* Release tarballs (`pnpm release:local`) are built for the machine that builds them (native SQLite module); there is no cross build.
* Web UI: no Markdown renderer (specs render as plain text).

Not planned: multi user auth, hosted mode, auto merge or deploy (ADR-008), telemetry.

Injection detection is pattern based: it can miss an instruction and can flag harmless text. Known detector gaps: named HTML entities such as `&shy;` and `&zwnj;`, combining grapheme joiners, deeply nested entities, and homoglyphs. Per request random delimiters still hold. See `security.md`.
