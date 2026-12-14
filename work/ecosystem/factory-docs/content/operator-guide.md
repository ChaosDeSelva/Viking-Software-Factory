# Operator guide

## Find your next action

Choose the project in Heimdall and open {{screen:heimdall.pipeline}}. Follow one request across the row. The latest populated stage tells you where to look next.

If a task is waiting, open its run in Sindri. An **approval** names an action that needs a decision. Open {{screen:sindri.needs-you}}, read the action and reason under **Approvals awaiting you**, and approve or reject it there. A **pending** task can be waiting for another task to finish. Open the linked Mimir mission and its **Plan** tab. Follow the incoming arrows in the task graph to the unfinished dependency. If that task is running, open **Live output**. If it is blocked, inspect its reason. Approving an unrelated command cannot release a dependency.

| If you see                            | Open                                                  | What to look for                                                                                                                |
| ------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| An intake with no run yet             | {{screen:sindri.inbox}}, then the linked spec or plan | Answer any open questions. An approved plan is ready for **Execute plan**.                                                      |
| A running mission with a pending task | {{screen:mimir.mission-detail}}                       | Follow its incoming dependencies. When an agent starts, open its session to see recent output.                                  |
| **Needs you**                         | {{screen:sindri.needs-you}}                           | Read the action and reason on the waiting item. A command approval, a budget block and a plan revision have different remedies. |
| A verified run with a delivery        | {{screen:sindri.delivery-detail}}                     | Read **Requirements**, **Tests** and **Review findings** before deciding what to do with the result.                            |

If the selected project has no work yet, use **New work** in Heimdall. For a worked example, follow [Ticket to delivery](/docs/ticket-to-delivery).

## Sign in and unlock

On the Mac, open **Viking Factory Companion** and click **Show sign-in codes**. Copy the code for the service or action you are using. If you started the services from a source checkout, its launcher terminal shows the codes.

| Secret                 | Used for                                     | Where                   |
| ---------------------- | -------------------------------------------- | ----------------------- |
| Sindri access token    | signing in to Sindri and its API             | **Copy Sindri token**   |
| Approval pairing code  | approving specs, plans and exports in Sindri | **Copy pairing code**   |
| Mimir access token     | signing in to Mimir                          | **Copy Mimir token**    |
| Heimdall access token  | signing in to Heimdall                       | **Copy Heimdall token** |
| Heimdall operator code | unlocking actions in Heimdall                | **Copy operator code**  |

- **Sindri**: you are signed in with the token. The bottom bar says _Read-only_ until you enter the pairing code, either when you first approve something or from the session item in the bottom bar. It then says _Operator unlocked_ for this browser tab; **Lock approvals** in the same place locks it again. Five wrong codes lock approvals until Sindri restarts.
- **Heimdall**: after sign-in the session is **Read-only**. Click the session item in the bottom bar (or open {{screen:heimdall.connections}} → _Access_), enter the operator code (**Unlock controls**), then pair Sindri with its pairing code. Without pairing you can still act on Mimir (for example raise a budget), but not approve Sindri specs, plans or exports, or change the steward.
- **Mimir**: the token is enough; the bottom bar always says _Operator unlocked_. Approvals for runs that belong to Sindri still go through Sindri's pairing code.

Never give the pairing code or the operator code to an agent or paste them into a ticket.

## Approvals

An approval is a human yes or no on something an agent wants to do that Mimir's policy does not allow by itself (for example a command outside the allowlist). Agents can never approve, and nobody approves their own request.

- Where: Sindri {{screen:sindri.needs-you}} → _Approvals awaiting you_, the run's {{screen:sindri.run-detail}}, Heimdall {{screen:heimdall.quality-approvals}}, Mimir {{screen:mimir.reviews}}.
- While an approval waits, the run shows [Needs you](/docs/statuses#needs-you-run-status) and the task is [Blocked](/docs/statuses#blocked-task-status).
- Read the action and the reason. Approve only what you would run yourself.
- Many approvals for a command you trust? Add it to the Mimir project's allowed commands.

Spec, plan and export approvals are different: they are your sign-off on the work itself, and always need the pairing code. So do accepting or rejecting a research document and posting a PR review.

## Escalations

A task escalates when it fails more times than the plan's retry limit allows, or when its budget runs out. The plan decides what happens next for each task:

- **block**: the task stops; the run becomes [Blocked](/docs/statuses#blocked-run-status) once nothing else can move.
- **ask**: the task stops and asks you; the run becomes [Needs you](/docs/statuses#needs-you-run-status).
- **replan**: the run becomes [Replan requested](/docs/statuses#replan-requested-run-status).

Answer in {{screen:sindri.needs-you}} → _Escalations_, always with a reason:

| Answer     | Effect                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------- |
| **retry**  | Runs the task again. Counts as an attempt, except after a budget block.                                              |
| **skip**   | Leaves the task out. If everything else is verified, the rest is delivered.                                          |
| **replan** | Stops this run. Revise the plan in {{screen:sindri.plans}}, approve and execute it; the old run closes as cancelled. |
| **abort**  | Cancels the run.                                                                                                     |

The steward usually has a recommendation. In Automatic mode it may answer retry or skip by itself, at most one automatic retry per task.

## Budgets

Each plan task has a token budget (defaults by role: implementer 1M; reviewer, security reviewer, lead and investigator 400k; QA 500k; docs 300k). Sindri sends Mimir one hard budget per crew: the sum of its tasks' budgets. Mimir warns at 80%. At 100% it stops dispatching that crew's tasks and parks them as blocked with _budget exceeded_. Sindri then shows an escalation with the numbers (`tokens used/limit`).

For **Budget used up**, compare recorded usage to the limit. If you want to fund another attempt, press **Raise budget** and retry if the escalation is still open. For **Budget usage unknown**, follow [Budget blocked](/docs/troubleshooting#budget-blocked). Controls for a measured limit are available here:

- **Heimdall**: on the task in {{screen:heimdall.overview}} → _Needs you_, in {{screen:heimdall.quality-approvals}}, or in the task's inspector. Needs operator controls unlocked; the change is sent with your reason and recorded in the audit history.
- **Mimir**: on {{screen:mimir.mission-detail}}, in the blocked-tasks callout or the task's row.
- Sindri cannot raise a budget itself; its budget alert links to both.

The API command still works as a fallback. Step by step: [Budget blocked](/docs/troubleshooting#budget-blocked).

Usage marked _estimated_ or _unavailable_ is not exact. _Unavailable_ is not zero.

## Watching a run

- Sindri {{screen:sindri.run-detail}} is the authority on the run's status.
- Mimir {{screen:mimir.mission-detail}} and {{screen:mimir.agent}} show each agent's work. **Live output** opens an agent with its terminal following; the **Follow** switch turns that on or off.
- Heimdall shows everything together and keeps notifications. **Watch live** (on {{screen:heimdall.overview}}, {{screen:heimdall.crews-agents}} and a run's inspector) opens an agent's live session.

To stop a run, use **Cancel run** in Sindri (or the run's record in Heimdall). It cancels the Mimir mission, closes its open Needs you items and expires pending approvals.

## Check what QA tested

Open {{screen:sindri.deliveries}}, choose the run, and read the **Report** tab. In **Tasks and quality gates**, find the QA task and its Brokkr verdict and quality gate. In **Tests**, each command names its task in parentheses. Look for the QA task’s commands and their pass or fail results. **Review findings** lists the reviewers’ separate decisions. **No test runs recorded** means this report cannot establish a test pass.

To match that evidence to a commit, use the delivery’s **Local export** tab and copy **Verified result** once the export is ready. For an inherited check, Mimir places `mimir-verification.json` in the QA worktree under `.mimir/inputs/<dependency>/`. Its `resultCommit` identifies the producing task’s commit and `sourceTree` identifies the tree Brokkr checked. In the **Project folder** shown in the export, replace `VERIFIED_COMMIT` with the copied value and run `git rev-parse 'VERIFIED_COMMIT^{tree}'`. Equal tree IDs mean identical tracked files even when the commit IDs differ.

For example, if a broken link was fixed, look for the link check’s command, state and exit code and the Brokkr run ID that recorded them. A matching tree ties those results to the version QA reviewed. QA’s own rerun has a separate run ID. If the tree differs or the required check is missing, open the producing task in {{screen:mimir.mission-detail}} and inspect its verification evidence before exporting.

## Export a delivery

1. Open the delivery in {{screen:sindri.delivery-detail}} once the run is [Verified, awaiting review](/docs/statuses#verified-awaiting-review-run-status).
2. Read the report: requirements, gates, tests, findings, limitations.
3. Press **Export local result**. It is refused until every task's quality gate passed. If **Approve local export** buttons appear (one per task), press each (pairing code).
4. Copy or download the patch. In your project folder run the _apply_ command shown (`git apply --check result.patch && git apply result.patch`). The _undo_ command reverses it.
5. To keep the verified result as a local branch, follow the steps below.

If the patch does not apply, see [Merge conflict](/docs/troubleshooting#merge-conflict).

## Find the verified commit and create a local branch

Open {{screen:sindri.deliveries}}, select the run, and open **Local export**. If **Local result** is empty, choose **Export local result** and complete any **Approve local export** prompts. The installed factory prepares the patch locally.

Under **Local result**, copy **Verified result** and note the **Project folder**. To see the result on a named branch without switching your current checkout, open Terminal in that folder. Replace `VERIFIED_COMMIT` with the copied commit and choose a new local branch name.

```sh
git show --no-patch --oneline VERIFIED_COMMIT
git branch factory/first-change VERIFIED_COMMIT
git rev-parse factory/first-change
```

The last command should print the full verified commit. This creates a local branch for inspection without opening a pull request. If Git cannot find the commit, check the project folder first. The same **Local export** tab provides the patch and its apply instructions.

## Request changes

1. On the delivery, write what should change under **Request changes**. Plain words are fine.
2. Sindri drafts a new spec tied to this delivery's verified result and opens it.
3. Approve that spec, propose and approve its plan, and execute it.
4. The new delivery has a **full patch** and a **follow-up patch**. If you already applied the earlier delivery, apply only the follow-up.

Only one unapproved change request per delivery at a time.

## Research and PR reviews

Not every request is a code change. In the {{screen:sindri.inbox}} (or Heimdall's {{screen:heimdall.new-work}}), _Kind of work_ offers **Research** and **Review a PR** next to **Change**. They run through the same spec, plan and run, but their agents only read, and they end differently:

- **Research** ends with a cited document you **Accept** or **Reject…** with a reason, or follow up with **Ask a follow-up…**. **Copy as Markdown** leaves out private lessons. See [Research questions](/docs/research).
- **PR review** ends with a review draft you edit on the delivery, preview with its leak check, and post once with **Post review to GitHub**. Heimdall shows it read-only; posting happens in Sindri. See [PR reviews](/docs/pr-reviews).

Give the agents your standards as **skills** (imported `SKILL.md` folders, {{screen:sindri.settings}} → _Skills_) and **notes**: standing ones per project in {{screen:sindri.project-settings}} → _Guidance_, or per request on the form. See [Skills and guidance](/docs/research#skills-and-guidance).

## Autonomy and the steward

The steward recommends; you decide. Per decision type the mode is:

- **Off**: no recommendations.
- **Recommend** (default): recommendations wait for you.
- **Automatic**: it acts when at least 0.6 confident. Never for spec or plan approval.

Accepting performs the action exactly as if you had done it. **Change** performs your value instead. **Reject** does nothing. **Roll back** undoes an applied answer or rework suggestion (not escalations, and not once later work was approved on top). Notes in {{screen:sindri.autonomy}} are read before every recommendation. When you correct the steward the same way three times, it proposes a guidance rule for you to accept.

Pause the steward in Sindri's {{screen:sindri.autonomy-all}} or with **Pause steward** in Heimdall's {{screen:heimdall.autonomy-all}} (operator unlocked and Sindri paired); resume it the same way. Your own decisions keep working while it is paused.

## Export data

{{screen:sindri.settings}} → _Export_ downloads a zip with Sindri's database and settings, without secrets. Mimir's event log can be exported with `mimir export`; {{screen:mimir.activity}} exports the shown events as JSON.

## Delete a project's data

{{screen:sindri.project-settings}} → _Danger zone_ → **Delete project data** removes the project's index, inbox, specs and knowledge from Sindri. The repository is not touched. Erasing recorded evidence as well needs a second confirmation (`ERASE EVIDENCE`).
