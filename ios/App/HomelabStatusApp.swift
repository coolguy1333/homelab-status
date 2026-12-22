import SwiftUI
import UserNotifications

@main
struct HomelabStatusApp: App {
    @StateObject private var model = AppModel()
    @StateObject private var lock = AppLock()
    @Environment(\.scenePhase) private var scenePhase

    init() {
        Alerts.register()
        UNUserNotificationCenter.current().delegate = AlertTaps.shared
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .environmentObject(lock)
                .task { AlertTaps.shared.open = { model.openPage = $0 }; await DebugLaunch.apply(to: model) }
                // A tapped widget: homelabstatus://open/<page>. Only the page name is taken, and the lock still asks first.
                .onOpenURL { url in
                    guard url.scheme == "homelabstatus", url.host == "open", let page = url.pathComponents.last, ["overview", "updates", "uptime"].contains(page) else { return }
                    model.openPage = page
                }
                // Locked on every start and every return from the background (AppLock.swift). Leaving the app
                // locks it at once, so the app switcher never shows a page; coming back asks for Face ID.
                .onChange(of: scenePhase, initial: true) { _, phase in
                    if phase == .background { lock.lock(); Alerts.schedule() }
                    if phase == .active, lock.locked { Task { await lock.unlock() } }
                    tick()
                }
                .onChange(of: model.phase) { _, _ in tick() }
                .onChange(of: lock.locked) { _, _ in tick() }
        }
    }
}

extension HomelabStatusApp {
    /// Load and refresh only while the app is in front, signed in and unlocked.
    @MainActor fileprivate func tick() {
        if scenePhase == .active, model.phase == .signedIn, !lock.locked { model.startTicking() } else { model.stopTicking() }
    }
}

struct RootView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var lock: AppLock
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch model.phase {
            case .setup: ServerSetupView()
            case .signedOut: SignInView()
            // Nothing of the signed-in app exists while it is locked; in the app switcher (inactive) it is covered.
            case .signedIn:
                if lock.locked { LockScreen() } else {
                    Group { if UIDevice.current.userInterfaceIdiom == .pad { PadRoot() } else { MainTabs() } }
                        .overlay { if scenePhase != .active { LockScreen().allowsHitTesting(false) } }
                }
            }
        }
        .animation(.default, value: model.phase)
        .alert("Homelab Status", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.notice ?? "") }
    }
}

struct MainTabs: View {
    @EnvironmentObject var model: AppModel
    @State private var tab = DebugLaunch.screen ?? "overview"

    var body: some View {
        TabView(selection: $tab) {
            NavigationStack { OverviewView(tab: $tab) }
                .tabItem { Label("Overview", systemImage: "square.grid.2x2") }.tag("overview")
                .badge(model.overview.needs_attention.arr.filter { $0.level.str == "error" }.count)
            NavigationStack { GuestsView() }
                .tabItem { Label("CTs & VMs", systemImage: "shippingbox") }.tag("guests")
            NavigationStack { UpdatesView() }
                .tabItem { Label("Updates", systemImage: "arrow.triangle.2.circlepath") }.tag("updates")
                .badge(model.overview.counts.approvals_waiting.int ?? 0)
            NavigationStack { UptimeView() }
                .tabItem { Label("Uptime", systemImage: "waveform.path.ecg") }.tag("uptime")
                .badge(model.status.counts.down.int ?? 0)
            MoreView()
                .tabItem { Label("More", systemImage: "ellipsis.circle") }.tag("more")
        }
        .modifier(PadTabs())
        .onAppear { take(model.openPage) }
        .onChange(of: model.openPage) { _, p in take(p) }
    }

    private func take(_ p: String?) { if let p { tab = p; model.openPage = nil } }
}

/// iPad: every page in a sidebar (the tab bar has no room for them), the page beside it.
struct PadRoot: View {
    @EnvironmentObject var model: AppModel
    @State private var page: String? = UserDefaults.standard.string(forKey: "screen").flatMap { PadRoot.all.contains($0) ? $0 : nil } ?? "overview"

    static let main: [(id: String, title: String, icon: String)] = [
        ("overview", "Overview", "square.grid.2x2"), ("guests", "CTs & VMs", "shippingbox"),
        ("updates", "Updates", "arrow.triangle.2.circlepath"), ("uptime", "Uptime", "waveform.path.ecg"),
    ]
    static let all = main.map(\.id) + MoreView.pages.map(\.id) + ["account"]

    private func badge(_ id: String) -> Int {
        switch id {
        case "overview": return model.overview.needs_attention.arr.filter { $0.level.str == "error" }.count
        case "updates": return model.overview.counts.approvals_waiting.int ?? 0
        case "uptime": return model.status.counts.down.int ?? 0
        default: return 0
        }
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $page) {
                Section { ForEach(PadRoot.main, id: \.id) { p in Label(p.title, systemImage: p.icon).badge(badge(p.id)).tag(p.id) } }
                Section { ForEach(MoreView.pages, id: \.id) { p in Label(p.title, systemImage: p.icon).tag(p.id) } }
                Section { Label("Account", systemImage: "person.crop.circle").tag("account") }
            }
            .navigationTitle(model.siteTitle)
            .onAppear { if let p = model.openPage { page = p; model.openPage = nil } }
            .onChange(of: model.openPage) { _, p in if let p { page = p; model.openPage = nil } }
        } detail: {
            NavigationStack {
                Group {
                    switch page ?? "overview" {
                    case "guests": GuestsView()
                    case "updates": UpdatesView()
                    case "uptime": UptimeView()
                    case "account": AccountView()
                    case "overview": OverviewView(tab: Binding(get: { page ?? "overview" }, set: { page = $0 == "more" ? "activity" : $0 }))
                    default: MoreView.page(page ?? "")
                    }
                }
                .frame(maxWidth: 820)
                .frame(maxWidth: .infinity)
                .background(Color(.systemGroupedBackground))
            }
            .id(page)
        }
    }
}

/// Debug builds can be started straight on a screen and signed in to a test server, for screenshots in the
/// simulator (which has no taps over ssh): `-server http://10.0.2.2:18765 -password secret -screen backups`.
enum DebugLaunch {
    static var screen: String? {
        #if DEBUG
        let s = UserDefaults.standard.string(forKey: "screen")
        return s.map { ["overview", "guests", "updates", "uptime"].contains($0) ? $0 : "more" }
        #else
        return nil
        #endif
    }
    static var code: String? {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-code") ? UserDefaults.standard.string(forKey: "code") : nil
        #else
        return nil
        #endif
    }
    static var morePage: String? {
        #if DEBUG
        let s = UserDefaults.standard.string(forKey: "screen")
        return s.flatMap { ["overview", "guests", "updates", "uptime", "more", "signin", "setup", "pair"].contains($0) ? nil : $0 }
        #else
        return nil
        #endif
    }
    @MainActor static func apply(to model: AppModel) async {
        #if DEBUG
        let d = UserDefaults.standard
        if d.string(forKey: "screen") == "setup" { await model.forgetServer(); return }
        guard let server = d.string(forKey: "server"), ProcessInfo.processInfo.arguments.contains("-server") else { return }
        model.serverText = server
        if d.string(forKey: "screen") == "pair" { return }
        if let c = code { await model.pair(code: c); return }
        await model.connect()
        if d.string(forKey: "screen") == "signin" { return }
        if let p = d.string(forKey: "password"), ProcessInfo.processInfo.arguments.contains("-password") { await model.signIn(password: p) }
        #endif
    }
}

/// On an iPad the tabs sit at the top and can open as a sidebar (iPadOS 18+); iPhones keep the bottom bar.
private struct PadTabs: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) { content.tabViewStyle(.sidebarAdaptable) } else { content }
    }
}
