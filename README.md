# Viking software factory

A collection of independent local tools for turning an idea into a plan, agent execution, verification evidence and delivery you can inspect.

| Project | Responsibility | License |
| --- | --- | --- |
| Sindri | Specifications, plans, dependencies and delivery | Apache 2.0 |
| Mimir | Crews, scheduling, execution, controls and event history | Apache 2.0, with attributed MIT adaptation |
| Brokkr | Engineering harnesses and deterministic verification | Apache 2.0 |
| Heimdall | Operator interface and live source visibility | Apache 2.0 |
| Skidbladnir | Local simulation and owned AWS workers with SSM and expiration | Apache 2.0 |
| Bifrost | Local MCP bridge and Hulder native integration | GPL 3.0 or later |
| Hulder | Independent native editor with optional factory inspection | GPL 3.0 or later, with component licenses retained |

This is the integrated source for the coordinated preview. SOURCE-MANIFEST.json records the component repositories and release snapshots. No GitHub account is required to run locally. Agent providers require their own installed and authenticated tools. Model requests can use the network.

To follow a request across tools, see [operator handoffs](OPERATOR-HANDOFFS.md). Maintainers and coordination agents record lasting changes in the [factory decision log](SPEC.md#decision-log).

## Build and run

Install Node 25 or newer and pnpm 12.11.2. On macOS, run `./build.sh`, then `./outputs/local-factory/Start\ Factory.command`. The launcher uses Codex execution and Claude Code planning and review by default. Read each project README for its setup and API configuration.

The operator interface is at http://127.0.0.1:4320. Keep terminal access and approval codes private. Stop the launcher with Control+C. State is stored under `work/local-factory/daily` by default. Set FACTORY_DATA_DIR to choose another private directory. Never commit runtime state.

For a first run, clone [hello-factory](https://github.com/ChaosDeSelva/hello-factory): a tiny two-service app with ready-made example tickets. Add it as a project in Sindri, paste a ticket from its `examples/` folder into the Inbox, and follow it to a verified delivery in Heimdall.

## Tell Jarl what to do

Jarl takes a request from Claude Code, Codex or Heimdall and moves it through the factory to a verified patch, asking you when it needs an answer. With a managed installation running, add it to the client you use:

```sh
claude mcp add --scope user jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
codex mcp add jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
```

The `viking` command is inside the companion app; use your copy's path if the app is not in `/Applications`. For `codex exec`, see [jarl.md](work/ecosystem/sindri/docs/jarl.md#set-up).

Jarl waits for you at every spec and plan approval unless you turn on a grant for the project in Heimdall. With a grant it can approve its own jobs' specs and plans. A grant lasts 30 days and you can revoke it at any time. Jarl never applies a patch, opens a pull request or posts to GitHub. Read [what it does alone, what it asks, and the risk of a grant](work/ecosystem/sindri/docs/jarl.md) before turning one on.

## Kinds of work

Sindri's Inbox and Heimdall's New work offer three kinds of work:

- **Change**: a code change, verified by Brokkr and exported as a patch you apply yourself.
- **Research**: ask a question and get a Markdown document with numbered citations. The investigator runs read-only, uses the web only when you allow it, and an optional second agent fact-checks the claims. Gates check the sections, the sources and that cited files exist. You accept it, reject it or ask a follow-up.
- **PR review**: paste a GitHub pull request URL. Sindri reads it with your own `gh` login and reviews it in its own clone under the data directory, never in your repositories. You edit the draft, see exactly what will be posted, and post it once with the approval code. A leak check blocks private context and secrets.

Skills (SKILL.md folders imported under Sindri Settings → Skills), standing notes per project and notes per request are given to the agents as guidance.

Skidbladnir is in `outputs/skidbladnir`. AWS setup is documented there in `docs/AWS.md`; it requires an explicit account, region and isolated fleet configuration. Do not point acceptance tests at existing workloads.

## Verification and limits

Real Codex execution and SSH recovery were verified on exe.dev, including packet loss and a network blackhole. AWS acceptance verified provisioning, SSM, independent expiration, artifacts and terminal reconnection. Disposable test resources were removed. These are recorded acceptance results, not a promise of compatibility with every future provider version.

Read `work/ecosystem/mimir/docs/runtime-support.md` for supported and experimental agent profiles. Vendors without authenticated acceptance remain experimental. SSM terminal reconnect starts a fresh shell. Collected AWS artifacts are limited to 12 KiB, and inline Mimir AWS mission envelopes to 4500 bytes. Use SSH for larger workspaces.

Hulder and Bifrost have separate source repositories. The `outputs/hulder-integration` directory contains factory integration helpers, not an embedded copy of the IDE. Its supported target is Apple silicon macOS. Preserve its upstream licenses and attribution, and follow its SECURITY.md and RELEASE.md. Public Mac binaries are a separate signing and notarization step.

## Contributing and publishing

Read the individual CONTRIBUTING.md and SECURITY.md files. Preserve service ownership checks, verification evidence and human approval for everything except the specs and plans an operator has delegated to Jarl. See `outputs/release-notes` for the release status and documented boundaries.

Eight project websites are included in `outputs/github-pages`. The manual Pages workflow publishes that complete directory. Independent projects also contain their own site directories. GitHub repositories and Pages deployments are created by the operator.

The root Apache license covers this collection's original integration files. Each included project and dependency retains its own license; the root license does not replace Hulder's GPL or any upstream notices.

## Experimental release status

The current coordinated preview is `v0.3.0`. See [release scope and setup](RELEASE-v0.3.0.md) for installation, tested behavior and acceptance limits. The original source preview remains documented in [v0.1.0 notes](RELEASE-v0.1.0.md). Manual accessibility testing is pending. Vendor integrations without authenticated live acceptance remain experimental.

## Mac companion and managed installation

The new [factory manager](manager/README.md) provides a Rust CLI and native Mac menu bar app for versioned installation, health checks, service controls, daily release checks and recovery. Its Viking Factory window shows Heimdall, Sindri, Mimir, Skidbladnir and the docs as tabs in one app window. [Download the signed Mac setup](https://github.com/ChaosDeSelva/Viking-Software-Factory/releases/download/v0.3.0/Viking-Factory-Setup-0.3.0-macos-arm64.zip) and follow [installation and release notes](RELEASE-v0.3.0.md). The v0.3.0 preview includes notarized apps and signed update manifests; its bundled runtime requires macOS 13.5 or later. Manual accessibility and a separate clean Mac acceptance remain pending.
