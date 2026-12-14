import Foundation

struct FactoryGuideTopic: Equatable {
    let title: String
    let overview: String
    let question: String
    let answer: String
    let document: String

    init(_ title: String, _ overview: String, _ question: String, _ answer: String, _ document: String) {
        self.title = title
        self.overview = overview
        self.question = question
        self.answer = answer
        self.document = document
    }
}

struct FactoryStatusFailure {
    let managerBusy: Bool
    let pageTitle: String
    let detail: String
    let companionTitle: String

    init(_ message: String) {
        let savingBackup = message == "Another manager command is running: saving rollback backup"
        managerBusy = savingBackup || message == "Another manager command is running"
        if savingBackup {
            pageTitle = "Saving a rollback backup"
            companionTitle = pageTitle
            detail = "Viking is copying your factory data before it switches releases. Running services pause during the backup. This screen checks again every 30 seconds."
        } else if managerBusy {
            pageTitle = "Factory manager is busy"
            companionTitle = pageTitle
            detail = "Wait for the active manager operation to finish. The companion retries automatically every 30 seconds."
        } else {
            pageTitle = "Couldn't read the factory's status"
            companionTitle = "Status unavailable · run Check health"
            detail = message + "\n\nThis is retried every 30 seconds."
        }
    }
}

enum FactoryGuide {
    typealias Topic = FactoryGuideTopic

    // Guide destinations are built from the catalogue. Query values can identify private projects and never enter the help text.
    static func documentURL(_ document: String, ports: FactoryPorts) -> URL {
        var components = URLComponents(url: ports.startURL(.docs), resolvingAgainstBaseURL: false)!
        let parts = document.split(separator: "#", maxSplits: 1)
        components.path = "/docs/" + String(parts[0])
        components.fragment = parts.count > 1 ? String(parts[1]) : nil
        return components.url!
    }

    static let access = Topic("Factory access", "A sign-in prompt connects this browser session to its local service.", "Why can I browse but not approve?", "Heimdall uses operator controls for changes. Sindri also requires pairing for approvals. Open Connections → Access in Heimdall to see which step is waiting.", "operator-guide#sign-in-and-unlock")

    private static let docs = Topic("Factory docs", "The guides explain how work moves between the factory apps. Screen references describe the controls you see on each page.", "Which guide should I start with?", "For a first run, follow From ticket to delivery. To check a finished run, open the Operator guide and follow Check what QA tested.", "ticket-to-delivery")
    private static let overview = Topic("Factory workflow", "A request becomes a specification, an approved plan, a run and a delivery. Each stage has its own record.", "Where can I find my next action?", "Open In progress in Heimdall for a request, specification or plan. Open Pipeline for a running job, or Quality & approvals for a decision or test result.", "operator-guide#find-your-next-action")

    static func topic(tab: FactoryTab, url: URL?, ports: FactoryPorts, previous: Topic? = nil) -> Topic {
        guard let url, FactoryLinks.tab(for: url, ports: ports) == tab,
              let location = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return overview }
        let path = location.path.split(separator: "/")
        let fragment = location.percentEncodedFragment ?? ""
        let hashPath = fragment.prefix { $0 != "?" && $0 != "#" }.split(separator: "/")
        switch tab {
        case .docs: return docs
        case .heimdall:
            if location.queryItems?.contains(where: { $0.name == "view" && $0.value == "fleet" }) == true { return heimdall["fleet"]! }
            let route = path.starts(with: ["autonomy", "all"]) ? "autonomy/all" : String(path.first ?? "")
            return heimdall[route] ?? overview
        case .sindri:
            let route = String(hashPath.first ?? "overview")
            let query = fragment.split(separator: "?", maxSplits: 1).dropFirst().first.map { URLComponents(string: "?" + $0)?.queryItems ?? [] } ?? []
            let selected = { (name: String) in query.contains { $0.name == name && !($0.value ?? "").isEmpty } }
            if route == "runs" && selected("execution") { return sindri["run-detail"]! }
            if route == "deliveries" && selected("delivery") { return sindri["delivery-detail"]! }
            if route == "docs" { return docs }
            return sindri[route == "reviews" ? "needs-you" : route] ?? overview
        case .mimir:
            if path.first == "docs" { return docs }
            if path.first == "missions" && path.count == 2 { return mimir["mission-detail"]! }
            if path.first == "crews" && path.count == 2 { return mimir["crew-detail"]! }
            return mimir[String(path.first ?? "")] ?? overview
        case .skidbladnir:
            if path.first == "site" { return skid["setup"]! }
            if !fragment.isEmpty && !fragment.hasPrefix("/") { return previous ?? skid["fleet"]! }
            if hashPath.first == "docs" { return docs }
            if hashPath.first == "fleet" && hashPath.count > 1 { return skid["worker"]! }
            return skid[String(hashPath.first ?? "fleet")] ?? overview
        }
    }

    struct Match {
        let app: String
        let topic: Topic
        var phrases: [String] = []
        var signals: [[String]] = []
    }

    private static let firstProject = Match(app: "Sindri", topic: Topic(
        "Register your first project", "A project connects the factory to a Git checkout on this Mac.", "How do I start my first project?",
        "1. Open Sindri → Projects. Under Create project, enter a Name and the full Repository path to your local checkout.\n\n2. Choose Create project. The new project is selected. Choose Bootstrap beside its name to index its docs.\n\n3. Open Inbox to add your first request. If you need custom test commands, set them in Project settings → Execution profile before planning.",
        "ticket-to-delivery#start-your-first-local-project"), phrases: ["add a repository", "set up a new local project", "connect my repo", "getting started", "new to the factory", "register a local checkout", "add my project folder"], signals: [["repository project checkout folder", "add register connect first new import start existing"]])
    private static let firstRun = Match(app: "Sindri", topic: Topic(
        "Run your first request", "Your request becomes a specification, then a plan. Executing the approved plan starts the coding run.", "How do I get the factory to start coding?",
        "1. In Sindri → Inbox, enter a Title and Description, then choose Add to inbox. Open it and choose Draft spec from this.\n\n2. In Director, choose Draft spec. Answer blocking questions, then open Specs and choose Submit for review and Approve.\n\n3. In Plans, choose Propose plan. Review the tasks and checks, then Submit for review, Approve plan and Execute plan. Open Runs to follow progress.",
        "ticket-to-delivery"), phrases: ["start my first run", "create a new request", "start coding a ticket", "what happens after bootstrap", "turn an idea into a plan"], signals: [["ticket request idea code", "plan start run submit new first"]])
    private static let waiting = Match(app: "Sindri", topic: Topic(
        "Find a waiting approval", "A running plan can pause for a permission decision, a failed check or a dependency.", "Why is my run stuck waiting for approval?",
        "1. Choose the project in Sindri and open Needs you → Approvals awaiting you. Read the action and task, then choose Approve or Reject.\n\n2. If Sindri asks you to pair, open the companion and choose Show sign-in codes, then Copy pairing code. Enter the code in Sindri.\n\n3. If there is no approval, open Runs and select the run. Check its task’s dependencies in Mimir and read any Escalations or Gate failures in Needs you.",
        "operator-guide#find-your-next-action"), phrases: ["run blocked on a decision", "run paused for approval", "factory waiting on me", "unblock my run", "why is nothing happening", "pending approval", "which approval is blocking my job", "why has my task stopped", "unblock a stuck plan"], signals: [["wait pending stuck block pause", "approval decision confirm permission run task"], ["approval decision permission", "accept resolve unblock"]])
    private static let checkedCommit = Match(app: "Mimir", topic: Topic(
        "Check the commit QA tested", "A verification receipt identifies the change and the exact file tree the checks ran against.", "Which commit did QA actually test?",
        "1. Open Sindri → Deliveries, select the delivery and open Report. Compare Requirements, Tests and Review findings. In Tests, find the required command, the QA task and its Passed or Failed status.\n\n2. For inherited work, open .mimir/inputs/<dependency>/mimir-verification.json in the QA worktree. Read resultCommit (the producing commit) and sourceTree (the checked files).\n\n3. In that worktree, compare git rev-parse HEAD^{tree} with sourceTree. A matching tree ties the receipt to those files. A missing check or a different tree needs investigation.",
        "operator-guide#check-what-qa-tested"), phrases: ["which revision was tested", "verify QA checked the right commit", "did the tests pass", "check test results for this commit", "what did QA actually verify", "which SHA was checked", "which commit was the test suite run against"], signals: [["qa test verifier verification", "commit revision sha tree result version pass"]])
    private static let failedQA = Match(app: "Mimir", topic: Topic(
        "A QA test failed", "An individual check's result shows which command failed and what it reported.", "My QA test failed. How do I find what went wrong and fix it?",
        "1. In Sindri → Runs, select the run and choose Open in Mimir. In the mission’s Tests, find the Failed row. Read its command, exit code and reported output or log. Check which other tests passed.\n\n2. After correcting the cause, check the mission status in Mimir. If the mission is still active and Sindri offers Retry, choose Retry. If Mimir shows Failed or Cancelled, open the run in Heimdall, choose Restart run and enter the reason, even if Sindri still shows Needs you.\n\n3. If a verified code delivery needs another change, open Sindri → Deliveries → Request changes. Describe the failing command and expected result in What should change, then submit to draft a follow-up specification. A failed mission may have no delivery.",
        "troubleshooting#a-qa-test-failed"), phrases: ["why did QA fail", "my tests failed", "debug a failing check", "what went wrong with verification", "fix the broken test"], signals: [["qa test verifier verification check", "fail failure error broken wrong"]])
    private static let localBranch = Match(app: "Sindri", topic: Topic(
        "Find or create a local branch", "A task runs in a separate Git worktree. Sindri’s code delivery gives you the verified commit and a patch for your project folder.", "Where can I see my local branch?",
        "1. For a running task, open its agent in Mimir. Worktree shows its folder and branch when available.\n\n2. For a finished change, open Sindri → Deliveries. Select the delivery, choose Export local result, then open Local export and complete any Approve local export requests. Local result shows Project folder and Verified result.\n\n3. In that folder, use git branch --contains <commit> with the verified commit. If Git knows it, git branch <new-name> <commit> creates a local branch. If it is unavailable there, use the delivery’s patch instructions on a new local branch.",
        "operator-guide#find-the-verified-commit-and-create-a-local-branch"), phrases: ["where is the local git branch", "find my local changes", "find the checkout", "where did my code go", "export the result locally", "get the local branch name", "which branch holds my changes", "is my branch in the repo", "where are the changed files"], signals: [["branch", "change delivery git commit repository checkout worktree code result"], ["export", "change patch delivery"], ["git checkout repository", "delivery", "change code patch"]])
    private static let services = Match(app: "Companion", topic: Topic(
        "Get the factory running", "The companion manages the local services that the factory pages use.", "What do I do when the factory is stopped or unavailable?",
        "1. If the dashboard says The factory is stopped, choose Start factory. If it is not installed, choose Show companion and install the bundle.\n\n2. While it starts, choose Check again. If the dashboard still does not answer, open the companion and choose Check health. Its report shows which service needs attention.",
        "troubleshooting#the-factory-isnt-answering"), phrases: ["factory offline", "dashboard not loading", "start the factory", "services are down", "factory is not answering", "dashboard is blank"], signals: [["factory service dashboard companion", "offline unavailable down stop unresponsive unhealthy"], ["factory service dashboard companion", "start run load", "cannot fail"]])
    private static let pairing = Match(app: "Companion", topic: Topic(
        "Sign in and unlock controls", "Each dashboard has its own access token. Approving a plan in Sindri also needs a pairing code.", "Where is my pairing code?",
        "1. Open Viking Factory Companion and choose Show sign-in codes. Use Copy Sindri token to sign in to Sindri, or Copy Heimdall token for Heimdall.\n\n2. For a Sindri approval, choose Copy pairing code and enter it in the approval prompt.\n\n3. For Heimdall actions, go to Connections → Access. Choose Copy operator code in the companion and use Unlock controls in Heimdall.",
        "operator-guide#sign-in-and-unlock"), phrases: ["why is my dashboard read only", "cannot approve plan", "log in", "where to get access token", "unlock operator controls"], signals: [["token pairing operator", "code access unlock copy"], ["approval", "cannot", "plan specification"], ["read", "only", "unlock access controls dashboard"]])

    static func suggestions(for topic: Topic, isPlaceholder: Bool) -> [Match] {
        if isPlaceholder { return [services, firstProject] }
        if topic == docs || topic == overview || topic == heimdall[""] || topic == sindri["overview"] || topic == sindri["projects"] {
            return [firstProject, firstRun]
        }
        return []
    }

    private static let filler: Set<String> = ["a", "an", "the", "my", "our", "i", "we", "me", "us", "how", "why", "where", "what", "which", "can", "could", "do", "does", "did", "am", "is", "are", "was", "were", "be", "been", "it", "this", "that", "for", "from", "in", "on", "of", "to", "at", "as", "with", "and", "you", "please", "give", "show", "exact", "exactly", "currently", "actually", "see", "would", "should", "help", "if", "when", "has", "have", "tell", "about", "there", "get", "really", "whether", "says", "say", "go", "look", "looking", "want", "like", "need", "any", "way", "s", "m", "re", "ve", "ll", "must", "make", "into"]
    private static let forms = ["repo": "repository", "repos": "repository", "repositories": "repository", "projects": "project", "branches": "branch", "commits": "commit", "runs": "run", "running": "run", "tested": "test", "testing": "test", "tests": "test", "checked": "check", "checks": "check", "verified": "verify", "verifying": "verify", "approvals": "approval", "waiting": "wait", "paused": "pause", "blocked": "block", "starting": "start", "started": "start", "setup": "set", "locally": "local", "codes": "code", "results": "result", "workers": "worker", "services": "service", "approve": "approval", "approving": "approval", "approved": "approval", "pending": "wait", "stopped": "stop", "failed": "fail", "failing": "fail", "finished": "finish", "completed": "finish", "changes": "change", "mac": "local", "macbook": "local", "laptop": "local", "already": "existing", "adding": "add", "registering": "register", "point": "connect", "attach": "connect", "issues": "ticket", "issue": "ticket", "requests": "request", "jobs": "run", "job": "run", "tasks": "task", "coding": "code", "begin": "start", "created": "create", "revisions": "revision", "permissions": "permission", "agents": "agent", "registers": "register", "registered": "register", "added": "add", "connects": "connect", "connected": "connect", "cloned": "checkout", "blocking": "block", "blocks": "block", "decisions": "decision", "delivered": "delivery", "delivering": "delivery", "deliveries": "delivery", "passed": "pass", "passes": "pass", "responding": "respond", "screen": "page", "screens": "page"]
    private static func words(_ text: String) -> Set<String> {
        let normalized = text.lowercased().replacingOccurrences(of: "’", with: "'").replacingOccurrences(of: "can't", with: "cannot").replacingOccurrences(of: "won't", with: "cannot").replacingOccurrences(of: "isn't", with: "is not")
        return Set(normalized.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { !filler.contains($0) }.map { forms[$0] ?? $0 })
    }

    private struct Entry {
        let match: Match
        let title, question, description, terms: Set<String>
        let phrases: [Set<String>]
        let signals: [[Set<String>]]
        init(_ match: Match) {
            self.match = match
            title = words(match.app + " " + match.topic.title)
            question = words(match.topic.question)
            description = words(match.topic.overview + " " + match.topic.answer)
            phrases = match.phrases.map(words)
            signals = match.signals.map { $0.map(words) }
            terms = (phrases + signals.flatMap { $0 }).reduce(title.union(question).union(description)) { $0.union($1) }
        }
    }
    private static let index: [Entry] = {
        let sections: [(FactoryTab, [Topic])] = [(.heimdall, Array(heimdall.values)), (.sindri, Array(sindri.values)), (.mimir, Array(mimir.values)), (.skidbladnir, Array(skid.values)), (.docs, [docs, access, overview])]
        let pages = sections.flatMap { tab, topics in topics.map { Match(app: tab.title, topic: $0) } }
        return (pages + [firstProject, firstRun, waiting, checkedCommit, failedQA, localBranch, services, pairing]).map(Entry.init)
    }()
    static func find(_ query: String, on tab: FactoryTab) -> [Match] {
        let requested = words(query)
        guard !requested.isEmpty else { return [] }
        let results = index.compactMap { entry -> (Int, Match)? in
            let matched = requested.intersection(entry.terms)
            let missing = requested.count - matched.count
            // Each task needs independent cues, such as both a repository and a registration action.
            let taskIntent = entry.signals.contains { groups in groups.allSatisfy { !$0.isDisjoint(with: requested) } }
            if missing > 0 && (!taskIntent || matched.count < max(2, missing)) { return nil }
            var score = 7 * requested.intersection(entry.title).count + 4 * requested.intersection(entry.question).count
            score += requested.intersection(entry.description).count
            if taskIntent { score += 18 }
            score -= 3 * missing
            if requested == entry.question || entry.phrases.contains(requested) { score += 20 }
            if entry.match.app == tab.title { score += 1 }
            return (score, entry.match)
        }
        return results.sorted { a, b in
            if a.0 != b.0 { return a.0 > b.0 }
            return (a.1.app, a.1.topic.title) < (b.1.app, b.1.topic.title)
        }.prefix(5).map { $0.1 }
    }

    private static let heimdall: [String: Topic] = [
        "": Topic("Project overview", "This is the selected project’s dashboard. Its counts summarize work across Sindri and Mimir.", "Where should I start?", "Open a waiting decision to act on it. To follow one piece of work from planning to delivery, open Pipeline and choose its card.", "heimdall-screens#overview"),
        "new-work": Topic("New work", "Capture a change, research question or review request for the selected project.", "What happens after I save?", "Open In progress and select the new intake. Draft its specification, then review the requirements before proposing a plan.", "heimdall-screens#new-work"),
        "in-progress": Topic("In progress", "Intakes, specifications and plans appear here while the project is preparing work.", "What moves this item forward?", "Open the newest version. The action at the bottom of the inspector follows its current stage, from drafting a specification through starting an approved plan.", "heimdall-screens#in-progress"),
        "pipeline": Topic("Pipeline", "Each card represents work at a stage, from intake through verification and delivery.", "Why is a card waiting?", "Open the card and read its recorded status. Check the mission’s dependencies for waiting tasks or Quality & approvals for a pending decision or failed check.", "heimdall-screens#pipeline"),
        "crews": Topic("Crews & agents", "Crews group the agents assigned to work. An agent session shows what one worker is doing.", "How do I follow an agent?", "Choose a working agent and open Watch live. Use the last update and session output to check progress.", "heimdall-screens#crews--agents"),
        "graph": Topic("Execution graph", "The graph shows the tasks in a mission and the dependencies between them.", "What is blocking a task?", "Open the task and follow its incoming dependencies. The text list below the graph provides the same dependencies without panning.", "heimdall-screens#execution-graph"),
        "activity": Topic("Activity", "Sindri and Mimir record the events behind changes to project work.", "How can I trace a change?", "Filter by mission and source, then open the event for its record. Compare event order within the same stream.", "heimdall-screens#activity"),
        "quality": Topic("Quality & approvals", "This page brings together human decisions, verifier results and reviewer findings.", "How do I check what QA tested?", "Open the task’s evidence. Match the source and harness to the run you are reviewing, then check each required result and exit code.", "operator-guide#check-what-qa-tested"),
        "documents": Topic("Documents", "Find documents from factory work across projects, including research deliveries.", "Where is the original delivery?", "Select the document and open its delivery to see its context and recorded evidence.", "heimdall-screens#documents"),
        "autonomy": Topic("Project autonomy", "The steward records recommendations, decisions and outcomes for this project.", "Why was a choice proposed?", "Open its decision record and read the inputs and rationale. Check its outcome before accepting, changing or reversing the choice.", "heimdall-screens#autonomy"),
        "autonomy/all": Topic("Autonomy across projects", "This page shows the steward and the configured decision modes across projects.", "Where do I inspect one decision?", "Open the project’s Autonomy page and select its decision record. The global view controls the steward and its decision modes.", "heimdall-screens#autonomy-all"),
        "notifications": Topic("Notifications", "The queue collects items that need attention across projects.", "Which project needs my attention?", "Check the project and reason on an item. Open it to reach the associated approval, failure or completed delivery.", "heimdall-screens#notifications"),
        "projects": Topic("Projects", "Each project connects a repository to factory work and execution settings.", "How do I get back to a project’s work?", "Open the project, then use its Pipeline or In progress page. Check its execution profile when reviewing which checks a future plan should use.", "heimdall-screens#projects"),
        "connections": Topic("Connections", "Configure service connections, operator access and display settings, or inspect the action audit history.", "Why is an action unavailable?", "Check Services for a failed connection and Access for operator unlock or Sindri pairing. The audit history records the outcome of attempted actions.", "heimdall-screens#connections"),
        "fleet": Topic("Fleet", "The fleet shows worker health, capacity and the agent programs available to run tasks.", "Why hasn’t a worker picked up a task?", "Check its free slots, supported agent kinds and whether it is draining. Then open the task in Mimir for its recorded scheduling state.", "heimdall-screens#fleet")
    ]

    private static let sindri: [String: Topic] = [
        "overview": Topic("Project overview", "Sindri follows a project from request through delivery. Needs you collects decisions waiting on an operator.", "How do I find a specific job?", "Open Runs for an execution, Inbox for a request, or Needs you for a pending decision. Check the selected project first.", "sindri-screens#overview"),
        "inbox": Topic("Inbox", "The inbox holds requests before they become specifications.", "What happens to a new request?", "Open the intake and draft a specification. Review its requirements and open questions before approving a version.", "sindri-screens#inbox"),
        "director": Topic("Director", "The Director helps turn a project request into a specification.", "Where do I review the requirements?", "Open the specification in Specs. Answer blocking questions and inspect the latest version before approving it.", "sindri-screens#director"),
        "specs": Topic("Specifications", "A specification records the requested outcome, its acceptance criteria and any open questions.", "Which version will the plan use?", "Open the latest specification, resolve blocking questions and review the version being approved. In Plans, select that approved specification.", "sindri-screens#specs"),
        "plans": Topic("Plans", "A plan sets the task order, crew roles, budgets and verification harnesses for a specification.", "What should I check before starting?", "Inspect the dry-run order, dependencies and pinned checks. After approval, Execute plan creates the run.", "sindri-screens#plans"),
        "runs": Topic("Runs", "Each row is an execution of a plan for this project.", "Where can I see the task that is waiting?", "Open the run. Inspect its task list and follow the mission link into Mimir for dependencies, agent sessions and events.", "sindri-screens#runs"),
        "run-detail": Topic("Run detail", "This execution ties a plan to its Mimir mission, task results and delivery.", "How can I tell what QA received?", "Follow the task into Mimir, inspect its source and verification evidence, and compare the required checks with the reviewer’s findings.", "operator-guide#check-what-qa-tested"),
        "needs-you": Topic("Needs you", "This queue lists decisions and run problems awaiting attention.", "Which action is appropriate?", "Open the item and read the recorded reason. A permission decision, a budget limit and a failed check each require a different response.", "sindri-screens#needs-you"),
        "deliveries": Topic("Deliveries", "Deliveries collect the results of finished work for the selected project.", "Where are the changes and evidence?", "Open a delivery to inspect its requirements, task results and findings. Its work kind determines the available delivery actions.", "sindri-screens#deliveries"),
        "delivery-detail": Topic("Delivery detail", "The delivery ties the output to its requirements, tests and review evidence.", "What should I check before accepting the result?", "Read the output, verify coverage of the acceptance criteria and open any failed check or outstanding finding.", "sindri-screens#delivery-detail"),
        "knowledge": Topic("Knowledge", "This project’s accepted facts have sources and history. Proposed facts await review.", "How do I assess a proposed fact?", "Open its source evidence and compare it with the proposal. Accepted facts can later be superseded or retracted.", "sindri-screens#knowledge"),
        "autonomy": Topic("Project autonomy", "The steward records the decisions it recommends for this project.", "How can I see why a decision was made?", "Open the decision log entry. Its inputs, confidence, rationale and outcome let you assess the choice.", "sindri-screens#autonomy"),
        "project-settings": Topic("Project settings", "Project settings govern the execution profile and guidance for this repository.", "Do updated checks apply to an existing plan?", "Inspect the plan’s pinned harness and version. Propose a new plan to select a changed execution profile.", "sindri-screens#project-settings"),
        "projects": Topic("Projects", "The project registry connects Sindri to the repositories where work is planned.", "How do I find a project’s requests?", "Select the project and open Inbox. Runs and Deliveries also follow the selected project.", "sindri-screens#projects"),
        "harnesses": Topic("Harnesses", "A harness defines the checks that verify a task.", "Which checks did a particular run use?", "Open its plan to see the pinned harness and version. Read the run’s verification report for the commands and outcomes.", "sindri-screens#harnesses"),
        "autonomy-all": Topic("Autonomy across projects", "This page controls the steward and its decision modes across the factory.", "Where are the decisions for one project?", "Choose the project and open its Autonomy tab for individual recommendations, source evidence and outcomes.", "sindri-screens#autonomy-all"),
        "settings": Topic("Settings", "These settings apply to Sindri across projects, including connections and model providers.", "Where do I check the Mimir connection?", "Inspect the Mimir connection here. Use Project settings for a single repository’s execution profile.", "sindri-screens#settings")
    ]

    private static let mimir: [String: Topic] = [
        "": Topic("Mission overview", "Mimir tracks the missions, crews and agent sessions doing the work.", "Where do I see a run’s tasks?", "Open Missions and select the mission linked from the Sindri run. Each task has its own dependencies and attempts.", "mimir-screens#overview"),
        "missions": Topic("Missions", "A mission groups the tasks Mimir executes for one objective.", "How can I follow an active run?", "Open its mission for task states, events, files and tests. The same mission ID also appears in Sindri’s run detail.", "mimir-screens#missions"),
        "mission-detail": Topic("Mission detail", "This is one mission’s task graph, history and recorded output.", "Which tests belong to this change?", "Open Tests and Artifacts for the task. Check the native report’s run ID, source tree, harness and required command results.", "operator-guide#check-what-qa-tested"),
        "crews": Topic("Crews", "A crew assigns a set of agent roles to mission work.", "Which agents are involved?", "Open a crew for its members and assigned tasks. Open an agent session to follow an individual attempt.", "mimir-screens#crews"),
        "crew-detail": Topic("Crew detail", "The crew record shows members and the work assigned to them.", "Why is this crew waiting?", "Inspect its scheduling state and the task’s dependencies. Follow the relevant agent session for the latest event.", "mimir-screens#crew-detail"),
        "agents": Topic("Agent inspector", "The inspector follows a single agent session and the output its runtime reports.", "Where do I see the latest output?", "Use Read terminal or Follow when available. Compare the last event time with the task’s current state.", "mimir-screens#agent"),
        "reviews": Topic("Reviews", "Approvals, decisions and verification results record how a task was reviewed.", "How can I verify an approval?", "Match the request to its task and inspect the diff, tests and decision record. Sindri-owned decisions may require pairing.", "mimir-screens#reviews"),
        "activity": Topic("Activity", "The event log records changes to missions, tasks, sessions and artifacts.", "How can I trace one task?", "Filter by event type and inspect the event’s identifiers. Replay from its cursor to follow later events in that stream.", "mimir-screens#activity"),
        "projects": Topic("Projects", "Mimir’s project registry associates repositories with their test commands and protected branches.", "How did a Sindri project get here?", "Sindri registers the repository when a run starts. Open its mission to follow work in the isolated checkout.", "mimir-screens#projects"),
        "settings": Topic("Settings", "Review the runtime, artifact retention, session and shortcut preferences here.", "Where should I check a runtime problem?", "Inspect runtime status, then open the mission’s latest events to identify the affected task and agent.", "mimir-screens#settings")
    ]

    private static let skid: [String: Topic] = [
        "fleet": Topic("Worker fleet", "The fleet lists disposable workers and their current states. The mode badge shows simulation or cloud.", "How do I find out what happened to a worker?", "Open the worker detail for its state and lifetime, then follow its event history.", "skidbladnir-screens#worker-fleet"),
        "worker": Topic("Worker detail", "This record describes one worker, its lifecycle and assigned project.", "Where do I see a state change?", "Open this worker’s event history and compare the latest event with the state shown here.", "skidbladnir-screens#worker-detail"),
        "launch": Topic("Launch a worker", "The launch form chooses how a new worker will run. The mode badge identifies simulation or cloud.", "What should I check before launch?", "Check the selected mode, project and lifetime. In cloud mode, review the configured account and region before starting a machine.", "skidbladnir-screens#launch"),
        "history": Topic("Event history", "Worker events show when lifecycle changes occurred.", "How do I follow one worker?", "Filter the history by worker and open its detail to compare the latest event with its current state.", "skidbladnir-screens#event-history"),
        "setup": Topic("Worker setup", "The local setup guide walks through configuring Skidbladnir and a first worker session.", "How do I verify my setup?", "Follow the first-session instructions, then open Worker fleet and check the mode badge and worker state.", "skidbladnir-screens#setup-guide")
    ]
}
