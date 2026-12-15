# HTTP API

Source: the routes registered by `buildServer` (`apps/server/src/app.ts` and `apps/server/src/routes/`). The list below was taken from Fastify's `printRoutes()` on the built server, so every route the server serves is here.

## Conventions

* Base `http://127.0.0.1:7800`. Loopback only unless `SINDRI_ALLOW_REMOTE=1` with TLS.
* Every `/v1/*` route except `GET /v1/health` needs `Authorization: Bearer <token>` (`sindri token show`).
* `POST`, `PUT` and `DELETE` need an `Idempotency-Key` header (422 `idempotency_key_required` otherwise), except `POST /v1/approval-session`, whose response holds a secret and is never stored, and the read-only `POST /v1/guide/ask`. The same key with the same request replays the stored response with `Idempotency-Replayed: true`; the same key with a different request is 409 `idempotency_mismatch`; a request still running is 409 `idempotency_in_progress`; 5xx outcomes release the key. Keys starting with `jarl:` are reserved (422 `idempotency_key_required`).
* Approvals (spec approve, plan approve, PR request, accepting or rejecting a research document, posting a PR review to GitHub, retracting or superseding accepted Steward guidance) also need `X-Sindri-Approval: <approval secret>` from `POST /v1/approval-session`, which trades the pairing code printed by `sindri start` for a secret. Without it: 403 `approval_required`. Jarl approves a spec or plan of its own job with an in-process, single-use secret scoped to that record; no route returns one, and every other approval route refuses it ([security.md](security.md#delegated-approvals-jarl)).
* A request with an `Origin` outside the allowlist gets 403 `origin_forbidden`; a non loopback `Host` gets 403 `host_forbidden`.
* Errors use `{ "error": { "code", "message", "details?" } }`. JSON responses (except settings) are display sanitized server side: markup is stripped and strings are cut at 64 KB. The one exception inside a response is the `patch` field of `GET /v1/deliveries/:id/local`, which is served byte for byte so it applies; render it as text.
* A failed LLM provider call is 503 `provider_unavailable` (`provider_unavailable`, `auth`, `rate_limited`) or 503 `provider_error` (`timeout`, `invalid_output`, `refused`, `api_error`). The message names the cause in brackets, and `details.reason`, when present, is the end of what the provider's CLI reported, with secrets redacted.

| Status | Codes                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| 401    | `unauthorized`                                                                                                |
| 403    | `origin_forbidden`, `host_forbidden`, `approval_required`, `approval_pairing_failed`                          |
| 404    | `not_found`                                                                                                   |
| 409    | `invalid_state`, `idempotency_*`, `invalid_plan`, `submission_mismatch`, `not_exportable` (PR requested for a document delivery), `already_decided` (`details.decision`), `already_posted`, `post_in_progress`, `pr_head_moved`, `pr_changed_since_plan`, `gates_not_passed` (PR reviews) |
| 422    | `validation_failed`, `invalid_json`, `idempotency_key_required`, `confirmation_required`, `no_connector`, `local_only` (settings), `project_required` (PR import), `post_blocked` (PR review) |
| 429    | `approval_locked` (too many wrong pairing codes; restart the server), `rate_limited` (Guide)                  |
| 501    | `not_supported` (harness install, pin, verify: Brokkr operations)                                             |
| 502    | `mimir_error` (Mimir answered with a local delivery result Sindri cannot read), `mirror_failed` (the PR review clone could not be prepared), `github_error` (`gh` failed while posting) |
| 503    | `local_only`, `mimir_unavailable` (not configured or not reachable), `mimir_error`, `provider_unavailable`, `provider_error`, `not_connected`, `busy` (Jarl has too many messages waiting) |
| 500    | `internal`                                                                                                    |

## Server, approvals, settings

| Method | Path                    | Body or query                          | Response                                                                                   |
| ------ | ----------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| GET    | `/v1/health`            | none (no auth)                         | `{status:"ok"}`                                                                            |
| GET    | `/v1/capabilities`      |                                        | `{serverVersion, features:{mimir, brokkr}}` (configured, not probed)                       |
| POST   | `/v1/approval-session`  | `{pairingCode, channel:"web"\|"cli"}`  | 201 `{approvalSecret, principal, expiresAt}`; 403 wrong code; 429 locked                   |
| GET    | `/v1/settings`          |                                        | `{settings, tokenLocation}`                                                                |
| PUT    | `/v1/settings`          | full settings object, strict           | `{settings}`; 422 `local_only` for a remote provider or non loopback Mimir with local only on. A changed Mimir target stops runs on the old connection and resumes them on the new one |
| GET    | `/v1/export`            |                                        | `application/zip` with `sindri.db`, `settings.json`, `manifest.json`                       |
| GET    | `/v1/mimir/status`      |                                        | `{configured, url, tokenSecret, blocked, reachable, serverVersion, error}`                 |
| GET    | `/v1/github/status`     |                                        | `{enabled, configured, ghInstalled, localOnly}`: GitHub pull requests are on unless `settings.connectors.github.enabled` is false; `gh` is probed once |
| GET    | `/v1/feedback-graph/status` |                                    | `{configured, enabled, url, reachable, error}`; `reachable` is null when not configured, disabled or blocked ([feedback-graph.md](feedback-graph.md)) |

## Projects, intake, director, specs, knowledge

| Method | Path                          | Body or query                                      | Response                                                                                 |
| ------ | ----------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| POST   | `/v1/projects`                | `{name, repoPath}` (absolute existing directory)   | 201 `{project}`                                                                          |
| GET    | `/v1/projects`                |                                                    | `{projects}`                                                                             |
| GET    | `/v1/projects/:id`            |                                                    | `{project}`                                                                              |
| POST   | `/v1/projects/:id/bootstrap`  | `{}`                                               | `{result}` (indexed, unchanged, removed, skipped, secretsDropped, unsafeGitConfig?)      |
| GET    | `/v1/projects/:id/search`     | `?q=&limit=`                                       | `{hits}`                                                                                 |
| GET    | `/v1/projects/:id/feedback-graph` |                                                | `{link:{projectKey, source:"auto"\|"override"\|"none"}, lessons:[{id, title, rule, appliesWhen, paths, status, injectionDetected}], error}`; 404 unknown project ([feedback-graph.md](feedback-graph.md)) |
| PUT    | `/v1/projects/:id/feedback-graph` | `{projectKey: string\|null}` (`null` clears the override) | same as GET; 422 unless the key starts with a letter, digit or `_`, then only letters, digits, `_`, `.` or `-` (at most 200) |
| DELETE | `/v1/projects/:id/data`       | `{confirm:"<project name>", eraseEvidence?:true}`  | `{deleted:{projectId, evidenceErased?}}`; 422 wrong confirm; 409 task evidence without `eraseEvidence` |
| POST   | `/v1/intakes`                 | `{projectId, title, body, workKind?, notes?, skillIds?, research?}` (see "Work kinds") | 201 `{intake}`; 422 unknown skill ids, `research` on a non-research kind, or research with no source |
| POST   | `/v1/intakes/import`          | `{projectId?, url, workKind?, notes?, skillIds?, research?}` (`projectId` may be left out for a GitHub pull request, see "PR reviews") | 201 `{intake}`, or 200 with the existing intake when the ticket was already imported (changed work options are stored while no spec exists); 409 `already_imported` with `details.intakeId` when they change after a spec was drafted; 503 `local_only`; 422 `no_connector` |
| GET    | `/v1/intakes`                 | `?projectId=`                                      | `{intakes}`                                                                              |
| GET    | `/v1/intakes/:id`             |                                                    | `{intake, comments}`                                                                     |
| POST   | `/v1/director/draft`          | `{projectId, intakeId?, request}`                  | 201 `{spec, meta, context[], analysis}`                                                  |
| GET    | `/v1/specs`                   | `?projectId=`                                      | `{specs}` (all versions)                                                                 |
| GET    | `/v1/specs/diff`              | `?from=&to=`                                       | `{diff}`                                                                                 |
| GET    | `/v1/specs/:id`               |                                                    | `{spec, meta, lineage[]}`                                                                |
| GET    | `/v1/specs/:id/questions`     |                                                    | `{questions}` (blocking only)                                                            |
| POST   | `/v1/specs/:id/answer`        | `{questionId, answer, author?}`                    | 201 `{spec, meta}` (a new version; not a revision for Jarl). `author` is accepted and ignored: the answer is stored as given by `user` |
| GET    | `/v1/specs/:id/render`        |                                                    | `{markdown}`                                                                             |
| POST   | `/v1/specs/:id/submit`        | `{}`                                               | `{spec}`; 409 `invalid_state` when the spec has no acceptance criteria                   |
| POST   | `/v1/specs/:id/approve`       | `{}` + `X-Sindri-Approval`                         | `{spec}` (approver is the approval session's principal, or `jarl#<grantId>`); 409 while blocking questions remain or the spec has no acceptance criteria |
| POST   | `/v1/specs/:id/revise`        | `{title?, body?}`                                  | 201 `{spec, meta}`. Jarl cannot approve any version of a revised spec                    |
| GET    | `/v1/knowledge`               | `?projectId=&q=`                                   | `{entries}` (each with `sources`)                                                        |
| POST   | `/v1/knowledge`               | `{projectId, claim, sourceRefs (>=1), confidence}` | 201 `{entry}`                                                                            |
| POST   | `/v1/knowledge/:id/retract`   | `{reason}`                                         | `{entry}`; 409 if already retracted. Accepted Steward guidance also needs `X-Sindri-Approval` (403 `approval_required`) |
| POST   | `/v1/knowledge/:id/supersede` | `{claim, sourceRefs, confidence}`                  | 201 `{entry}`; 409 if the entry is not valid. Accepted Steward guidance also needs `X-Sindri-Approval`, and its replacement is ordinary knowledge, not guidance |
| GET    | `/v1/knowledge/:id/history`   |                                                    | `{history}`                                                                              |
| GET    | `/v1/skills`                  |                                                    | `{skills:[{id, name, description, sourcePath, digest, bytes, importedAt, updatedAt, changedOnDisk, missingOnDisk}]}` |
| POST   | `/v1/skills`                  | `{path}` (absolute folder)                         | 201 `{imported:[skill], skipped:[{path, reason}]}`; imports `<path>/SKILL.md`, or each direct child folder with one. `reason`: `symlink_escapes`, `too_large` (over 64 KB), `not_a_file`, `unreadable`. 422 relative path or no SKILL.md; 404 missing folder |
| GET    | `/v1/skills/:id`              |                                                    | `{skill}` with `content`, `changedOnDisk`, `missingOnDisk`                               |
| POST   | `/v1/skills/:id/reimport`     | `{}`                                               | `{skill}`; 422 when the file can no longer be read                                       |
| DELETE | `/v1/skills/:id`              |                                                    | `{deleted}`; also removed from every project's default skills                            |
| GET    | `/v1/projects/:id/guidance`   |                                                    | `{guidance:{projectId, notes, defaultSkillIds, updatedAt}}`                              |
| PUT    | `/v1/projects/:id/guidance`   | `{notes (at most 16 KB), defaultSkillIds}`         | `{guidance}`; 422 unknown skill ids                                                      |

## Plans and harnesses

| Method | Path                           | Body or query                                                   | Response                                                    |
| ------ | ------------------------------ | --------------------------------------------------------------- | ----------------------------------------------------------- |
| POST   | `/v1/plans/propose`            | `{specId}` (an approved spec)                                   | 201 `{plan, versions, harnessSource}`                       |
| GET    | `/v1/plans`                    | `?projectId=` or `?specId=`                                     | `{plans}`                                                   |
| GET    | `/v1/plans/:id`                |                                                                 | `{plan, versions}`. A plan may carry `needsPerson: {reasons: string[]}`: Jarl and delegated approvals leave it to a person |
| GET    | `/v1/plans/:id/versions`       |                                                                 | `{versions}`                                                |
| GET    | `/v1/plans/:id/dry-run`        |                                                                 | `{dryRun}`                                                  |
| POST   | `/v1/plans/:id/submit`         | `{}`                                                            | `{plan}`                                                    |
| POST   | `/v1/plans/:id/approve`        | `{acknowledgeUntrusted?}` + `X-Sindri-Approval`                 | `{plan}`; 409 `untrusted_unacknowledged` for a plan built from flagged instructions without the acknowledgement, and always for a delegated approval of a flagged plan or one with `needsPerson`, 409 when its spec version has been replaced |
| POST   | `/v1/plans/:id/revise`         | `{tasks:[PlanTask]}`                                            | 201 `{plan, versions}`. Jarl cannot approve any version of a revised plan |
| GET    | `/v1/harnesses`                |                                                                 | `{source, harnesses}` (`fake` fixtures unless Brokkr is enabled) |
| GET    | `/v1/harnesses/repo-signals`   | `?projectId=`                                                   | `{source, signals}`                                         |
| GET    | `/v1/harnesses/:name`          |                                                                 | `{source, name, versions}`                                  |
| POST   | `/v1/harnesses/explain`        | `{projectId?, task, profile? \| harnesses?}`                    | `{source, selection, explanation}`                          |
| POST   | `/v1/harnesses/install`        |                                                                 | 501 `not_supported` (Brokkr)                                |
| POST   | `/v1/harnesses/:name/pin`      |                                                                 | 501 `not_supported` (Brokkr)                                |
| POST   | `/v1/harnesses/:name/verify`   |                                                                 | 501 `not_supported` (Brokkr)                                |

## Executions, reviews, deliveries

Executions need a configured Mimir (503 `mimir_unavailable` or `local_only` otherwise).

| Method | Path                                             | Body or query                                                     | Response                                                                 |
| ------ | ------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| POST   | `/v1/executions`                                 | `{planId}` (an approved plan)                                     | 201 execution view: `{execution, tasks, approvals, artifacts, plan, links, gates, running}`. A plan version that already has an open execution returns that one, also for concurrent requests. An execution of the same plan lineage that is `replan_requested` is cancelled first (see below) |
| GET    | `/v1/executions`                                 | `?projectId=`                                                     | `{executions}`                                                           |
| GET    | `/v1/executions/:id`                             |                                                                   | execution view (as above)                                                |
| GET    | `/v1/executions/:id/events`                      | `?follow=1&after=`; `Last-Event-ID`                               | `text/event-stream` of stored notices (read only)                        |
| GET    | `/v1/changes`                                    |                                                                   | `text/event-stream`: `changed {version}` on connect and after any write, so open pages refresh (no record data; read only) |
| POST   | `/v1/executions/:id/approvals/:approvalId`       | `{decision:"approved"\|"rejected", reason?}`                      | `{approval, execution}` (relayed to Mimir; a human decision)             |
| POST   | `/v1/executions/:id/escalations/:planTaskId`     | `{decision:"retry"\|"skip"\|"replan"\|"abort", reason}`           | execution view; 409 `invalid_state` once the execution has finished      |
| POST   | `/v1/executions/:id/cancel`                      | `{reason?}`                                                       | execution view with `execution.status: "cancelled"`; 409 `invalid_state` when the execution has already finished; 404 unknown id |
| POST   | `/v1/executions/:id/assess`                      | `{}`                                                              | `{gates}`                                                                |
| POST   | `/v1/executions/:id/pr`                          | `{}` + `X-Sindri-Approval`                                        | `{pr}`; 409 `invalid_state` until every task's quality gate passed; 409 `not_exportable` for a research delivery |
| POST   | `/v1/executions/:id/accept`                      | `{reason?}` + `X-Sindri-Approval`                                 | `{report}` with `research.decision`; research deliveries only. 409 `invalid_state` until every gate passed or for a code change; 409 `already_decided` (`details.decision`: the decision that won) when decided, also by a concurrent request |
| POST   | `/v1/executions/:id/reject`                      | `{reason}` + `X-Sindri-Approval`                                  | `{report}` with `research.decision`; 409 `already_decided` or, for a code change, `invalid_state` |
| GET    | `/v1/executions/:id/review`                      |                                                                   | `{review}`: the PR review part of the report with `draft` and `posted` (see "PR reviews"); 409 for other kinds or before it is verified |
| PUT    | `/v1/executions/:id/review`                      | `{verdict?, summary?, findings?:[{id, included, message?, suggestion?: string\|null}]}` | `{review}` with a new `draft` version (bearer token only); 422 unknown finding ids; 409 `already_posted`, or `post_in_progress` while the review is being posted |
| GET    | `/v1/executions/:id/review/preview`              |                                                                   | `{draftVersion, pr, payload, leakCheck, gatesPassed, posted, canPost, blockers}`; `payload` is exactly what would be sent to GitHub (not display sanitized: render it as text). No side effects |
| POST   | `/v1/executions/:id/review/post`                 | `{}` + `X-Sindri-Approval`                                        | `{posted, review}`; 409 `already_posted` (`details.htmlUrl`), `post_in_progress`, `gates_not_passed`, `pr_head_moved` (`details.reviewedSha`, `currentSha`); 422 `post_blocked` (`details: {rule, findingId, field}`); 503 `local_only`; 502 `github_error` |
| POST   | `/v1/executions/:id/follow-up`                   | `{question}` (at most 8000 characters)                            | 201 `{intake}`: a research intake whose title and body are the question, with `linkedExecutionId` and the earlier sources and skills. Its plan loads the earlier document from the linked delivery as `work.research.context: {executionId, document}` (secrets redacted, at most 24,000 characters, then `[earlier document truncated]`), which the brief shows under "Earlier document (context)", apart from the question |
| GET    | `/v1/reviews`                                    | `?projectId=`                                                     | `{deliveryService, approvals, escalations, budgetAlerts, gateFailures, findings}`; `escalations` lists open executions only |
| GET    | `/v1/deliveries`                                 | `?projectId=`                                                     | `{deliveries}`: execution rows with `executionId`, `workKind` (`change`, `research`, `pr_review`) and `work: {title, decision: "accepted"\|"rejected"\|null, posted, postedUrl, verdict, prUrl, gatePassed: true\|false\|null}`, read from stored rows only (no Mimir call). `title` is the research question's first line, the PR title, or the spec title; `decision` is research only; `posted`, `postedUrl`, `verdict` (the draft's, `comment` until edited) and `prUrl` are PR reviews only (`false`/`null` otherwise); `gatePassed` is true when every plan task's latest gate evaluation passed, false when one failed, null until all are evaluated |
| GET    | `/v1/deliveries/:id`                             | `:id` is the execution id                                         | `{report, prDescription, deliveryService}`; 409 while running            |
| GET    | `/v1/deliveries/:id/trace`                       |                                                                   | `{trace}`: ticket, spec version, plan version, mission, tasks with events and artifacts |
| GET    | `/v1/deliveries/:id/local`                       |                                                                   | `{result}`: `null`, or `{baseSha, resultCommit, patch, repoPath, apply, undo}` from Mimir's local delivery. `patch` is not display sanitized; 502 `mimir_error` when the stored result is unreadable |
| POST   | `/v1/deliveries/:id/rework`                      | `{feedback}` (1 to 20000 characters)                              | 201 `{rework, spec, meta}`: a draft spec tied to the delivery's verified result commits. 409 `invalid_state` when the delivery has no result commit, or while an earlier rework spec is unapproved (`details: {reworkId, specId, specLineageId}`). 500 with `details: {specId, specLineageId}` when the spec was drafted but its link could not be saved: do not approve that spec |
| GET    | `/v1/deliveries/:id/reworks`                     |                                                                   | `{reworks}`: each `{id, projectId, sourceExecutionId, specLineageId, baseCommits, feedback, createdAt, specs:[{id, version, status, title}]}` |

Intake responses omit the raw snapshot and add a sanitized `display` view. Settings hold secret names only, never values.

### Work kinds

An intake's `workKind` is `change` (the default, and every intake written before work kinds), `research` or `pr_review`. The Director never changes it: when it classifies a change request as an investigation, the spec `meta` carries `suggestedWorkKind: "research"` for the operator to act on.

* `notes` (at most 8 KB) and `skillIds` (at most 20 library skills) apply to every kind.
* `research` (research only): `{sources?: {code?, feedbackGraph?, web?}, factCheck?}`. Unset fields default to code and lessons on, web off, fact-check on. At least one source must be on.
* A research plan is one `investigator` task `research` (a read-only document task, with web access only when `web` is on), followed by a `reviewer` task `fact-check` unless `factCheck` is off.
* A PR review plan is one `reviewer` task `pr-review`, plus a `security` task `security-review` when a changed path touches authentication, sessions, tokens, secrets, permissions or other security words. Both are read-only document tasks without network. A `pr_review` intake comes only from a GitHub pull request URL (a manual one is 422).
* Plans carry `work: {kind, research?, prReview?}` and `guidance`, the operator guidance every brief gets: the project's default skills plus the request's own (each with its sha256), the project notes and the request notes. The rendered block is at most 48 KB; a skill that does not fit is listed as omitted, never cut.

### Research deliveries

A research task writes `.mimir/artifacts/research.md` (sections Answer, Findings, Open questions, Sources) and `sources.json` (`[{id, kind: file|url|lesson, ref, title?}]`). There is no Brokkr verification. The research gates read only the artifacts Mimir recorded:

* `research-document`: the document exists with the four sections;
* `research-sources`: `sources.json` parses, with unique ids, and lists at least one source (`no_sources`);
* `research-citations`: the document cites at least once (`no_citations`) and every citation resolves to a source. Source-list sections (`Sources`, `References`, `Bibliography`, `Citations`, `Works cited`, at any heading level, up to the next heading of that level or higher) are not searched for citations. A citation is `[1]`, `[1, 2]` or a run such as `[1][3]`, outside code, not right after a word character, `]` or `)` (so `items[0]` is not one), and not a `[n](url)` link. Ranges such as `[1-3]` fail with `citation_range_unsupported`;
* `research-file-sources`: each `path:line` or `path:start-end` exists at the task's base commit, with the range inside the file (`file_not_found`, `line_range_invalid`). When the file cannot be checked the reason is `file_unverifiable:<id>:<why>`, where `<why>` is `no_base_commit`, `repo_unavailable`, `commit_invalid`, `commit_unresolvable` or `git_failed`;
* `research-source-policy`: URLs are http(s) and only with web on; lesson sources only with lessons on, and only the lessons the task was given; file sources only with code on.

The delivery report (`GET /v1/deliveries/:id`) then has `workKind: "research"`, an empty `summary`, `guidance` (skill names and digests, both notes and their digests) and `research`: `{question, sourcesAllowed, planTaskId, document: {markdown, artifactId, taskId} | null, sources: [{id, kind, ref, title?, private?}], sourcesArtifactId, containsPrivateSources, gate: {passed, failures}, factCheck: {planTaskId, verdict, findings, reviewArtifactId, gatePassed} | null, decision: {decision, actor, reason, decidedAt} | null}`. Lesson sources are `private: true`. A research delivery ends with accept or reject, never a PR.

The report reads each task's artifacts from its whole lineage (its Mimir task, then the repair tasks the gates created), latest file first, as the gates do; `document.taskId` and the PR review's `reviews[].taskId` name the Mimir task whose file was read. A repair task keeps the mode of the task it repairs (a read-only document task stays one) and carries the original brief after the gate failures. When the stored plan cannot give that brief (it no longer validates as a plan), the gate escalates to a human with `repair_contract_unavailable` instead of creating the repair. A fact-check reads its research task's files from Mimir's input folder for that task (`.mimir/inputs/<slug of its title>/`); a revision of a research plan cannot rename or remove the investigator task.

### PR reviews

**Import.** `POST /v1/intakes/import` with `https://github.com/<owner>/<repo>/pull/<n>` (other hosts and paths are refused) reads the PR with the operator's own `gh` (`gh pr view --json ...`, and the changed files from `gh api repos/<o>/<r>/pulls/<n>/files --paginate`, since `gh pr view` lists only 100; hardened environment, timeout and size cap; Sindri stores no GitHub token). GitHub lists at most 3000 changed files: the rest are counted as `filesOmitted` in the plan, and the brief says so. The intake is `source: "github"`, `workKind: "pr_review"` (another `workKind` is 422), and its view has `pullRequest: {owner, repo, number, url, author, state, baseRef, baseSha, headRef, headSha, isCrossRepository, additions, deletions, changedFiles}`. Title and body are untrusted: capped, secrets redacted, shown only as display text. Without `projectId`, the one registered project whose `git remote -v` (read under the hardened git config) lists that repository is used; none or several answer 422 `project_required` with `details: {repo, candidates:[{id, name}]}`. Importing the same URL again refreshes the stored PR (new head, title, files) and answers 200. Refused in local-only mode (503 `local_only`) and when `settings.connectors.github.enabled` is false (422 `no_connector`).

**Run.** The plan pins `work.prReview` (owner, repo, number, title, body, base and head SHAs, changed paths). `POST /v1/executions` runs exactly the approved plan's PR facts and text. When the intake was re-imported with a new head since, it answers 409 `pr_changed_since_plan` (`details: {planHead, currentHead}`): propose and approve a new plan from the spec, which picks up the new head. Otherwise it prepares Sindri's own clone `<dataDir>/review-mirrors/<projectId>` (`git clone --no-checkout --filter=blob:none https://github.com/<owner>/<repo>.git`, then the base and head commits, falling back to `refs/pull/<n>/head`; credentials come from `gh auth git-credential`), registers it once as the Mimir project `review: <owner>/<repo>` (hidden in Sindri's `review_mirrors` table, with the execution profile of the project it mirrors) and starts the mission at the head commit. The mirror's own git config uses only `gh auth git-credential` for github.com (inherited helpers reset), so later blob fetches of the partial clone work for private repositories; hooks, fsmonitor and submodules are off. Before the run starts, Sindri itself fetches both sides of every changed file (`git diff base...head`) and every file at the head (the checkout), then checks without fetching that none is missing (502 `mirror_failed`, `blobs_missing` otherwise). So a reviewer can read every changed file on both sides and every file at the head; unchanged files at the base may be unavailable offline. Each PR's commits are kept under `refs/sindri/pr/<n>/`; refs of PRs fetched over 30 days ago, or beyond the 20 most recent, are deleted on the next fetch. Nothing is written to the operator's checkout. 502 `mirror_failed` (`details.reason`: `clone_failed`, `fetch_failed`, `commit_missing`, `blobs_missing`, `invalid_pr`, `no_data_dir`), 503 `local_only`. The brief holds the PR text as untrusted data, the operator guidance as trusted input, and no operator lessons.

**Output.** Each reviewer writes `.mimir/artifacts/review.json` and `review.md`. `review.json` extends the code-review file: `{verdict: "comment"|"approve"|"request_changes", summary, findings: [{id, severity: critical|major|minor|nit|info, category?, file?, line?, endLine?, side?: "RIGHT"|"LEFT", message, suggestion?}], acceptance: [], decisions: []}`; an older review file still parses (`blocking` reads as critical). Gates (recorded artifacts only, no Brokkr): `pr-review-schema` (`review_missing`, `not_json`, `schema:<path>`, `summary_missing`, `finding_ids_not_unique`) and `pr-review-markdown` (`markdown_missing`, `markdown_empty`).

**Report.** `GET /v1/deliveries/:id` has `workKind: "pr_review"`, an empty `summary`, `guidance` and `review`: `{pr: {owner, repo, number, url, title, baseSha, headSha, mergeBaseSha}, planTaskId, verdict, summary, markdown, reviewArtifactId, markdownArtifactId, findings, reviews: [{planTaskId, role, verdict, summary, markdown, gatePassed, taskId}], gatePassed, gateFailures, hunksAvailable, draft, posted}`. Each finding is `{id, planTaskId, severity, category?, file?, line?, endLine?, side, message, suggestion?, placement: "inline"|"general", placementNote?, included}`: `inline` when its whole line range sits inside one changed hunk of `git diff --unified=0 base...head` (read in the mirror: the change since the merge base, as GitHub shows it, so LEFT-side lines are merge-base lines; `mergeBaseSha` is null when the diff could not be read) on its side, otherwise `general` with the reason (no line, outside the changed lines, file not in the PR, diff unreadable). No finding is dropped. A finding without an `id` gets `f-<10 hex>`, a hash of its task, file, line, side and message, so ids (and the draft edits keyed on them) survive reordering; repeats get `-2`, `-3`. Findings of the security reviewer have ids `security-review.<id>`.

**Draft.** `draft` is what gets posted: `{version, verdict, summary, findings, editedBy, editedAt}`. Version 0 is the agent's summary and findings with verdict `comment`. `PUT /v1/executions/:id/review` stores the next version (the agent's review stays as recorded); `suggestion: null` clears a suggestion.

**Post.** `POST /v1/executions/:id/review/post` (approval secret) checks, in order: not posted yet (409 `already_posted` with the URL; a second request while one is posting is 409 `post_in_progress`), every reviewer gate passed (409 `gates_not_passed`), the leak check (422 `post_blocked`), local-only off, and the PR head unchanged (`gh pr view`; 409 `pr_head_moved`: re-import and run the review again). It then sends `gh api -X POST repos/<o>/<r>/pulls/<n>/reviews --input -` with `{commit_id: headSha, event: COMMENT|APPROVE|REQUEST_CHANGES, body, comments}` on stdin: `body` is the summary followed by the included general findings, `comments` the included inline findings (`path`, `line`, `side`, and `start_line`/`start_side` for a range). The body ends with a hidden marker `<!-- viking-review:<executionId>:<payload sha256, first 16> -->` (shown in the preview; not part of the leak check). Before posting, and again when the POST fails or times out, the PR's reviews are listed (`gh api .../reviews --paginate`, GET): a review carrying this execution's marker is recorded instead of posting again. Every POST is first recorded in `review_post_attempts` (draft version, payload hash). The posted review (`reviewId`, `htmlUrl`, `draftVersion`, `commitId`, `payloadSha256` of the payload without the marker, `actor`, `recovered`) is stored once per execution in `review_posts`. A review found by its marker is recorded with the attempt whose hash its marker carries (so with the draft version that was really sent); one that matches no attempt is recorded with `draftVersion: null`, the marker's hash and `recovered: true`. Draft edits are refused (409 `post_in_progress`) while a post runs. The leak check refuses any posted text that names private local tooling (its name, its tool prefixes or its local port), cites a `lesson:<id>`, or matches the secret scanners; `details` name the `rule` (`private_tooling`, `lesson_reference`, `secret:<pattern>`), the `findingId` (null for the summary) and the `field`. Excluding or rewording the finding clears it.

### How a run ends

An execution is final in `verified_pending_review`, `cancelled` or `failed`.

* `failed`: Mimir ended the mission as failed (`mission.failed`). Nothing more can be decided on it.
* `cancelled`: an escalation was answered with `abort`, the mission was cancelled in Mimir, or the run was cancelled through `POST /v1/executions/:id/cancel`. That route works in every open status (running, awaiting a human, blocked, replan requested). It cancels the Mimir mission (a mission that has already ended counts as stopped), closes open inbox items, marks pending approvals `expired`, and stores an `execution_cancelled` event with the actor and reason. The bearer token is enough, as for `abort`.
* `replan_requested` is not final. The run continues when a revised plan of the same plan lineage (`POST /v1/plans/:id/revise`, then approve) is executed: `POST /v1/executions` for that plan cancels the old mission and closes the old execution as `cancelled`, with the reason `superseded by revised plan <id> (version <n>)` in its `execution_cancelled` event. A plan proposed anew for the spec is a different lineage and leaves the old run open; cancel that one explicitly.

## Delivery knowledge proposals

* `GET /v1/deliveries/:id/proposals`: list evidence-backed proposals from every report of this execution.
* `POST /v1/deliveries/:id/proposals`: generate proposals from the latest completed delivery. Requires the approval factor.
* `POST /v1/deliveries/:id/proposals/:proposalId/decision`: accept/reject with the approval factor.

## Steward

The steward's decision log, modes, notes and guidance ([steward.md](steward.md)). A `Decision` is
`{id, projectId, type, subject:{kind, id, label}, inputs:[{kind, ref, summary}], recommendation:{value, detail?}, reasoning, confidence, mode, status, outcome, reversible, notes, createdAt, decidedAt, appliedValue, error}`.

| Method | Path                                     | Body or query                                                       | Response                                                                                   |
| ------ | ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| GET    | `/v1/steward/status`                     |                                                                     | `{running, types:[{type, mode, autoAllowed, stats}], feedbackGraph}`                        |
| PUT    | `/v1/steward/modes`                      | `{type, mode:"off"\|"recommend"\|"auto"}` + `X-Sindri-Approval`     | `{types}`; 422 `validation_failed` for `auto` on `spec.approve` or `plan.approve`          |
| POST   | `/v1/steward/pause`                      | `{}`                                                                | status (as `GET /v1/steward/status`)                                                       |
| POST   | `/v1/steward/resume`                     | `{}`                                                                | status                                                                                     |
| GET    | `/v1/steward/decisions`                  | `?projectId=&type=&status=&limit=&before=` (`before`: a decision id or ISO time) | `{decisions}`, newest first (limit default 50, at most 500)                     |
| GET    | `/v1/steward/decisions/:id`              |                                                                     | `{decision}` with `history:[{action, actor, detail, createdAt}]`                            |
| POST   | `/v1/steward/decisions/:id/accept`       | `{value?}` (an edited value makes it `changed`)                     | `{decision}`; performs the value. `spec.approve`/`plan.approve` need `X-Sindri-Approval`. 409 when not pending or no recommendation yet; 422 for a value outside the type's values |
| POST   | `/v1/steward/decisions/:id/reject`       | `{reason?}`                                                         | `{decision}`; 409 when not pending                                                          |
| POST   | `/v1/steward/decisions/:id/rollback`     | `{reason}`                                                          | `{decision}` (`rolled_back`); 409 `invalid_state` when not applied, not reversible, or the subject moved on (for example a later spec version was approved or planned) |
| POST   | `/v1/steward/decisions/:id/notes`        | `{text}`                                                            | `{decision}`                                                                                |
| GET    | `/v1/steward/notes`                      | `?projectId=` (that project's notes and the global ones; without it, all) | `{notes}`, newest first                                                              |
| POST   | `/v1/steward/notes`                      | `{projectId: string\|null, text}` (`null` is a global note)         | 201 `{note}`; 404 unknown project                                                          |
| GET    | `/v1/steward/guidance`                   | `?projectId=`                                                       | `{guidance:[{id, projectId, type, rule, decisionIds, status, entryId, decidedBy, decidedAt, reason, createdAt}]}` |
| POST   | `/v1/steward/guidance/:id/decision`      | `{decision:"accepted"\|"rejected", reason?}` + `X-Sindri-Approval`  | `{guidance}`; accepting records task evidence and a knowledge entry; 409 when already decided |

## Jarl

Jobs, messages and grants ([jarl.md](jarl.md)). The bearer token is enough for everything except
creating a grant. `POST`, `PUT` and `DELETE` need an `Idempotency-Key`.

| Method | Path                          | Body or query                                                                 | Response                                                                                     |
| ------ | ----------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| POST   | `/v1/jarl/messages`           | `{message (1 to 8000 characters), jobId?, projectId?, projectPath?, source?, needId?}`. `needId` (up to 1000 characters) names an open need of `jobId` (422 without `jobId`); the message is then the bare answer to that need | `{done, messageSeq, reply, job, cursor}`. `job` is the new job when the message started one. Pass `cursor` to updates to read what follows the reply. `done: false` when reading the message outlasts the wait: the reply then arrives in updates. 503 `busy` when 20 messages of the project, or 50 in all, wait to be read, and 503 `invalid_state` while the project's data is being deleted: nothing was stored, and the same `Idempotency-Key` can be sent again |
| GET    | `/v1/jarl/jobs`               | `?projectId=&open=1&limit=`                                                   | `{jobs}`, newest first                                                                       |
| GET    | `/v1/jarl/jobs/:id`           |                                                                               | `{job, messages, events}`, with the whole history, oldest first. A reply in `messages` carries `replyTo`, the `seq` of the message it answers. 404 unknown id |
| GET    | `/v1/jarl/updates`            | `?jobId=&after=&waitSeconds=` (0 to 50)                                       | `{cursor, jobs, messages, events}`; returns early when something new lands. Pass `cursor` back as `after`. With `jobId`, a message that became the job's when it was read carries `position`, its place in the job's conversation. A reply carries `replyTo`, the `seq` of the message it answers |
| POST   | `/v1/jarl/jobs/:id/stop`      | `{}`                                                                          | `{job}`; stops its run too. 409 `invalid_state` once delivered or failed                     |
| GET    | `/v1/jarl/grants`             |                                                                               | `{grants:[{projectId, projectName, grant (the active one or null), limits:{maxOpenJobs, maxJobsPerDay}, openJobs, jobsToday}]}`, one per registered project |
| PUT    | `/v1/jarl/grants/:projectId`  | `{}` + `X-Sindri-Approval` (an operator's; a delegated one is refused)        | `{grant}`; replaces an active grant                                                          |
| DELETE | `/v1/jarl/grants/:projectId`  |                                                                               | `{grant}`, null when there was none. No approval needed                                      |

A `Job` is `{id, projectId, projectName, title, request, status, phase, links:{intakeId, specId, planId, executionId}, needs, summary, createdAt, updatedAt, finishedAt}`.

* `status`: `working`, `needs_you`, `delivered`, `stopped`, `failed`.
* `phase`: `draft`, `questions`, `spec_approval`, `plan`, `plan_approval`, `run`, `done`.
* `needs[]`: `{id, kind, text, recommendation, answerIn, href}`. `kind` is `question`, `escalation`, `spec_approval`, `plan_approval`, `agent_permission`, `budget` or `problem`. `answerIn: "ui"` means a message cannot settle it. `href` is a Heimdall path. Reply texts carry no links or paths.

## Guide

The read-only Guide answers an operator's question from the factory docs (`BuildServerOptions.docs`, a `DocsSource`; without it the answer says the docs are not installed) and a redacted snapshot of the factory state: per project, counts by status of specs, plans, runs and deliveries, waiting approval requests, pending steward decisions, open escalations and budget blocks, with titles only. Ticket titles and labels go to the provider in data blocks, with injected instructions removed. It has no tools and calls no mutating service; links point at the screen where the operator acts.

| Method | Path            | Body or query                                                                                                   | Response                                                                                                                                                       |
| ------ | --------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/guide/ask` | `{question (1-2000 chars), context?:{app:"sindri"\|"heimdall"\|"mimir"\|"skidbladnir", screen?, projectId?}}`; no `Idempotency-Key`; optional `X-Guide-Client` (1-128 chars of `A-Za-z0-9_-`) gives each client behind a shared token its own rate-limit bucket | `{answer (markdown), links:[{label, href}], sources}`. `href` is a Sindri web hash route (`#/reviews?project=…&execution=…`), only to real views and ids in the snapshot; `sources` are `docs:<slug>`, `glossary:<term>`, `state`. 422 `validation_failed` (bad body or `X-Guide-Client`; neither counts against the limit); 429 `rate_limited` (30 per minute per token and `X-Guide-Client`, with `Retry-After`); 503 `provider_unavailable` / `provider_error` |

Web app routes `GET /` and `GET /*` are public when started with `sindri start`; static responses
set nosniff, and unmatched `/v1/*` requests remain API errors.

### Project design decisions

`GET /v1/projects/:id/decision-log` returns the project's chronological design decisions
and Markdown (`entries`, `markdown`). Entries carry a stable ID, choice, rationale, source,
proposer, status and history. A non-null `exportBlockedReason` identifies private references in the title, statement or rationale that keep it out of project patches. A private source alone is allowed. Existing architecture decisions appear on first read.
`GET /v1/projects/:id/decision-log.md` downloads the same private journal.

`POST /v1/projects/:id/decision-log` proposes a choice with `title`, `decision`, `rationale`
and `source`. Set `supersedesId` to propose a replacement for an accepted choice. The
Director also proposes material choices while drafting a spec, citing the context it used.
`POST /v1/projects/:id/decision-log/:entryId/decision` takes `decision` (`accepted` or
`rejected`) and requires the operator's approval factor. Acceptance makes the choice available
to future specifications and task plans. Accepting a replacement also supersedes its predecessor. Requests use the
normal bearer token and mutation idempotency key. Deleting a project erases its journal.

A code-change mission waits at its first writable task's verification boundary. Sindri pins the
public decision entries approved through the request timestamp, including choices accepted after
dispatch. Later approvals appear in the next eligible mission. Retries reuse the same snapshot.
Read-only research and review missions do not request a pin.
