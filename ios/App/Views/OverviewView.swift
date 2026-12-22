import SwiftUI

struct OverviewView: View {
    @EnvironmentObject var model: AppModel
    @Binding var tab: String

    private var attention: [JSON] { model.overview.needs_attention.arr }

    var body: some View {
        List {
            Section("Needs attention") {
                if model.overview.isNull {
                    HStack { ProgressView(); Text("Loading…").foregroundStyle(.secondary) }
                } else if attention.isEmpty {
                    Label("Everything looks fine.", systemImage: "checkmark.circle.fill").foregroundStyle(Color.goodText)
                } else {
                    ForEach(Array(attention.enumerated()), id: \.offset) { _, item in
                        Label {
                            Text(item["text"].text)
                        } icon: {
                            Image(systemName: item.level.str == "error" ? "exclamationmark.octagon.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(item.level.str == "error" ? .red : .orange)
                        }
                    }
                }
            }

            Section {
                let c = model.overview.counts
                let cts = model.agents.flatMap { $0.report.containers.arr }
                let grid = [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
                LazyVGrid(columns: grid, spacing: 10) {
                    Tile(title: "Containers & VMs", value: "\(cts.filter { $0.status.str == "running" }.count + (c.vms_running.int ?? 0))", of: "\(cts.count + (c.vms_total.int ?? 0))", note: "running",
                         tone: (c.containers_stopped.int ?? 0) > 0 ? .warn : .good) { tab = "guests" }
                    Tile(title: "Public sites", value: c.monitors_up.text, of: "\(model.status.monitors.arr.filter { !$0.paused.flag }.count)", note: "up",
                         tone: (c.monitors_down.int ?? 0) > 0 ? .bad : .good) { tab = "uptime" }
                    Tile(title: "Approvals", value: c.approvals_waiting.text, of: nil, note: "waiting for you",
                         tone: (c.approvals_waiting.int ?? 0) > 0 ? .warn : .good) { tab = "updates" }
                    Tile(title: "Agents", value: c.agents_online.text, of: c.agents_total.text, note: "online",
                         tone: c.agents_online.int == c.agents_total.int ? .good : .bad) { tab = "more" }
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
                .listRowBackground(Color.clear)
            }

            let core = model.infra.core.arr
            if !core.isEmpty {
                Section("Core servers") {
                    ForEach(core, id: \.name.text) { s in
                        InfoRow(tone: Tone.of(status: s.status.str), title: s.name.text,
                                subtitle: [s.role.str, s.ip.str].compactMap { $0 }.joined(separator: " · "),
                                trailing: s.uptime24h.num.map { "24 h \(Fmt.pct($0))" })
                    }
                }
            }

            ForEach(model.agents, id: \.name.text) { a in HostSection(agent: a) }

            Section { LoadFooter() }.listRowBackground(Color.clear)
        }
        .navigationTitle(model.siteTitle)
        .refreshable { await model.refresh() }
    }
}

private struct Tile: View {
    let title: String, value: String, of: String?, note: String
    let tone: Tone
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                HStack(alignment: .firstTextBaseline, spacing: 2) {
                    Text(value.isEmpty ? "—" : value).font(.title.weight(.bold).monospacedDigit()).foregroundStyle(tone == .good ? Color.primary : tone.color)
                    if let of, !of.isEmpty { Text("/\(of)").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary) }
                }
                Text(note).font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(tone == .good ? Color.clear : tone.color.opacity(0.5)))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }
}

/// One Proxmox host as its agent reports it.
struct HostSection: View {
    let agent: JSON

    var body: some View {
        let h = agent.report.host
        Section {
            HStack {
                StatusDot(tone: agent.online.flag ? .good : .bad)
                VStack(alignment: .leading, spacing: 2) {
                    Text(h.node.str ?? agent.name.text).font(.headline)
                    Text(agent.online.flag ? "agent \(agent.name.text) · \(agent.report.agentVersion.text)" : "agent \(agent.name.text) offline since \(Fmt.ago(agent.receivedAt.date))")
                        .font(.footnote).foregroundStyle(agent.online.flag ? Color.secondary : Color.badText)
                }
                Spacer()
                if h.rebootRequired.flag { Pill(text: "reboot needed", tone: .warn) }
            }
            Meter(label: "CPU", fraction: h.cpu.num)
            Meter(label: "Memory", fraction: Fmt.frac(h.memory.used.num, h.memory.total.num))
            ForEach(h.storage.arr, id: \.name.text) { s in
                Meter(label: s.name.text, fraction: Fmt.frac(s.used.num, s.total.num))
            }
            LabeledContent("Proxmox", value: (h.pveVersion.str ?? "—").components(separatedBy: "/").first ?? "—")
            LabeledContent("Up", value: h.uptime.int.map(Fmt.span) ?? "—")
            LabeledContent("Nightly updates", value: agent.report.schedule.updates.str ?? "—")
        } header: { Text("Proxmox host") }
    }
}
