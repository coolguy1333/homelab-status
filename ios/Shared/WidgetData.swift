import Foundation

/// What the home and lock screen widgets show, and where the app and the widget extension both find it:
/// the app group's folder. The app saves a snapshot every time it loads; a widget also refreshes it itself
/// (about every 15 minutes, when iOS lets it) with the paired device's token.
struct WidgetSnapshot: Codable, Equatable {
    struct Line: Codable, Equatable { var level: String; var text: String }
    struct Site: Codable, Equatable { var name: String; var status: String; var paused: Bool; var uptime24: Double? }

    var at = Date()
    var title = "Homelab Status"
    var problems: [Line] = []          // the Overview's needs-attention list
    var sitesUp = 0, sitesDown = 0, sitesTotal = 0
    var agentsOnline = 0, agentsTotal = 0
    var approvals = 0                  // waiting for you
    var backupProblems = 0
    var sites: [Site] = []             // down first, then by name
    var waiting: [String] = []         // titles of what waits for approval (from the app's last load)
    var updates: [String] = []         // containers with updates waiting, "name (n)" (from the app's last load)
    var updatesKnown = false

    var errors: Int { problems.filter { $0.level == "error" }.count }

    /// From the server's answers. `infra` is optional: a widget refreshing itself skips that large answer and keeps
    /// the lists the app saved.
    static func make(status: JSON, overview: JSON, infra: JSON = .null, keeping old: WidgetSnapshot? = nil) -> WidgetSnapshot {
        var s = WidgetSnapshot()
        if let t = status.title.str, !t.isEmpty { s.title = t }
        s.problems = overview.needs_attention.arr.map { Line(level: $0.level.str ?? "warn", text: $0["text"].text) }
        let c = overview.counts
        let mons = status.monitors.arr
        s.sitesUp = c.monitors_up.int ?? mons.filter { $0.status.str == "up" && !$0.paused.flag }.count
        s.sitesDown = c.monitors_down.int ?? mons.filter { $0.status.str == "down" && !$0.paused.flag }.count
        s.sitesTotal = mons.filter { !$0.paused.flag }.count
        s.agentsOnline = c.agents_online.int ?? 0
        s.agentsTotal = c.agents_total.int ?? 0
        s.approvals = c.approvals_waiting.int ?? 0
        s.backupProblems = c.backup_problems.int ?? 0
        s.sites = mons.map { Site(name: $0.name.text, status: $0.status.str ?? "pending", paused: $0.paused.flag, uptime24: $0.uptime["24h"].num) }
            .sorted { a, b in
                func rank(_ x: Site) -> Int { x.paused ? 2 : x.status == "down" ? 0 : 1 }
                return rank(a) != rank(b) ? rank(a) < rank(b) : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        if infra.isNull {
            s.waiting = old?.waiting ?? []; s.updates = old?.updates ?? []; s.updatesKnown = old?.updatesKnown ?? false
            if s.approvals == 0 { s.waiting = [] }
        } else {
            for a in infra.agents.arr {
                for p in a.report.pending.arr where a.decisions[p.id.text].isNull { s.waiting.append(p.summary.text) }
                for ct in a.report.containers.arr { if let n = ct.updates.count.int, n > 0 { s.updates.append("\(ct.name.text) (\(n))") } }
            }
            s.waiting = Array(s.waiting.filter { !$0.isEmpty }.prefix(8)); s.updates = Array(s.updates.prefix(12)); s.updatesKnown = true
        }
        return s
    }

    static let sample: WidgetSnapshot = {
        var s = WidgetSnapshot()
        s.problems = [Line(level: "warn", text: "pve1 needs a reboot to finish updates")]
        s.sitesUp = 12; s.sitesTotal = 12; s.agentsOnline = 2; s.agentsTotal = 2; s.approvals = 1
        s.sites = [("example.com", 100.0), ("Media server", 99.9), ("Git", 99.97), ("Backups", 100.0), ("Home page", 99.8), ("VPN", 100.0)].map { Site(name: $0.0, status: "up", paused: false, uptime24: $0.1) }
        s.waiting = ["Reboot pve1 (new kernel)"]; s.updates = ["web (3)", "db (1)"]; s.updatesKnown = true
        return s
    }()
}

enum WidgetStore {
    /// The app group both targets share. An app re-signed for sideloading gets a group under another name, written
    /// in its provisioning profile, so that one is looked up when the usual name does not exist.
    static let groupID: String = {
        let wanted = "group.dev.webmgr.homelabstatus"
        if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: wanted) != nil { return wanted }
        return profileGroups().first { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) != nil } ?? wanted
    }()

    private static func profileGroups() -> [String] {
        // Widgets run from HomelabStatus.app/PlugIns/X.appex: both bundles carry a profile.
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let from = data.range(of: Data("<?xml".utf8)), let to = data.range(of: Data("</plist>".utf8), in: from.lowerBound..<data.endIndex),
              let plist = (try? PropertyListSerialization.propertyList(from: data.subdata(in: from.lowerBound..<to.upperBound), format: nil)) as? [String: Any],
              let ent = plist["Entitlements"] as? [String: Any] else { return [] }
        return ent["com.apple.security.application-groups"] as? [String] ?? []
    }

    /// nil when the app group is not available (an unsigned build): then there are no widgets to feed.
    static var folder: URL? { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID) }
    private static func file(_ name: String) -> URL? { folder?.appendingPathComponent(name) }

    private static func write(_ data: Data, to name: String) {
        guard var url = file(name) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var v = URLResourceValues(); v.isExcludedFromBackup = true
        try? url.setResourceValues(v)
    }

    static func save(_ s: WidgetSnapshot) { if let d = try? JSONEncoder().encode(s) { write(d, to: "widget-snapshot.json") } }
    static func load() -> WidgetSnapshot? {
        guard let url = file("widget-snapshot.json"), let d = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(WidgetSnapshot.self, from: d)
    }

    /// The server and the paired device's token, so a widget can refresh by itself. Kept in the app group's folder
    /// (this app's sandbox, not in backups), because a widget extension cannot read the app's own Keychain item.
    struct Link: Codable { var server: URL; var token: String }
    static func saveLink(_ l: Link?, keepSnapshot: Bool = false) {
        guard let l, let d = try? JSONEncoder().encode(l) else {
            // No link (signed in with the server's password): the widgets show what the app last loaded.
            if keepSnapshot { if let u = file("widget-link.json") { try? FileManager.default.removeItem(at: u) } } else { clear() }
            return
        }
        write(d, to: "widget-link.json")
    }
    static func loadLink() -> Link? {
        guard let url = file("widget-link.json"), let d = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Link.self, from: d)
    }
    /// Signed out or unpaired: the widgets go back to "Open the app to pair".
    static func clear() {
        for n in ["widget-link.json", "widget-snapshot.json"] { if let u = file(n) { try? FileManager.default.removeItem(at: u) } }
    }

    enum Refresh { case fresh(WidgetSnapshot), unchanged, unpaired }

    /// A widget's own refresh: two small answers from the paired server. Any failure keeps what is saved
    /// (its time shows how old it is); only the server's "revoked" forgets the pairing here.
    static func refresh() async -> Refresh {
        guard let link = loadLink() else { return load() == nil ? .unpaired : .unchanged }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 12; cfg.httpCookieAcceptPolicy = .never; cfg.httpShouldSetCookies = false
        let session = URLSession(configuration: cfg, delegate: NoRedirect(), delegateQueue: nil)
        func get(_ path: String) async -> (JSON, Int)? {
            guard let url = URL(string: path, relativeTo: link.server) else { return nil }
            var r = URLRequest(url: url)
            r.setValue("Bearer \(link.token)", forHTTPHeaderField: "Authorization")
            r.setValue("application/json", forHTTPHeaderField: "Accept")
            r.setValue("HomelabStatus-iOS-widget", forHTTPHeaderField: "User-Agent")
            guard let (data, resp) = try? await session.data(for: r), let http = resp as? HTTPURLResponse else { return nil }
            return (JSON.parse(data), http.statusCode)
        }
        guard let st = await get("api/app/status") else { return .unchanged }
        if st.1 == 401, st.0.revoked.flag { clear(); return .unpaired }
        guard st.1 == 200, st.0.authed.flag, let ov = await get("api/app/overview"), ov.1 == 200 else { return .unchanged }
        let snap = WidgetSnapshot.make(status: st.0, overview: ov.0, keeping: load())
        save(snap)
        return .fresh(snap)
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
    }
}
