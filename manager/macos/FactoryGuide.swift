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
    }

    /// Rank a small local catalogue without collecting questions or consulting a provider.
    static func find(_ query: String, on tab: FactoryTab) -> [Match] {
        let terms = query.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber })
        guard !terms.isEmpty else { return [] }
        let sections: [(FactoryTab, [Topic])] = [
            (.heimdall, Array(heimdall.values)), (.sindri, Array(sindri.values)),
            (.mimir, Array(mimir.values)), (.skidbladnir, Array(skid.values)), (.docs, [docs, access, overview]),
        ]
        let candidates = sections.flatMap { app, topics in
            topics.map { (app, $0) }
        }
        let results = candidates.compactMap { (app, topic) -> (Int, Match)? in
            let title = (app.title + " " + topic.title).lowercased()
            let question = topic.question.lowercased()
            let text = (topic.overview + " " + topic.answer).lowercased()
            var score = app == tab ? 1 : 0
            for term in terms {
                if title.contains(term) { score += 5 }
                else if question.contains(term) { score += 3 }
                else if text.contains(term) { score += 1 }
                else { return nil }
            }
            return (score, Match(app: app.title, topic: topic))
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
