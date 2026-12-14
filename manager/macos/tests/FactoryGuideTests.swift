import Foundation

@main
struct FactoryGuideTests {
    static func main() {
        let ports = FactoryPorts(config: ["heimdall_port": 19921, "sindri_port": 19922, "mimir_port": 19923, "skidbladnir_port": 19924])
        func topic(_ tab: FactoryTab, _ path: String) -> FactoryGuideTopic {
            let url = URL(string: "http://127.0.0.1:\(ports.port(tab))\(path)")!
            return FactoryGuide.topic(tab: tab, url: url, ports: ports)
        }
        let cases: [(FactoryTab, [String: String])] = [
            (.heimdall, ["/": "Project overview", "/projects": "Projects", "/in-progress": "In progress", "/pipeline?project=fixture": "Pipeline", "/new-work": "New work", "/crews": "Crews & agents", "/graph": "Execution graph", "/quality": "Quality & approvals", "/notifications": "Notifications", "/connections/access": "Connections", "/fleet": "Fleet", "/autonomy": "Project autonomy", "/autonomy/all": "Autonomy across projects", "/documents": "Documents", "/activity": "Activity", "/?view=fleet": "Fleet"]),
            (.sindri, ["/": "Project overview", "/#/inbox": "Inbox", "/#/director": "Director", "/#/specs?spec=fixture": "Specifications", "/#/plans": "Plans", "/#/runs": "Runs", "/#/runs?execution=fixture&project=local": "Run detail", "/#/needs-you": "Needs you", "/#/reviews": "Needs you", "/#/deliveries": "Deliveries", "/#/deliveries?delivery=fixture": "Delivery detail", "/#/knowledge": "Knowledge", "/#/autonomy": "Project autonomy", "/#/project-settings": "Project settings", "/#/projects": "Projects", "/#/harnesses": "Harnesses", "/#/autonomy-all": "Autonomy across projects", "/#/settings": "Settings", "/#/docs/glossary?section=test": "Factory docs"]),
            (.mimir, ["/": "Mission overview", "/projects": "Projects", "/missions": "Missions", "/missions/demo": "Mission detail", "/crews": "Crews", "/crews/demo": "Crew detail", "/agents/session": "Agent inspector", "/reviews": "Reviews", "/activity": "Activity", "/settings": "Settings", "/docs": "Factory docs", "/docs/statuses": "Factory docs"]),
            (.skidbladnir, ["/": "Worker fleet", "/#/fleet": "Worker fleet", "/#/fleet/worker-a": "Worker detail", "/#/launch": "Launch a worker", "/#/history?worker=a": "Event history", "/#/docs/glossary#worker": "Factory docs", "/site/": "Worker setup"]),
            (.docs, ["/docs": "Factory docs", "/docs/operator-guide#check-what-qa-tested": "Factory docs"])
        ]
        for (tab, pages) in cases {
            for (path, title) in pages {
                let item = topic(tab, path)
                precondition(item.title == title, "Wrong guide for \(tab) \(path): \(item.title)")
                let link = FactoryGuide.documentURL(item.document, ports: ports)
                precondition(FactoryLinks.tab(for: link, ports: ports) == .docs && link.port == 19921 && link.query == nil)
            }
        }
        let external = URL(string: "https://example.invalid/pipeline?private=abc")!
        precondition(FactoryGuide.topic(tab: .heimdall, url: external, ports: ports).title == "Factory workflow")
        let launch = topic(.skidbladnir, "/#/launch")
        precondition(FactoryGuide.topic(tab: .skidbladnir, url: URL(string: "http://localhost:19924/#main"), ports: ports, previous: launch) == launch)
        precondition(FactoryGuide.find("SiNdRi run", on: .sindri).first?.app == "Sindri")
        precondition(FactoryGuide.find("QA", on: .heimdall).contains { $0.topic.title == "Quality & approvals" })
        precondition(FactoryGuide.find("unknownword", on: .docs).isEmpty && FactoryGuide.find("   ", on: .sindri).isEmpty)
        let contention = FactoryStatusFailure("Another manager command is running")
        precondition(contention.managerBusy && contention.pageTitle == "Factory manager is busy" && contention.companionTitle == contention.pageTitle)
        precondition(contention.detail.contains("Wait for the active manager operation") && contention.detail.contains("retries automatically every 30 seconds"))
        let savingBackup = FactoryStatusFailure("Another manager command is running: saving rollback backup")
        precondition(savingBackup.managerBusy && savingBackup.pageTitle == "Saving a rollback backup" && savingBackup.companionTitle == savingBackup.pageTitle)
        precondition(savingBackup.detail.contains("before it switches releases") && savingBackup.detail.contains("30 seconds"))
        for message in ["HTTP 503", "Status unavailable", "Another manager command is running: connection lost"] {
            let failure = FactoryStatusFailure(message)
            precondition(!failure.managerBusy && failure.detail.contains(message) && failure.companionTitle == "Status unavailable · run Check health")
        }
        let runHelp = FactoryGuide.find("Run your first request", on: .sindri).first!.topic.answer
        precondition(runHelp.contains("In Director, choose Draft spec.") && runHelp.contains("then open Specs"))
        for query in ["Why is my run stuck waiting for approval?", "Where is my pairing code?"] {
            let answer = FactoryGuide.find(query, on: .sindri).first!.topic.answer
            precondition(answer.range(of: "Show sign-in codes")!.lowerBound < answer.range(of: "Copy pairing code")!.lowerBound)
        }
        let qaHelp = FactoryGuide.find("Which commit did QA actually test?", on: .mimir).first!.topic.answer
        precondition(qaHelp.contains("the QA task and its Passed or Failed status") && !qaHelp.contains("exit code"))
        let failedMission = FactoryGuide.find("My QA test failed", on: .mimir).first!.topic.answer
        precondition(failedMission.contains("mission is still active and Sindri offers Retry"))
        precondition(failedMission.contains("Mimir shows Failed or Cancelled") && failedMission.contains("choose Restart run") && failedMission.contains("even if Sindri still shows Needs you"))
        let tasks = [
            ("How do I start my first project?", "Register your first project", "ticket-to-delivery#start-your-first-local-project"),
            ("Can you help me connect my repo?", "Register your first project", "ticket-to-delivery#start-your-first-local-project"),
            ("How do I get the factory to start coding?", "Run your first request", "ticket-to-delivery"),
            ("Why is my run stuck waiting for approval?", "Find a waiting approval", "operator-guide#find-your-next-action"),
            ("Unblock my run", "Find a waiting approval", "operator-guide#find-your-next-action"),
            ("Which commit did QA actually test?", "Check the commit QA tested", "operator-guide#check-what-qa-tested"),
            ("Which revision was tested yesterday on QA?", "Check the commit QA tested", "operator-guide#check-what-qa-tested"),
            ("Which revision was tested?", "Check the commit QA tested", "operator-guide#check-what-qa-tested"),
            ("My QA test failed. How do I find what went wrong and fix it?", "A QA test failed", "troubleshooting#a-qa-test-failed"),
            ("One verification check is failing. Where is its error log?", "A QA test failed", "troubleshooting#a-qa-test-failed"),
            ("Which commit did QA test before it failed?", "Check the commit QA tested", "operator-guide#check-what-qa-tested"),
            ("Where can I see my local branch?", "Find or create a local branch", "operator-guide#find-the-verified-commit-and-create-a-local-branch"),
            ("Where did my code go?", "Find or create a local branch", "operator-guide#find-the-verified-commit-and-create-a-local-branch"),
            ("Why can’t I approve this plan?", "Sign in and unlock controls", "operator-guide#sign-in-and-unlock"),
            ("Why is the factory offline?", "Get the factory running", "troubleshooting#the-factory-isnt-answering"),
        ]
        let paraphrases = [
            ("How do I add a repo that's already on my Mac?", "Register your first project"),
            ("I've cloned the repository already; how does it get registered?", "Register your first project"),
            ("What is blocking my build? Is there a decision I must make?", "Find a waiting approval"),
            ("How do I bring the delivered changes back into my Git checkout?", "Find or create a local branch"),
            ("Can I point Sindri at a checkout on this laptop?", "Register your first project"),
            ("The factory says it is waiting on me. Where do I go to approve it?", "Find a waiting approval"),
            ("Where do I accept a pending permission request?", "Find a waiting approval"),
            ("How can I tell whether QA checked the same commit I am looking at?", "Check the commit QA tested"),
            ("Which Git SHA did the verifier use for yesterday’s build?", "Check the commit QA tested"),
            ("I want to see my finished changes on a local branch. Where do I look?", "Find or create a local branch"),
            ("How would I locate the code branch after delivery?", "Find or create a local branch"),
            ("The factory won't start. How can I get it running?", "Get the factory running"),
            ("What if the factory dashboard has stopped responding?", "Get the factory running"),
        ]
        for tab in FactoryTab.allCases {
            for (query, title, document) in tasks {
                let first = FactoryGuide.find(query, on: tab).first?.topic
                precondition(first?.title == title && first?.document == document, "Wrong answer for ‘\(query)’ on \(tab)")
            }
            for (query, title) in paraphrases {
                precondition(FactoryGuide.find(query, on: tab).first?.topic.title == title, "Wrong intent for ‘\(query)’")
            }
            for query in ["what are the hours of my local bank branch", "will my loan approval change the interest rate", "", "how do I", "branch office hours", "can QA file my taxes", "what is the weather", "random_api_key_12345"] {
                precondition(FactoryGuide.find(query, on: tab).isEmpty, "Unrelated match for ‘\(query)’")
            }
        }
        print("Page Guide tests passed (\(cases.reduce(0) { $0 + $1.1.count }) routes, \(tasks.count + paraphrases.count) task questions across all tabs, offline search, origin and document links).")
    }
}
