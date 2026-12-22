import SwiftUI

// MARK: Schedule

/// Everything that runs on a timer, soonest first (read only, like the site's Schedule tab).
struct ScheduleView: View {
    @EnvironmentObject var model: AppModel
    @State private var kind = "all"
    @State private var search = ""
    @State private var housekeeping = false

    var body: some View {
        let kinds = model.schedule.kinds.obj
        let jobs = model.schedule.jobs.arr.filter { j in
            let q = search.trimmingCharacters(in: .whitespaces).lowercased()
            return (kind == "all" || j.kind.str == kind) && (housekeeping || !j.housekeeping.flag)
                && (q.isEmpty || j.name.text.lowercased().contains(q) || j["where"].text.lowercased().contains(q))
        }.sorted { ($0.nextRuns[0].num ?? .infinity) < ($1.nextRuns[0].num ?? .infinity) }
        List {
            Section {
                Picker("Kind", selection: $kind) {
                    Text("All kinds").tag("all")
                    ForEach(kinds.keys.sorted(), id: \.self) { k in Text(kinds[k]?.text ?? k).tag(k) }
                }
                Toggle("System housekeeping", isOn: $housekeeping)
            }
            Section("\(jobs.count) jobs · times in \(model.schedule.tz.str ?? "host time")") {
                if jobs.isEmpty { EmptyNote(text: model.schedule.isNull ? "Loading…" : "No jobs match.") }
                ForEach(jobs.prefix(300), id: \.id.text) { j in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(j.name.text).font(.body.weight(.semibold))
                            Spacer()
                            if !j.enabled.flag { Pill(text: "off") }
                        }
                        Text([j.kindLabel.str ?? j.kind.text, j["where"].text].reduce(into: [String]()) { if !$1.isEmpty && !$0.contains($1) { $0.append($1) } }.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary)
                        Text(j.scheduleText.str ?? j.schedule.text).font(.footnote)
                        HStack {
                            if let n = j.nextRuns[0].date { HStack(spacing: 4) { Image(systemName: "clock"); Text(Fmt.ago(n)) }.font(.footnote).foregroundStyle(.secondary) }
                            Spacer()
                            if let l = j.lastRun.t.date {
                                Text("last \(Fmt.ago(l)) \(j.lastRun.status.text)").font(.footnote)
                                    .foregroundStyle(["OK", "ok", "", "running", "success"].contains(j.lastRun.status.text) ? Color.secondary : Color.badText)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .navigationTitle("Schedule")
        .searchable(text: $search, prompt: "Job or host")
        .task { await model.load(\.schedule, "api/schedule") }
        .refreshable { await model.load(\.schedule, "api/schedule") }
    }
}

// MARK: WebManager

struct WebManagerView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let wm = model.webmanager
        List {
            if wm.isNull {
                EmptyNote(text: "Loading…")
            } else if !wm.enabled.flag {
                EmptyNote(text: "Not set up: set WEBMANAGER_STATUS_URLS and WEBMANAGER_STATUS_TOKEN on the server.")
            } else {
                Section("Servers") {
                    ForEach(wm.servers.arr, id: \.url.text) { s in
                        let d = s.data.server
                        InfoRow(tone: s.reachable.flag ? .good : .bad, title: s.name.str ?? s.url.text,
                                subtitle: s.reachable.flag ? [d.role.str, d.version.str.map { "v\($0)" }].compactMap { $0 }.joined(separator: " · ") : (s.error.str ?? "not answering"),
                                trailing: Fmt.ago(s.checkedAt.date))
                    }
                }
                Section("Sites and apps") {
                    let sites = wm.sites.arr.sorted { $0.name.text.localizedCaseInsensitiveCompare($1.name.text) == .orderedAscending }
                    if sites.isEmpty { EmptyNote(text: "No sites.") }
                    ForEach(sites, id: \.id.text) { s in
                        let up: Tone = s.monitor.status.str.map { Tone.of(status: $0) } ?? Tone.of(status: s.status.str == "running" ? "up" : s.status.str)
                        InfoRow(tone: up, title: s.name.text,
                                subtitle: [s.kind.str, s.hostnames[0].str, s.status.str].compactMap { $0 }.joined(separator: " · "),
                                trailing: (s.monitor.uptime30d.num ?? s.uptime_30d.percent.num).map(Fmt.pct))
                    }
                }
            }
        }
        .navigationTitle("WebManager")
        .task { await model.load(\.webmanager, "api/webmanager") }
        .refreshable { await model.load(\.webmanager, "api/webmanager") }
    }
}

// MARK: Local CI

struct CIView: View {
    @EnvironmentObject var model: AppModel
    @State private var confirmJob: JSON?

    var body: some View {
        let ci = model.ci
        List {
            if ci.isNull {
                EmptyNote(text: "Loading…")
            } else if !ci.enabled.flag {
                EmptyNote(text: "Not set up: set GITHUB_CI_TOKEN on the server to show GitHub Actions runners and jobs.")
            } else {
                if let e = ci.error.str, !e.isEmpty { Section { Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(Color.warnText) } }
                Section("Running now") {
                    let running = ci.runners.arr.filter { $0.busy.flag } + ci.github.arr
                    if running.isEmpty { EmptyNote(text: "Nothing is running.") }
                    ForEach(Array(running.enumerated()), id: \.offset) { _, r in
                        let job = r.job.isNull ? r : r.job
                        InfoRow(tone: .warn, title: job.name.str ?? r.name.text, subtitle: "\(short(r.repo.str ?? job.repo.text)) · \(r.name.text)", trailing: job.startedAt.date.map { Fmt.span(Int(Date().timeIntervalSince($0))) })
                    }
                }
                Section("Waiting") {
                    if ci.queue.arr.isEmpty { EmptyNote(text: "No jobs waiting.") }
                    ForEach(ci.queue.arr, id: \.id.text) { j in
                        HStack {
                            InfoRow(tone: .idle, title: j.name.text, subtitle: "\(short(j.repo.text)) · \(j.status.text)", trailing: Fmt.ago(j.createdAt.date))
                            if model.canControl, ci.extra.enabled.flag, j.kind.str == "homelab", !j.fromFork.flag {
                                Button("Run now") { confirmJob = j }.buttonStyle(.bordered).controlSize(.small)
                            }
                        }
                    }
                }
                Section("Recent jobs") {
                    if ci.recent.arr.isEmpty { EmptyNote(text: "No finished jobs seen yet.") }
                    ForEach(Array(ci.recent.arr.prefix(40).enumerated()), id: \.offset) { _, j in
                        InfoRow(tone: Tone.of(status: j.conclusion.str), title: j.name.text,
                                subtitle: "\(short(j.repo.text)) · \(j.conclusion.str ?? "finished")\(j.pr.int.map { " · PR #\($0)" } ?? j.branch.str.map { " · \($0)" } ?? "")",
                                trailing: Fmt.ago(j.completedAt.date))
                    }
                }
            }
        }
        .navigationTitle("Local CI")
        .task { await model.load(\.ci, "api/ci") }
        .refreshable { await model.load(\.ci, "api/ci") }
        .confirmationDialog("Start a runner for this job now?", isPresented: Binding(get: { confirmJob != nil }, set: { if !$0 { confirmJob = nil } }), titleVisibility: .visible) {
            if let j = confirmJob, let id = j.id.int { Button("Run now") { Task { await model.runNow(job: id) } } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func short(_ repo: String) -> String { repo.split(separator: "/").last.map(String.init) ?? repo }
}

// MARK: Ask agents

/// Messages to the agents and their answers. Each agent runs them on its own host.
struct AskView: View {
    @EnvironmentObject var model: AppModel
    @State private var target = "_all"
    @State private var text = ""
    @State private var confirming = false

    var body: some View {
        let tasks = model.agents.flatMap { a in a.tasks.arr.map { (a.name.text, $0) } }.sorted { ($0.1.createdAt.num ?? 0) > ($1.1.createdAt.num ?? 0) }
        List {
            if model.canControl {
                Section {
                    Picker("Ask", selection: $target) {
                        Text("Every agent").tag("_all")
                        ForEach(model.agents, id: \.name.text) { a in Text(a.name.text).tag(a.name.text) }
                    }
                    TextField("What should the agent look at?", text: $text, axis: .vertical).lineLimit(2...6)
                    Button("Send") { confirming = true }.disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } footer: { Text("Agents act as root on their Proxmox host. Ask for what you would do yourself.") }
            } else {
                Section { EmptyNote(text: "View only: this sign-in can't send the agents work.") }
            }
            Section("Recent") {
                if tasks.isEmpty { EmptyNote(text: model.infra.isNull ? "Loading…" : "Nothing asked yet.") }
                ForEach(Array(tasks.prefix(30)), id: \.1.id.text) { agent, t in
                    DisclosureGroup {
                        Text(t.output.str ?? "No answer yet.").font(.footnote).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    } label: {
                        InfoRow(tone: Tone.of(status: t.status.str == "done" ? "ok" : t.status.str == "failed" ? "failed" : t.status.str == "cancelled" ? "cancelled" : "pending"), title: t["text"].text,
                                subtitle: "\(agent) · \(t.status.text) · \(Fmt.ago(t.createdAt.date))")
                    }
                    .disclosureGroupStyle(QuietDisclosure())
                }
            }
        }
        .navigationTitle("Ask agents")
        .refreshable { await model.refresh() }
        .confirmationDialog("Send this to \(target == "_all" ? "every agent" : target)?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Send") { let t = text; text = ""; Task { await model.ask(agent: target, text: t) } }
            Button("Cancel", role: .cancel) {}
        }
    }
}

// MARK: Activity and logs

struct ActivityView: View {
    @EnvironmentObject var model: AppModel
    @State private var events: [(agent: String, e: JSON)] = []
    @State private var loaded = false
    @State private var onlyProblems = false

    var body: some View {
        let shown = events.filter { !onlyProblems || ["error", "warn"].contains($0.e.level.text) }
        List {
            // One card: a section with only the switch would be drawn as a lone pill on iOS 26.
            Section {
                Toggle("Only warnings and errors", isOn: $onlyProblems)
                if shown.isEmpty { EmptyNote(text: loaded ? "Nothing to show." : "Loading…") }
                ForEach(Array(shown.prefix(300).enumerated()), id: \.offset) { _, x in
                    InfoRow(tone: x.e.level.str == "error" ? .bad : x.e.level.str == "warn" ? .warn : .idle, title: x.e.msg.text, subtitle: "\(x.agent) · \(Fmt.when(x.e.t.date))")
                }
            }
        }
        .navigationTitle("Activity")
        .task(id: model.agents.count) { await load() }   // again once the agents are known (opened before the first refresh)
        .refreshable { await load() }
    }

    private func load() async {
        var all: [(String, JSON)] = []
        for a in model.agents {
            let r = await model.fetch("api/infra/\(a.name.text)/events")
            all += r.events.arr.map { (a.name.text, $0) }
        }
        guard !model.infra.isNull else { return }
        events = all.sorted { ($0.1.t.num ?? 0) > ($1.1.t.num ?? 0) }.map { (agent: $0.0, e: $0.1) }
        loaded = true
    }
}

struct LogsView: View {
    @EnvironmentObject var model: AppModel
    @State private var agent = ""
    @State private var lines: [JSON] = []
    @State private var loaded = false

    var body: some View {
        List {
            // The picker heads the list it filters (a section of its own would be a lone pill on iOS 26).
            Section("Newest first") {
                Picker("Agent", selection: $agent) { ForEach(model.agents, id: \.name.text) { a in Text(a.name.text).tag(a.name.text) } }
                if lines.isEmpty { EmptyNote(text: loaded ? "No log lines." : "Loading…") }
                ForEach(Array(lines.suffix(300).reversed().enumerated()), id: \.offset) { _, l in
                    VStack(alignment: .leading, spacing: 1) {
                        Text(l.m.text).font(.caption.monospaced()).foregroundStyle(l.l.str == "error" ? Color.badText : l.l.str == "warn" ? Color.warnText : Color.primary)
                        Text("\(Fmt.when(l.t.date))\(l.p.str.map { $0.isEmpty ? "" : " · \($0)" } ?? "")").font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .navigationTitle("Logs")
        .task(id: model.agents.count) { if agent.isEmpty { agent = model.agents.first?.name.text ?? "" }; await load() }
        .onChange(of: agent) { _, _ in Task { await load() } }
        .refreshable { await load() }
    }

    private func load() async {
        guard !agent.isEmpty else { loaded = !model.infra.isNull; return }
        lines = await model.fetch("api/infra/\(agent)/logs").lines.arr
        loaded = true
    }
}

// MARK: Servers

/// The pair of status servers (um-ha): which is primary, their versions, when the replica last copied.
struct ServersView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let sv = model.servers
        List {
            if sv.isNull {
                EmptyNote(text: "Loading…")
            } else if !sv.available.flag {
                EmptyNote(text: "This dashboard isn't running on the um-ha server pair (or um-ha isn't answering: \(sv.error.str ?? "unknown error")).")
            } else {
                ForEach(Array([("This server", sv["self"]), ("The other server", sv.peer)].enumerated()), id: \.offset) { _, x in
                    Section(x.0) {
                        LabeledContent("Name", value: x.1.hostname.str ?? x.1.name.str ?? x.1.ip.str ?? "—")
                        LabeledContent("Role", value: x.1.role.str ?? "—")
                        if !x.1.reachable.isNull { LabeledContent("Reachable") { HStack { StatusDot(tone: x.1.reachable.flag ? .good : .bad); Text(x.1.reachable.flag ? "yes" : "no") } } }
                        LabeledContent("Version", value: x.1.version.str ?? String((x.1.commit.str ?? "—").prefix(7)))
                        if let s = x.1.syncedAt.date { LabeledContent("Last copy", value: Fmt.ago(s)) }
                        LabeledContent("Installs updates itself", value: x.1.autoInstall == .bool(false) ? "no" : "yes")
                    }
                }
                Section { } footer: { Text("Checking for and installing versions is done on the website.") }
            }
        }
        .navigationTitle("Servers")
        .task { await model.load(\.servers, "api/servers") }
        .refreshable { await model.load(\.servers, "api/servers") }
    }
}
