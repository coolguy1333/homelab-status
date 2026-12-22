// Checks App/AlertLogic.swift on a Mac, without Xcode:
//   swiftc -parse-as-library -o /tmp/alert-logic App/JSON.swift Shared/WidgetData.swift App/AlertLogic.swift Tests/alert-logic.swift && /tmp/alert-logic
import Foundation

@main
struct AlertLogicTests {
    static var failed = 0
    static func check(_ ok: Bool, _ what: String) { if !ok { failed += 1; print("FAIL: \(what)") } }

    static func snap(down: [String] = [], up: [String] = ["a.example"], problems: [(String, String)] = [], approvals: Int = 0, waiting: [String] = []) -> WidgetSnapshot {
        var s = WidgetSnapshot()
        s.sites = down.map { .init(name: $0, status: "down", paused: false, uptime24: nil) } + up.map { .init(name: $0, status: "up", paused: false, uptime24: 100) }
        s.sitesUp = up.count; s.sitesDown = down.count; s.sitesTotal = up.count + down.count
        s.problems = problems.map { .init(level: $0.0, text: $0.1) }
        s.approvals = approvals; s.waiting = waiting
        return s
    }

    static func main() {
        let all = Alerts.Settings(on: true, kinds: [.sites, .problems, .approvals])
        // The first look only records.
        var r = Alerts.diff(old: .init(), snap: snap(down: ["b.example"], problems: [("error", "Agent x offline — last report 6 h ago")], approvals: 2), settings: all)
        check(r.notes.isEmpty && r.state.primed && r.state.down == ["b.example"], "first look is quiet")
        let base = r.state
        // The same problem an hour later is not new.
        r = Alerts.diff(old: base, snap: snap(down: ["b.example"], problems: [("error", "Agent x offline — last report 7 h ago")], approvals: 2), settings: all)
        check(r.notes.isEmpty, "same state, other numbers: quiet")
        // A site goes down, a new problem appears, one more approval.
        r = Alerts.diff(old: base, snap: snap(down: ["b.example", "c.example"], problems: [("error", "Agent x offline — last report 7 h ago"), ("error", "2 backup runs failed on pve1 in the last 24 h"), ("warn", "pve1 storage local is 91% full")], approvals: 3, waiting: ["Reboot pve1"]), settings: all)
        check(r.notes.count == 3, "three notes, got \(r.notes.count)")
        check(r.notes.contains { $0.title == "c.example is down" && $0.important && $0.page == "uptime" }, "site down")
        check(r.notes.contains { $0.title == "Problem" && $0.body.contains("backup runs failed") && $0.important }, "new problem")
        check(r.notes.contains { $0.page == "updates" && $0.body == "Reboot pve1 and 2 more" && !$0.important }, "approvals")
        check(!r.notes.contains { $0.title.contains("arning") }, "warnings are off")
        // Back up: only when the site is seen up again (not when it was paused or removed).
        r = Alerts.diff(old: base, snap: snap(up: ["a.example", "b.example"], approvals: 2), settings: all)
        check(r.notes.count == 1 && r.notes[0].title == "b.example is back up" && !r.notes[0].important, "back up")
        r = Alerts.diff(old: base, snap: snap(approvals: 2), settings: all)
        check(r.notes.isEmpty, "a removed site is not 'back up'")
        // Fewer approvals: quiet, and the count follows, so the next one is announced.
        r = Alerts.diff(old: base, snap: snap(down: ["b.example"], approvals: 0), settings: all)
        check(r.notes.isEmpty && r.state.approvals == 0, "approvals dropped")
        // Switched off: nothing, but the state still follows.
        r = Alerts.diff(old: base, snap: snap(down: ["b.example", "c.example"], approvals: 5), settings: .init(on: false, kinds: [.sites, .approvals]))
        check(r.notes.isEmpty && r.state.down.count == 2, "off is quiet")
        // Warnings on.
        r = Alerts.diff(old: base, snap: snap(down: ["b.example"], problems: [("warn", "pve1 storage local is 91% full")], approvals: 2), settings: .init(on: true, kinds: [.warnings]))
        check(r.notes.count == 1 && r.notes[0].title == "Warning" && !r.notes[0].important, "warning")
        print(failed == 0 ? "alert logic: all checks pass" : "alert logic: \(failed) failed")
        exit(failed == 0 ? 0 : 1)
    }
}
