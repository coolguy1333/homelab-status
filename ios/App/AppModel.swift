import Foundation
import SwiftUI
import WidgetKit
import UIKit

/// Everything the screens show, and every action they can take.
@MainActor
final class AppModel: ObservableObject {
    enum Phase: Equatable { case setup, signedOut, signedIn }

    @Published var phase: Phase = .setup
    @Published var serverText: String = UserDefaults.standard.string(forKey: "server") ?? ""
    @Published var signInKind: SignInKind?
    @Published var siteTitle: String = "Homelab Status"
    @Published var busy = false
    @Published var problem: String?          // shown on the sign-in screens
    @Published var notice: String?           // shown as an alert after an action

    @Published var status: JSON = .null      // /api/status: monitors, who is signed in, canControl
    @Published var overview: JSON = .null    // /api/overview: needs attention + counts
    @Published var infra: JSON = .null       // /api/infra: agents, containers, approvals, backups, services, chats
    @Published var schedule: JSON = .null
    @Published var ci: JSON = .null
    @Published var webmanager: JSON = .null
    @Published var servers: JSON = .null
    @Published var loadedAt: Date?
    @Published var loadError: String?

    private(set) var api: API?
    private var refreshing = false
    private var ticker: Task<Void, Never>?

    var canControl: Bool { status.canControl.flag }
    var agents: [JSON] { infra.agents.arr }
    var userName: String { status.user.email.str ?? status.user.name.str ?? "" }

    init() {
        if let url = AppModel.url(from: serverText) {
            let api = API(base: url)
            self.api = api
            self.signInKind = api.kind
            phase = api.signedIn ? .signedIn : .setup   // not signed in: start at the address and pairing code
        }
    }

    static func url(from text: String) -> URL? {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return nil }
        if !t.contains("://") { t = (AppModel.looksLocal(t) ? "http://" : "https://") + t }
        guard var parts = URLComponents(string: t), let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme), !(parts.host ?? "").isEmpty else { return nil }
        parts.query = nil; parts.fragment = nil
        if !parts.path.hasSuffix("/") { parts.path += "/" }
        return parts.url
    }

    /// An address on your own network (private IPv4, .local, or a bare name): those are usually plain http.
    static func looksLocal(_ address: String) -> Bool {
        let host = (address.components(separatedBy: "://").last ?? address).split(whereSeparator: { "/:".contains($0) }).first.map(String.init)?.lowercased() ?? ""
        if host.hasSuffix(".local") || (!host.contains(".") && !host.isEmpty) { return true }
        let n = host.split(separator: ".").compactMap { Int($0) }
        guard n.count == 4, host.split(separator: ".").count == 4 else { return false }
        return n[0] == 10 || n[0] == 127 || (n[0] == 192 && n[1] == 168) || (n[0] == 172 && (16...31).contains(n[1])) || (n[0] == 100 && (64...127).contains(n[1])) || (n[0] == 169 && n[1] == 254)
    }

    /// What the dashboard lists this device as. iOS only tells apps "iPhone" or "iPad", so the user can name it.
    static var defaultDeviceName: String { UIDevice.current.name }

    // MARK: sign-in

    /// Step 1: the server's address. Finds out which sign-in it uses.
    func connect() async {
        guard let url = AppModel.url(from: serverText) else { problem = "Enter your server's address, for example status.example.com."; return }
        busy = true; problem = nil
        defer { busy = false }
        let api = API(base: url)
        do {
            let found = try await api.probe()
            api.clearSignIn()
            self.api = api
            signInKind = found.kind
            if let t = found.title, !t.isEmpty { siteTitle = t }
            UserDefaults.standard.set(url.absoluteString, forKey: "server")
            serverText = url.absoluteString
            phase = .signedOut
        } catch { problem = error.localizedDescription }
    }

    /// The usual way in: the server's address and a pairing code from Settings > Phone app on the dashboard.
    func pair(code: String, name: String? = nil) async {
        guard let url = AppModel.url(from: serverText) else { problem = "Enter your server's address, for example status.example.com."; return }
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.filter({ $0.isLetter || $0.isNumber }).count == 8 else { problem = "The pairing code has 8 letters and numbers, like ABCD-EFGH."; return }
        busy = true; problem = nil
        defer { busy = false }
        let api = API(base: url)
        api.clearSignIn()
        do {
            let r = try await api.pair(code: code, deviceName: (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? AppModel.defaultDeviceName : name!)
            self.api = api
            signInKind = .device
            if let t = r.title.str, !t.isEmpty { siteTitle = t }
            UserDefaults.standard.set(url.absoluteString, forKey: "server")
            serverText = url.absoluteString
            await finishSignIn()
        } catch { problem = error.localizedDescription }
    }

    func signIn(password: String) async {
        guard let api else { return }
        busy = true; problem = nil
        defer { busy = false }
        do {
            try await api.signIn(password: password)
            await finishSignIn()
        } catch { problem = error.localizedDescription }
    }


    private func finishSignIn() async {
        guard let api else { return }
        do {
            let s = try await api.get("api/status")
            guard s.authed.flag else {
                api.clearSignIn()
                problem = "The server did not accept that sign-in."
                return
            }
            status = s
            phase = .signedIn
            await refresh()
        } catch APIError.signInNeeded, APIError.revoked {
            api.clearSignIn()
            problem = "The server did not accept that sign-in."
        } catch {
            // The sign-in itself worked (a pairing code is spent by now): a network blip here must not throw it
            // away. Go in; the next refresh loads the data.
            phase = .signedIn
            loadError = error.localizedDescription
        }
    }

    func signOut() async {
        let wasDevice = signInKind == .device
        await api?.signOut()
        clearData()
        problem = nil
        phase = wasDevice ? .setup : .signedOut
    }

    func forgetServer() async {
        await api?.signOut()
        api = nil; signInKind = nil
        UserDefaults.standard.removeObject(forKey: "server")
        clearData()
        phase = .setup
    }

    private func clearData() {
        status = .null; overview = .null; infra = .null; schedule = .null; ci = .null; webmanager = .null; servers = .null
        loadedAt = nil; loadError = nil
        WidgetStore.clear(); widgetShown = nil
        Alerts.reset(); Alerts.schedule()
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: widgets

    private var widgetShown: WidgetSnapshot?
    /// A widget tapped: the page to show (taken by the tab bar or sidebar).
    @Published var openPage: String?

    /// Give the widgets what was just loaded; redraw them only when it reads differently.
    private func feedWidgets() {
        guard let api else { return }
        var snap = WidgetSnapshot.make(status: status, overview: overview, infra: infra)
        WidgetStore.save(snap)
        WidgetStore.saveLink(api.widgetLink, keepSnapshot: true)
        snap.at = .distantPast
        if snap != widgetShown { widgetShown = snap; WidgetCenter.shared.reloadAllTimelines() }
        Task { await Alerts.take(snap, post: false) }   // the app is open: only remember what was seen
    }

    // MARK: loading

    private func handle(_ error: Error) {
        if case APIError.cancelled = error { return }
        var gone = false, revoked = false
        if case APIError.signInNeeded = error { gone = true }
        if case APIError.revoked = error { gone = true; revoked = true }
        if gone {
            api?.clearSignIn()
            clearData()
            // A paired device the server no longer knows was revoked on the dashboard: start again with a new code.
            problem = error.localizedDescription
            phase = revoked ? .setup : .signedOut
        } else {
            loadError = error.localizedDescription
        }
    }

    /// The three answers every main screen needs.
    func refresh() async {
        guard let api, phase == .signedIn, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            async let s = api.get("api/status")
            async let o = api.get("api/overview")
            async let i = api.get("api/infra")
            let (st, ov, inf) = try await (s, o, i)
            guard api === self.api, phase == .signedIn else { return }   // signed out or changed server meanwhile
            guard st.authed.flag else { throw api.kind == .device ? APIError.server("The server did not accept this device just now.") : APIError.signInNeeded }
            status = st; overview = ov; infra = inf
            if let t = st.title.str, !t.isEmpty { siteTitle = t }
            loadedAt = Date(); loadError = nil
            feedWidgets()
        } catch { handle(error) }
    }

    func load(_ keyPath: ReferenceWritableKeyPath<AppModel, JSON>, _ path: String) async {
        guard let api, phase == .signedIn else { return }
        do {
            let r = try await api.get(path)
            guard api === self.api, phase == .signedIn else { return }
            self[keyPath: keyPath] = r
        } catch { handle(error) }
    }

    func fetch(_ path: String) async -> JSON {
        guard let api, phase == .signedIn else { return .null }
        do { return try await api.get(path) } catch {
            handle(error)
            if case APIError.cancelled = error { return .null }
            return .object(["error": .string(error.localizedDescription)])   // so a page can stop saying "Loading…"
        }
    }

    /// Refresh every 30 s while the app is in front.
    func startTicking() {
        ticker?.cancel()
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
    }
    func stopTicking() { ticker?.cancel(); ticker = nil }

    // MARK: actions (the server checks every one again: only people who may control get through)

    /// Runs an action, then says what happened and reloads.
    func act(_ done: String, _ method: String, _ path: String, body: [String: Any]? = nil, timeout: TimeInterval? = nil) async {
        guard let api else { return }
        do {
            try await api.call(method, path, body: body, timeout: timeout)
            notice = done
            await refresh()
        } catch APIError.cancelled {
        } catch APIError.signInNeeded { handle(APIError.signInNeeded)
        } catch APIError.revoked { handle(APIError.revoked)
        } catch { notice = error.localizedDescription }
    }

    func decide(agent: String, id: String, approve: Bool) async {
        await act(approve ? "Approved. The agent picks it up within a minute." : "Denied.", "POST", "api/infra/\(agent)/decision", body: ["id": id, "decision": approve ? "approve" : "deny"])
    }

    func containerAction(agent: String, type: String, vmid: Int?) async {
        var body: [String: Any] = ["type": type]
        if let vmid { body["vmid"] = vmid }
        await act("Sent to \(agent). It shows under Activity when done.", "POST", "api/infra/\(agent)/actions", body: body)
    }

    func checkNow(monitor id: String) async { await act("Checked.", "POST", "api/monitors/\(id)/check", timeout: 150) /* a slow check with retries takes a while */ }
    func setPaused(monitor id: String, _ paused: Bool) async { await act(paused ? "Paused." : "Resumed.", "PUT", "api/monitors/\(id)", body: ["paused": paused]) }
    func ask(agent: String, text: String) async { await act("Sent. The answer appears here when the agent has it.", "POST", "api/infra/\(agent)/tasks", body: ["text": text]) }
    func runNow(job: Int) async { await act("Starting a runner for it.", "POST", "api/ci/promote", body: ["job": job]); await load(\.ci, "api/ci") }
}
