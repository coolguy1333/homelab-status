import Foundation

/// What the notifications announce: the part with no iOS in it (Tests/alert-logic.swift runs it on a Mac).
enum Alerts {
    enum Kind: String, CaseIterable, Identifiable {
        case sites, problems, approvals, warnings
        var id: String { rawValue }
        var title: String {
            switch self {
            case .sites: return "Sites down and back up"
            case .problems: return "Problems"
            case .approvals: return "Approvals waiting"
            case .warnings: return "Warnings"
            }
        }
        var onByDefault: Bool { self != .warnings }
        var key: String { "alerts.\(rawValue)" }
    }

    struct Settings: Equatable {
        var on = false                       // the main switch: nothing is announced until the person turns it on
        var kinds: Set<Kind> = []
        static func load(_ d: UserDefaults = .standard) -> Settings {
            Settings(on: d.bool(forKey: "alerts.on"), kinds: Set(Kind.allCases.filter { d.object(forKey: $0.key) as? Bool ?? $0.onByDefault }))
        }
    }

    /// What has been announced already.
    struct State: Codable, Equatable {
        var primed = false                   // false: the next look only records, so turning this on is quiet
        var down: [String] = []
        var problems: [String] = []          // keys of error and warning lines
        var approvals = 0
    }

    struct Note: Equatable {
        var title: String, body: String, page: String, important: Bool
    }

    /// The same problem reads differently over time ("last report 6 h ago"): compare without the numbers.
    static func key(_ text: String) -> String { text.replacingOccurrences(of: "[0-9]+", with: "#", options: .regularExpression) }

    /// Pure: what to announce for this snapshot, and the state to keep.
    static func diff(old: State, snap: WidgetSnapshot, settings: Settings) -> (notes: [Note], state: State) {
        var new = State(primed: true)
        new.down = snap.sites.filter { $0.status == "down" && !$0.paused }.map(\.name)
        new.problems = snap.problems.filter { $0.level == "error" || $0.level == "warn" }.map { key($0.text) }
        new.approvals = snap.approvals
        guard old.primed, settings.on else { return ([], new) }
        var notes: [Note] = []
        if settings.kinds.contains(.sites) {
            let wentDown = new.down.filter { !old.down.contains($0) }
            let cameBack = old.down.filter { n in !new.down.contains(n) && snap.sites.contains { $0.name == n && $0.status == "up" && !$0.paused } }
            if !wentDown.isEmpty { notes.append(Note(title: wentDown.count == 1 ? "\(wentDown[0]) is down" : "\(wentDown.count) sites are down", body: wentDown.count == 1 ? "\(snap.sitesUp) of \(snap.sitesTotal) sites are up." : wentDown.prefix(6).joined(separator: ", "), page: "uptime", important: true)) }
            if !cameBack.isEmpty { notes.append(Note(title: cameBack.count == 1 ? "\(cameBack[0]) is back up" : "\(cameBack.count) sites are back up", body: cameBack.count == 1 ? "\(snap.sitesUp) of \(snap.sitesTotal) sites are up." : cameBack.prefix(6).joined(separator: ", "), page: "uptime", important: false)) }
        }
        for (level, kind) in [("error", Kind.problems), ("warn", Kind.warnings)] where settings.kinds.contains(kind) {
            let fresh = snap.problems.filter { $0.level == level && !old.problems.contains(key($0.text)) }
            if fresh.count == 1 { notes.append(Note(title: level == "error" ? "Problem" : "Warning", body: fresh[0].text, page: "overview", important: level == "error")) }
            else if fresh.count > 1 { notes.append(Note(title: level == "error" ? "\(fresh.count) new problems" : "\(fresh.count) new warnings", body: fresh.prefix(4).map(\.text).joined(separator: "\n"), page: "overview", important: level == "error")) }
        }
        if settings.kinds.contains(.approvals), new.approvals > old.approvals {
            let first = snap.waiting.first.map { new.approvals == 1 ? $0 : "\($0) and \(new.approvals - 1) more" }
            notes.append(Note(title: new.approvals == 1 ? "1 thing is waiting for your approval" : "\(new.approvals) things are waiting for your approval", body: first ?? "Open Updates to approve or deny.", page: "updates", important: false))
        }
        return (notes, new)
    }
}
