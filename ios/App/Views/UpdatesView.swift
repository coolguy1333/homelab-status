import SwiftUI

/// What is waiting for approval, what is being installed right now, and the last update runs.
struct UpdatesView: View {
    @EnvironmentObject var model: AppModel
    @State private var asking: (agent: String, item: JSON, approve: Bool)?

    var body: some View {
        List {
            let waiting = model.agents.flatMap { a in a.report.pending.arr.filter { a.decisions[$0.id.text].isNull }.map { Waiting(agent: a.name.text, item: $0) } }
            Section("Waiting for approval") {
                if waiting.isEmpty { EmptyNote(text: model.infra.isNull ? "Loading…" : "Nothing is waiting for you.") }
                ForEach(waiting, id: \.key) { w in
                    let agent = w.agent, item = w.item
                    VStack(alignment: .leading, spacing: 8) {
                        Text(item.summary.text).font(.body.weight(.semibold))
                        Text("\(agent) · asked \(Fmt.ago(item.t.date))").font(.footnote).foregroundStyle(.secondary)
                        if let d = item.details.str, !d.isEmpty {
                            DisclosureGroup("Details") { Text(d).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled) }.font(.footnote).disclosureGroupStyle(QuietDisclosure())
                        }
                        let pk = item.packages.arr
                        if !pk.isEmpty {
                            DisclosureGroup("\(pk.count) package\(pk.count == 1 ? "" : "s")") {
                                ForEach(pk.prefix(200), id: \.name.text) { p in
                                    HStack { Text(p.name.text).font(.footnote.monospaced()); Spacer(); if p.security.flag { Pill(text: "security", tone: .bad) } }
                                }
                            }.font(.footnote).disclosureGroupStyle(QuietDisclosure())
                        }
                        if model.canControl {
                            HStack {
                                Spacer()
                                Button("Deny", role: .destructive) { asking = (agent, item, false) }.buttonStyle(.bordered)
                                Button("Approve") { asking = (agent, item, true) }.buttonStyle(.borderedProminent)
                            }
                            .padding(.top, 4)
                        }
                    }
                    .padding(.vertical, 4)
                }
                let answered = model.agents.flatMap { a in a.report.pending.arr.filter { !a.decisions[$0.id.text].isNull }.map { (a, $0) } }
                ForEach(Array(answered.enumerated()), id: \.offset) { _, x in
                    let a = x.0, item = x.1
                    InfoRow(tone: .warn, title: item.summary.text, subtitle: "\(a.decisions[item.id.text].decision.text == "approve" ? "Approved" : "Denied"): the agent is on it")
                }
            }

            // An agent can run two at once: its own run (or the backup server's) and a Proxmox host update.
            let running = model.agents.flatMap { a in [a.progress, a.hostProgress].filter { !$0.isNull }.map { (a, $0) } }
            ForEach(Array(running.enumerated()), id: \.offset) { _, x in
                let (a, p) = x
                Section("Running now on \(a.report.host.node.str ?? a.name.text)") {
                    Text(p.title.str ?? "Update run").font(.body.weight(.semibold))
                    if let total = p.total.num, total > 0 { ProgressView(value: min((p.done.num ?? 0) / total, 1)) }
                    ForEach(Array(p.log.arr.suffix(4).enumerated()), id: \.offset) { _, l in Text(l.m.text).font(.caption.monospaced()).foregroundStyle(.secondary) }
                }
            }

            Section("Updates waiting") {
                let withUpdates = model.agents.flatMap { a in a.report.containers.arr.filter { ($0.updates.count.int ?? 0) > 0 }.map { (a.name.text, $0) } }
                if withUpdates.isEmpty { EmptyNote(text: "Every container is up to date (installed nightly).") }
                ForEach(Array(withUpdates.enumerated()), id: \.offset) { _, x in
                    let (agent, c) = x
                    NavigationLink { GuestDetail(agent: agent, vmid: c.vmid.int ?? 0, isVM: false) } label: {
                        InfoRow(tone: (c.updates.security.int ?? 0) > 0 ? .bad : .warn, title: c.name.text, subtitle: "\(c.updates.count.text) waiting, \(c.updates.security.text) security")
                    }
                }
            }

            ForEach(model.agents, id: \.name.text) { a in
                Section("Recent runs on \(a.report.host.node.str ?? a.name.text)") {
                    let runs = a.runs.arr.prefix(6)
                    if runs.isEmpty { EmptyNote(text: "No runs yet.") }
                    ForEach(Array(runs), id: \.id.text) { r in
                        NavigationLink { RunLogView(agent: a.name.text, run: r) } label: {
                            InfoRow(tone: r.level.str == "error" ? .bad : r.level.str == "warn" ? .warn : .good, title: r.title.text, subtitle: r.summary.str, trailing: Fmt.ago(r.t.date))
                        }
                    }
                    if model.canControl {
                        Button { Task { await model.containerAction(agent: a.name.text, type: "check-updates", vmid: nil) } } label: { Label("Check host updates now", systemImage: "magnifyingglass") }
                    }
                }
            }
            Section { LoadFooter() }.listRowBackground(Color.clear)
        }
        .navigationTitle("Updates")
        .refreshable { await model.refresh() }
        .confirmationDialog(asking.map { "\($0.approve ? "Approve" : "Deny"): \($0.item.summary.text)" } ?? "", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }), titleVisibility: .visible) {
            if let a = asking {
                Button(a.approve ? "Approve" : "Deny", role: a.approve ? nil : .destructive) { Task { await model.decide(agent: a.agent, id: a.item.id.text, approve: a.approve) } }
                Button("Cancel", role: .cancel) {}
            }
        } message: { Text(asking?.approve == true ? "The agent runs this as root on the host." : "The agent will not do this.") }
    }
}

private struct Waiting { let agent: String; let item: JSON; var key: String { "\(agent)/\(item.id.text)" } }

struct RunLogView: View {
    @EnvironmentObject var model: AppModel
    let agent: String
    let run: JSON
    @State private var full: JSON = .null

    var body: some View {
        List {
            Section {
                LabeledContent("Started", value: Fmt.when(run.t.date))
                LabeledContent("Took", value: (run.end.num ?? 0) > (run.t.num ?? 0) ? Fmt.span(Int(((run.end.num ?? 0) - (run.t.num ?? 0)) / 1000)) : "—")
                if let s = run.summary.str { Text(s) }
            }
            Section("Log") {
                let lines = full.log.arr.isEmpty ? full.lines.arr : full.log.arr
                if lines.isEmpty { EmptyNote(text: full.isNull ? "Loading…" : full.error.str ?? "No log lines kept for this run.") }
                ForEach(Array(lines.enumerated()), id: \.offset) { _, l in
                    Text(l.m.str ?? l.msg.text).font(.caption.monospaced())
                        .foregroundStyle((l.l.str ?? l.level.str) == "error" ? Color.badText : (l.l.str ?? l.level.str) == "warn" ? Color.warnText : Color.primary)
                        .textSelection(.enabled)
                }
            }
        }
        .navigationTitle(run.title.text)
        .navigationBarTitleDisplayMode(.inline)
        .task { full = await model.fetch("api/infra/\(agent)/runs/\(run.id.text)") }
    }
}
