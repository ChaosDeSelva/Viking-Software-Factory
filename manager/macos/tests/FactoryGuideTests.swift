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
        print("Page Guide tests passed (\(cases.reduce(0) { $0 + $1.1.count }) routes, offline search, origin and document links).")
    }
}
