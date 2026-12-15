# Jarl

Jarl takes a request in plain words, from Claude Code, Codex or Heimdall, and moves it through the
factory: intake, spec, questions, approvals, plan, run, delivery. It asks you when it needs an
answer. It stops at a verified delivery and never applies the patch, opens a pull request or posts a
review.

Jarl runs inside the Sindri server, so a job continues after you close the client that started it and
resumes after a restart. The code is `packages/jarl`, with `apps/server/src/routes/jarl.ts` and
`apps/server/src/jarl-world.ts`. The routes are in [api.md](api.md#jarl).

## Set up

The factory must be running. Add the MCP server to the clients you use:

```sh
claude mcp add --scope user jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
codex mcp add jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
```

The `viking` command is inside the companion app, at `Contents/Resources/viking`. Nothing puts it on
your `PATH`. The lines above assume the app is in `/Applications`; if you keep it elsewhere, use that
copy's path. A source build has it at `manager/target/release/viking`.

`viking mcp` runs the MCP server from the active release, so the entry keeps working after an update.
Start a new client session after adding it.

`codex exec` runs without asking, so it refuses MCP calls that are not approved in advance. To let it
use Jarl, approve the two tools:

```sh
codex exec \
  -c 'mcp_servers.jarl.tools.tell_jarl.approval_mode="approve"' \
  -c 'mcp_servers.jarl.tools.jarl_updates.approval_mode="approve"' \
  "tell jarl to ..."
```

| Tool           | Arguments                             | Does                                                                  |
| -------------- | ------------------------------------- | --------------------------------------------------------------------- |
| `tell_jarl`    | `message`, `job_id?`, `project?`      | starts a job, answers a question, asks for status or stops a job       |
| `jarl_updates` | `job_id?`, `after?`, `wait_seconds?`  | reads what is new; can wait up to 50 seconds. Changes nothing          |

`project` is a registered project's name or id. Without it, Jarl uses the registered repository that
contains the client's working directory. If that does not settle it, Jarl asks.

There is no tool that approves, grants or changes a limit.

When Sindri refuses a call with a reason, such as an unknown `job_id`, the tool returns Sindri's own words
without an HTTP status.

From a source checkout without the manager, register the script itself and name the token file. With
the default data directory that is:

```sh
claude mcp add --scope user jarl -e SINDRI_TOKEN_FILE=<checkout>/work/local-factory/daily/sindri/auth-token -- node <checkout>/outputs/local-factory/jarl-mcp.mjs
```

**An MCP server cannot start a turn in its client.** When Jarl has a question, Claude or Codex shows
it the next time it checks, for example when you ask "any news from Jarl?". Heimdall shows it without
that step, on the Jarl page and in Notifications.

## What Jarl does alone, and what it asks

The first column needs an active grant for the project. These rules are checked in code; the model
that reads your message cannot change them.

| With a grant, Jarl                                                                          | Jarl asks you                                                   | Where you answer   |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------ |
| answers a spec question when the Steward is at least 0.6 confident                           | a blocking question below 0.6, or with no Steward recommendation | chat or Heimdall   |
| approves its own job's spec or plan when the Steward says `approve` at 0.7 or higher         | `hold`, lower confidence, or no Steward recommendation           | Heimdall or Sindri |
| retries a failed task once per job, when the Steward says `retry` at 0.6 or higher           | any later failure of that task, also in a newer run, and every skip, replan or abort | chat or Heimdall   |
|                                                                                             | approval of a spec or plan that someone revised                 | Heimdall or Sindri |
|                                                                                             | approval of a spec or plan flagged for suspicious text          | Heimdall or Sindri |
|                                                                                             | every blocking question of a flagged spec, and every failed task of a flagged plan | chat or Heimdall |
|                                                                                             | an agent's permission request                                   | Heimdall or Sindri |
|                                                                                             | a budget that ran out                                           | Heimdall or Mimir  |

Open questions that do not block the spec do not hold a job.

Jarl starts a plan once it is approved, with or without a grant.

A failed task's question names the task, Mimir's attempt count and the reason in plain words, for example
"none of its required checks ran". When Mimir allows no more attempts, it says "It cannot be retried" and
offers skip, replan or abort only.

After you choose replan, the job goes through three stages:

1. "Waiting for a revised plan." Jarl asks nothing until Sindri has the revision.
2. The job's plan link moves to the revised plan, and Jarl asks for an approval that only you can give.
3. Once you approve it, Jarl starts its run, unless Sindri already has one, and follows that run to
   delivery.

If that run cannot be started, Jarl tries again up to three times, then asks you. However long that
lasts, the job stays open, and "try again" starts the run, also after a restart. If you choose replan again on the new run, the job goes back to "Waiting for a
revised plan."

When an answer or retry Jarl made on its own fails, after the retries for a temporary fault or at once
when only you can settle it, Jarl hands the question to you.

**Without a grant** Jarl still drafts the spec, and plans and runs work you have approved. It asks you
every blocking question and every escalation, and waits at each approval with a link. Approve in the UI
and the job continues.

An approval can never be given in chat. A client could invent your "yes". Jarl replies that approvals
and grants are made in Heimdall, and budgets on Quality & approvals. Its replies hold no links or paths:
the MCP server and Heimdall add the link to the job.

When Jarl gives no recommendation it can act on, the job says why, after "Jarl cannot approve it:".

### When an approval is always yours

* **Someone revised it.** A spec or plan edited through the API or in Sindri (your own edits included,
  and changed budgets) needs your approval, and so does every later version of it. Answering a spec's
  questions does not count as a revision. A new plan made from an edited spec you approved is judged on
  its own.
* **It is flagged, or needs a person.** A spec or plan flagged for suspicious text needs you (see
  [security.md](security.md#human-approval-and-same-user-agents)). A plan also gets `needsPerson` when anything it was built from
  reads like instructions: the spec, task text, guidance notes, skills and context documents, each entry
  on its own, or a flagged spec in its lineage, also after you approved that spec. You approve such a plan
  as usual. Detection matches patterns: it can miss an instruction or flag harmless text.
* **The Steward says `hold`.** It does so without a model call, in every project, when the content is
  over 120,000 characters or cannot be read, contains instruction-like text or a possible secret, has
  hidden characters (any character Unicode says not to display, unless it is where its script or an emoji
  needs it), two or more invisible marks in a row, invisible marks inside a word written in ASCII (a direction mark before the punctuation that ends a word is fine), 30 or
  more combining marks in a row, or a web address that contains HTML codes, or whose host is percent-encoded, continues after a Chinese full stop, or is partly hidden by a space, line break or quote, has other characters or HTML codes that tools could read differently
  (fullwidth punctuation, common in Chinese and Japanese text, counts), or includes context images. Text
  that only looks like a secret, such as a placeholder key, counts too. When the content is too long and
  may also hold a secret, the reason given is that it is too long. In a granted project it also holds a plan with `needsPerson`.
* **An earlier version was not clearly approved.** Once the Steward says `hold` or is less than 0.7
  confident, or you reject it, roll it back or change it to `hold`, every later version of that spec or plan needs
  you. A new version does not buy a second opinion.
* **The advice drew on something nobody confirmed.** In a granted project, approval recommendations use
  only the spec or plan itself and the guidance you accepted with the pairing code. Steward notes, past
  decisions and lessons are left out. A recommendation made before the grant may have used them, so that
  approval can still come to you.

The Steward reads the whole spec or plan, with the project's guidance a plan carries. It sees a check only
by its id, not the commands your execution profile runs for it.

### What counts as a decision in chat

Stop, retry, skip, replan and abort need your own words; what the model understood is not enough.

* A plain yes ("yes", "ok", "go ahead") accepts the recommendation you were last shown, for a failed task
  and for a spec question. It counts only if the question and its recommendation are still the same.
  Otherwise Jarl records nothing and shows the current one: "That changed since you saw it, so nothing was
  recorded. Now: ...". If there is no recommendation, Jarl asks for your answer. "Thanks" or "please" alone is not a yes.
* A yes/no question ("Should exports be signed?") is answered yes or no as you wrote it. When "yes" could
  mean either the answer or agreement with a "no" recommendation, Jarl asks you to answer in words.
* A negation, refusal or condition anywhere in the sentence that names the action makes Jarl ask: "don't
  retry it", "I'd rather not stop", "skip it if it fails again". "n't" counts however it is typed: any one
  character between n and t, as in "don;t".
* A sentence starting with why, how, what, when, did or is is a question, and so is one with a question
  mark. Jarl asks instead of acting, except that a retry may be asked for ("can you retry it?").
* Only the sentences that name the action count: "Stop it. No, wait." still stops. "It doesn't work,
  retry" and "don't skip it, retry" both retry.
* In a job's conversation, an answer may mention other jobs. A decision (retry, skip, replan, abort) that
  names another job is refused; send it without the other id.
* If a message names a job id, Jarl acts only on that job. If the job does not exist, it says so and
  does nothing.
* A new request sent in a job's conversation starts a new job in that job's project.
* When Jarl cannot tell what a message in a job's conversation means, it asks, and lists only the open
  jobs of that job's project.

Jarl can also misread a message: "add a stop button" contains "stop", so it could stop a job if the model
takes it for a stop.

### If you work on the same request

Jarl continues only with the spec and plan it created, and later versions of them. It ignores others on the
same intake or spec, with these effects:

* **You start Jarl's plan yourself.** Jarl follows that run and does not start another.
* **You approve your own plan for the same spec.** Jarl makes no second plan, and does not approve or run
  one it already has. It asks you at once. Go on with your plan and stop the job. If you approve Jarl's
  plan as well, it runs too.
* **Jarl's draft fails, and you draft and approve your own spec for the same intake.** Jarl does not notice,
  so the work can be done twice. Stop the job.

## Granting

Open the Jarl page in Heimdall. Under **Jarl's approval power**, press **Turn on** for the project. It needs the approval pairing
code. A grant covers one project.

| Limit              | Value                     |
| ------------------ | ------------------------- |
| Lifetime           | 30 days, then grant again |
| Open jobs          | 3 per project             |
| New jobs           | 20 per project in any 24 hours |

Every action on this page needs Heimdall's operator controls unlocked. Revoke on the same page, without
the pairing code. It takes effect before Jarl's next
approval, because the grant is read again immediately before each one. It does not undo approvals
already given or stop a run that has started. Use **Stop job** on the job for that. A plan Jarl approved
stays approved, and anyone with the bearer token can run it again after you revoke.

## Watching

* Heimdall's Jarl page shows each job's steps, Jarl's reasons, the conversation and what it waits for.
  A message that belongs to no job, such as a status question, is not shown there; the client that sent it
  shows the reply.
* An answer box on the page answers exactly the question it sits under.
* Each recommendation Jarl accepted is also in the Steward's decision log (Autonomy).
* A spec or plan Jarl approved records `jarl#<grantId>` as its approver. Your own approvals record
  `local:<os user>/<web|cli>#<session>`.

A job is `working`, `needs_you`, `delivered`, `stopped` or `failed`. `failed` also covers a run you
cancelled outside Jarl. Heimdall shows `delivered` in green only when every plan task's latest gate result
passed, as "Delivered, gates failed" when one failed, and in a neutral colour otherwise.

A stopped job says "Stopped; its run is still being cancelled." only while its own run still runs, or while
a start was in flight when you stopped it; a run that start creates is cancelled too. A run you start
yourself after stopping the job is left alone. If the run finishes before the cancel reaches it, the job's
history says so and nothing is cancelled.

A temporary fault, such as a provider timeout, is retried up to three times; then the job asks you, and "try again" retries it. A step
only you can settle is not retried: Jarl asks at once. That covers another plan approved outside the job,
something already approved or answered by someone else, and a run or task that moved on. "Try again"
repeats the step. An
answer, submission or approval that goes through but changes nothing is not repeated: Jarl asks you.

When a step fails without giving a reason, Jarl names the step, for example "starting the run failed inside
Sindri, which gave no reason".

After a restart, a run whose checks were interrupted is checked again before Jarl reports it delivered.

`delivered` means the run finished, not that its checks passed. The summary names the tasks whose checks
failed, that were skipped or that did not run, or says that not every gate has been checked. Review the
result before you use it unless it says "all gates passed". When Mimir is not configured, or local-only
mode blocks it, no checks can run: the job is reported delivered with "not every gate has been checked". If the results cannot be read, Jarl treats
that as a temporary fault, as above.

## How it works

* One model call reads each message and returns an intent: start, answer, status, stop or clarify. Plain
  code checks it and carries it out, and refuses ids the model made up. Message text is untrusted data
  in a nonce-delimited block.
* Messages are read one at a time per project, so a slow model call also delays a stop you send in chat.
  **Stop job** in Heimdall does not wait. With 20 messages waiting for a project, or 50 in all, the next
  one is refused as `busy` and not stored; send it again in a minute.
* Reading a message gives up after 2 minutes. Jarl then replies that it took too long; nothing was
  changed.
* The request in the intake is your message as you sent it, with recognised secrets removed. Jarl does
  not add requirements.
* Judgment comes from the [Steward](steward.md). Jarl accepts its recommendations, and does not form
  its own. If the Steward is off or paused, or has no
  recommendation after 15 minutes, Jarl asks you.
* Steps go through the server's own routes, so the checks there still apply.
* Tables: `jarl_jobs`, `jarl_messages`, `jarl_events` (append-only) and `jarl_grants`. Deleting a
  project's data stops its open jobs first and waits for the drafts, plans and runs they are creating,
  which can mean waiting for a model call in flight. Then it removes their rows. Meanwhile Jarl starts no
  jobs there and refuses new messages for the project: "This project's data is being deleted, so Jarl
  takes no messages for it now." The deletion also works while Mimir
  is unreachable or not configured; a run that Mimir still has is then not cancelled there. After a failed
  deletion Jarl takes messages again; jobs it had already stopped stay stopped. A message being read
  when the purge lands gets the reply "The project's data was deleted while this message was being read,
  so nothing came of it." Repository paths are stored with their
  real letter case. A message that matched no project is deleted after 7 days, or when any
  project's data is deleted. Deleting a project's data also forgets the stored replies to messages that
  named no project, because such a reply may list that project's jobs.

## Known limits

* A factory call that hangs while Jarl acts on a message holds up that project's other messages. **Stop job**
  in Heimdall still works.
* Heimdall's tab strip can stay folded until you reload the page.
* If Settings names a Mimir token secret that the secret store does not hold, a finished run's checks wait
  and the job stays at "Running: N of N tasks done." Add the secret or correct its name, and the run goes
  on within seconds, without a restart. Runs that stopped because Mimir was taken out of Settings go on
  the same way once it is back. The same goes for a secret that was removed while a run was
  going. If the keychain refuses
  instead (locked, or access denied), Sindri does not keep asking. Unlock it or allow access, then save
  Settings again or restart Sindri.
* Text that looks like a secret makes the Steward hold, even a placeholder.
* Lookalike letters from other alphabets in a host name are not detected. Neither is a host that continues
  after a Chinese full stop when its last part is longer than three characters.
* After a Sindri restart, a failed task's reason can fall back to "Mimir allows no more attempts": the
  failure Mimir reported is kept only in memory.

For what a grant exposes, read
[Delegated approvals](security.md#delegated-approvals-jarl) before turning one on.
