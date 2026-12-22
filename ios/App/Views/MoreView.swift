import SwiftUI

/// The pages that don't fit the tab bar.
struct MoreView: View {
    @EnvironmentObject var model: AppModel
    @State private var path: [String] = DebugLaunch.morePage.map { [$0] } ?? []

    static let pages: [(id: String, title: String, icon: String)] = [
        ("backups", "Backups", "externaldrive"), ("schedule", "Schedule", "calendar"), ("webmanager", "WebManager", "globe"),
        ("ci", "Local CI", "hammer"), ("ask", "Ask agents", "bubble.left.and.bubble.right"), ("activity", "Activity", "list.bullet"),
        ("logs", "Logs", "terminal"), ("servers", "Servers", "server.rack"),
    ]

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    ForEach(MoreView.pages, id: \.id) { p in NavigationLink(value: p.id) { Label(p.title, systemImage: p.icon) } }
                }
                Section {
                    NavigationLink(value: "account") { Label("Account", systemImage: "person.crop.circle") }
                } footer: {
                    Text("\(model.siteTitle) \(model.status.version.text) · signed in as \(model.userName)\(model.canControl ? "" : " (view only)")")
                }
            }
            .navigationTitle("More")
            .navigationDestination(for: String.self) { id in MoreView.page(id) }
        }
    }

    @ViewBuilder static func page(_ id: String) -> some View {
        switch id {
        case "backups": BackupsView()
        case "schedule": ScheduleView()
        case "webmanager": WebManagerView()
        case "ci": CIView()
        case "ask": AskView()
        case "activity": ActivityView()
        case "logs": LogsView()
        case "servers": ServersView()
        #if DEBUG
        case "widgets": WidgetPreviewPage()
        #endif
        default: AccountView()
        }
    }
}

struct AccountView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var lock: AppLock

    var body: some View {
        List {
            Section("Signed in") {
                LabeledContent("Server", value: model.api?.base.host ?? "—")
                LabeledContent("As", value: model.userName.isEmpty ? "—" : model.userName)
                LabeledContent("Sign-in", value: model.signInKind == .device ? "Paired with a code" : "Admin password")
                LabeledContent("Can control", value: model.canControl ? "yes" : "no, view only")
                LabeledContent("App lock", value: lock.deviceHasLock ? "\(AppLock.kindName), every time" : "off: this device has no passcode")
            }
            Section {
                Button(model.signInKind == .device ? "Unpair this device" : "Sign out", role: .destructive) { Task { await model.signOut() } }
                Button("Use another server", role: .destructive) { Task { await model.forgetServer() } }
            } footer: {
                Text(model.signInKind == .device ? "Unpairing ends this device's access and takes it off the list in Settings on the dashboard."
                     : "Signing out ends this session on the server.")
            }
            AlertSettings()
            Section("About") {
                LabeledContent("App", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—")
                LabeledContent("Server version", value: model.status.version.text)
            }
        }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct BackupsView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        List {
            // Every agent reports the same backup server: show each once.
            let pbs = Dictionary(model.agents.flatMap { $0.report.backups.pbs.arr }.map { ("\($0.storage.text)@\($0.server.text)", $0) }, uniquingKeysWith: { a, _ in a }).values.sorted { $0.storage.text < $1.storage.text }
            ForEach(Array(pbs.enumerated()), id: \.offset) { _, p in
                Section("Backup server") {
                    HStack { StatusDot(tone: p.reachable.flag ? .good : .bad); Text(p.storage.text).font(.headline); Spacer(); Text(p.server.text).font(.footnote).foregroundStyle(.secondary) }
                    Meter(label: p.datastore.str ?? "Datastore", fraction: Fmt.frac(p.used.num, p.total.num), detail: "\(Fmt.bytes(p.used.num)) of \(Fmt.bytes(p.total.num))")
                    LabeledContent("Backups", value: "\(p.count.text) · \(p.guests.text) guests")
                    LabeledContent("In the last 24 h", value: p.last24h.text)
                    LabeledContent("Verified", value: "\(p.verifiedOk.text) ok · \(p.verifyFailed.text) failed · \(p.unverified.text) not yet")
                    LabeledContent("Newest", value: Fmt.ago(p.last.date))
                    if (p.staleGuests.int ?? 0) > 0 { Label("\(p.staleGuests.text) guest(s) with no backup in 3 days", systemImage: "exclamationmark.triangle").foregroundStyle(Color.warnText) }
                }
            }
            Section("Guests") {
                let guests = model.agents.flatMap { a in (a.report.containers.arr + a.report.vms.arr).map { (a.report.host.node.str ?? a.name.text, $0) } }
                if guests.isEmpty { EmptyNote(text: model.infra.isNull ? "Loading…" : "No guests reported.") }
                ForEach(Array(guests.enumerated()), id: \.offset) { _, x in
                    let (host, g) = x
                    let last = g.backup.last.t.date
                    let stale = last.map { Date().timeIntervalSince($0) > 26 * 3600 } ?? true
                    InfoRow(tone: stale ? .bad : .good, title: "\(g.name.text) \(g.vmid.text)", subtitle: "\(host) · \(g.backup.count.int ?? 0) kept · \(Fmt.bytes(g.backup.size.num))", trailing: last == nil ? "never" : Fmt.ago(last))
                }
            }
            Section("Backup jobs") {
                ForEach(model.infra.backups.jobs.arr, id: \.key.text) { j in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack { StatusDot(tone: j.enabled.flag ? .good : .idle); Text(j.name.str ?? j.id.text).font(.body.weight(.semibold)); if j.managed.flag { Pill(text: "plan", tone: .good) } }
                        Text("\(j.scheduleText.str ?? j.schedule.text)\(j.enabled.flag ? "" : " · disabled")").font(.footnote).foregroundStyle(.secondary)
                        if let next = j.nextRuns[0].date, j.enabled.flag { Text("Next \(Fmt.when(next)) · to \(j.storage.text)").font(.footnote).foregroundStyle(.secondary) }
                        ForEach(Array(j.lastRuns.arr.enumerated()), id: \.offset) { _, r in
                            Text("\(r.host.text): \(r.status.str ?? "running") \(Fmt.ago(r.t.date))\(r.duration.num.map { ", took \(Fmt.span(Int($0 / 1000)))" } ?? "")").font(.footnote)
                                .foregroundStyle(r.status.str == nil || r.status.str == "OK" ? Color.secondary : Color.badText)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
            Section("Recent runs") {
                let tasks = model.agents.flatMap { a in a.report.backups.tasks.arr.map { (a.report.host.node.str ?? a.name.text, $0) } }.sorted { ($0.1.t.num ?? 0) > ($1.1.t.num ?? 0) }
                ForEach(Array(tasks.prefix(20).enumerated()), id: \.offset) { _, x in
                    InfoRow(tone: x.1.status.str == "OK" ? .good : x.1.status.str == "running" ? .warn : .bad,
                            title: "\(x.0) \(x.1.vmid.int.map { "guest \($0)" } ?? "backup job")", subtitle: x.1.status.str == "OK" ? nil : x.1.status.str, trailing: Fmt.ago(x.1.t.date))
                }
            }
            Section {
                let plan = model.infra.backupPlan
                LabeledContent("Backup plan", value: plan.enabled.flag ? "on" : plan.saved.flag ? "saved, off" : "off")
            } footer: { Text("The backup plan is changed on the website.") }
        }
        .navigationTitle("Backups")
        .refreshable { await model.refresh() }
    }
}

/// Account > Notifications: what this device announces (App/Alerts.swift).
struct AlertSettings: View {
    @EnvironmentObject var model: AppModel
    @AppStorage("alerts.on") private var on = false
    @AppStorage("alerts.sites") private var sites = true
    @AppStorage("alerts.problems") private var problems = true
    @AppStorage("alerts.approvals") private var approvals = true
    @AppStorage("alerts.warnings") private var warnings = false
    @State private var denied = false

    var body: some View {
        Section {
            Toggle("Notifications", isOn: $on)
                .onChange(of: on) { _, now in
                    guard now else { Alerts.schedule(); return }
                    Task {
                        if await Alerts.askPermission() { denied = false; Alerts.schedule() } else { denied = true; on = false }
                    }
                }
            if on {
                Toggle(Alerts.Kind.sites.title, isOn: $sites)
                Toggle(Alerts.Kind.problems.title, isOn: $problems)
                Toggle(Alerts.Kind.approvals.title, isOn: $approvals)
                Toggle(Alerts.Kind.warnings.title, isOn: $warnings)
            }
        } header: {
            Text("Notifications")
        } footer: {
            if denied {
                Text("Notifications are turned off for this app in the iPhone's Settings. Allow them there, then switch this on.")
            } else if model.signInKind != .device {
                Text("Needs a device paired with a code: a password sign-in can't be checked in the background.")
            } else {
                Text("This device checks your server in the background when iOS allows it, usually every 15 minutes to a few hours, so these are not instant. They show on the lock screen.")
            }
        }
    }
}

#if DEBUG
import WidgetKit

/// The simulator used for screenshots cannot place widgets: `-screen widgets` draws them here at their real sizes
/// (`-wsample YES` with made-up data, else with what the server just said).
struct WidgetPreviewPage: View {
    @EnvironmentObject var model: AppModel
    private var snap: WidgetSnapshot? {
        if UserDefaults.standard.bool(forKey: "wsample") { return .sample }
        if UserDefaults.standard.bool(forKey: "wnone") { return nil }
        return model.loadedAt == nil ? nil : WidgetSnapshot.make(status: model.status, overview: model.overview, infra: model.infra)
    }
    private func box<V: View>(_ w: CGFloat, _ h: CGFloat, @ViewBuilder _ v: () -> V) -> some View {
        v().padding(16).frame(width: w, height: h).background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
    private func lockBox<V: View>(_ w: CGFloat, _ h: CGFloat, @ViewBuilder _ v: () -> V) -> some View {
        v().frame(width: w, height: h).padding(6).background(Color(.systemGray3), in: RoundedRectangle(cornerRadius: 12)).foregroundStyle(.white)
    }
    var body: some View {
        let page = UserDefaults.standard.integer(forKey: "wpage")
        ScrollView {
            VStack(spacing: 14) {
                if page == 2 {
                    box(364, 382) { StatusView(snap: snap, family: .systemLarge) }
                    box(364, 382) { UptimeWidgetView(snap: snap, family: .systemLarge) }
                } else if page == 1 {
                    box(364, 170) { UptimeWidgetView(snap: snap, family: .systemMedium) }
                    box(364, 170) { UpdatesWidgetView(snap: snap, family: .systemMedium) }
                    HStack(spacing: 14) {
                        box(170, 170) { UptimeWidgetView(snap: snap, family: .systemSmall) }
                        box(170, 170) { UpdatesWidgetView(snap: snap, family: .systemSmall) }
                    }
                } else {
                    HStack(spacing: 14) {
                        box(170, 170) { StatusView(snap: snap, family: .systemSmall) }
                        VStack(spacing: 8) {
                            lockBox(160, 72) { StatusView(snap: snap, family: .accessoryRectangular) }
                            HStack { lockBox(72, 72) { StatusView(snap: snap, family: .accessoryCircular) }; Spacer() }
                        }.frame(width: 172)
                    }
                    lockBox(300, 22) { StatusView(snap: snap, family: .accessoryInline) }
                    box(364, 170) { StatusView(snap: snap, family: .systemMedium) }
                }
            }
            .padding(.vertical)
            .frame(maxWidth: .infinity)
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle("Widgets")
        .navigationBarTitleDisplayMode(.inline)
    }
}
#endif
