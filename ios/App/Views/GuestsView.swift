import SwiftUI

/// Containers and VMs of every host.
struct GuestsView: View {
    @EnvironmentObject var model: AppModel
    @State private var search = ""

    var body: some View {
        List {
            ForEach(model.agents, id: \.name.text) { a in
                let cts = a.report.containers.arr.filter(matches)
                let vms = a.report.vms.arr.filter(matches)
                if !cts.isEmpty || !vms.isEmpty {
                    Section(a.report.host.node.str ?? a.name.text) {
                        ForEach(cts, id: \.vmid.text) { c in
                            NavigationLink { GuestDetail(agent: a.name.text, vmid: c.vmid.int ?? 0, isVM: false) } label: { GuestRow(guest: c, isVM: false) }
                        }
                        ForEach(vms, id: \.vmid.text) { v in
                            NavigationLink { GuestDetail(agent: a.name.text, vmid: v.vmid.int ?? 0, isVM: true) } label: { GuestRow(guest: v, isVM: true) }
                        }
                    }
                }
            }
            if model.agents.isEmpty { EmptyNote(text: model.infra.isNull ? "Loading…" : "No agents report to this server yet.") }
            Section { LoadFooter() }.listRowBackground(Color.clear)
        }
        .navigationTitle("CTs & VMs")
        .searchable(text: $search, prompt: "Name or ID")
        .refreshable { await model.refresh() }
    }

    private func matches(_ g: JSON) -> Bool {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty || g.name.text.lowercased().contains(q) || g.vmid.text.contains(q)
    }
}

private struct GuestRow: View {
    let guest: JSON
    let isVM: Bool

    var body: some View {
        let updates = guest.updates.count.int ?? 0
        HStack(spacing: 10) {
            StatusDot(tone: guest.status.str == "running" ? .good : .bad)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(guest.name.text).font(.body)
                    Text(guest.vmid.text).font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
                    if isVM { Pill(text: "VM") }
                }
                Text(guest.status.str == "running"
                     ? "CPU \(Int(((guest.cpu.num ?? 0) * 100).rounded()))% · memory \(Int(((Fmt.frac(guest.mem.num, guest.maxmem.num) ?? 0) * 100).rounded()))%"
                     : guest.status.text)
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Spacer()
            if updates > 0 { Pill(text: "\(updates) update\(updates == 1 ? "" : "s")", tone: (guest.updates.security.int ?? 0) > 0 ? .bad : .warn) }
        }
    }
}

struct GuestDetail: View {
    @EnvironmentObject var model: AppModel
    let agent: String
    let vmid: Int
    let isVM: Bool
    @State private var confirm: (title: String, type: String)?

    private var guest: JSON {
        let a = model.agents.first { $0.name.str == agent } ?? .null
        return (isVM ? a.report.vms.arr : a.report.containers.arr).first { $0.vmid.int == vmid } ?? .null
    }
    private var services: [JSON] { model.infra.services.arr.filter { $0.agent.str == agent && $0.vmid.int == vmid } }

    var body: some View {
        let g = guest
        List {
            Section {
                LabeledContent("Status") { HStack { StatusDot(tone: g.status.str == "running" ? .good : .bad); Text(g.status.text) } }
                if g.status.str == "running" {
                    Meter(label: "CPU", fraction: g.cpu.num)
                    Meter(label: "Memory", fraction: Fmt.frac(g.mem.num, g.maxmem.num), detail: "\(Fmt.bytes(g.mem.num)) of \(Fmt.bytes(g.maxmem.num))")
                    if !isVM { Meter(label: "Disk", fraction: Fmt.frac(g.disk.num, g.maxdisk.num), detail: "\(Fmt.bytes(g.disk.num)) of \(Fmt.bytes(g.maxdisk.num))") }
                    LabeledContent("Up", value: g.uptime.int.map(Fmt.span) ?? "—")
                }
                LabeledContent("Starts at boot", value: g.onboot.flag ? "yes" : "no")
            }
            if !isVM {
                Section("Updates") {
                    LabeledContent("Waiting", value: "\(g.updates.count.int ?? 0) (\(g.updates.security.int ?? 0) security)")
                    LabeledContent("Checked", value: Fmt.ago(g.updates.checkedAt.date))
                    if !g.lastUpdate.isNull {
                        InfoRow(tone: Tone.of(status: g.lastUpdate.result.str), title: "Last update \(Fmt.ago(g.lastUpdate.t.date))", subtitle: g.lastUpdate.msg.str)
                    }
                }
            }
            Section("Backups") {
                LabeledContent("Last backup", value: Fmt.ago(g.backup.last.t.date))
                LabeledContent("Kept", value: "\(g.backup.count.int ?? 0) · \(Fmt.bytes(g.backup.size.num))")
                if !isVM { LabeledContent("Snapshots", value: "\(g.snapshots.arr.count)") }
            }
            if !services.isEmpty {
                Section("Services") {
                    ForEach(services, id: \.id.text) { s in
                        InfoRow(tone: s.stale.flag ? .idle : Tone.of(status: s.status.str),
                                title: s.port.int.map { $0 > 0 ? "\(s.proc.str ?? "port") :\($0)" : "ping" } ?? "ping",
                                subtitle: s.ip.str, trailing: s.uptime24h.num.map { "24 h \(Fmt.pct($0))" })
                    }
                }
            }
            if model.canControl && !isVM {
                Section {
                    if g.status.str == "running" {
                        actionButton("Reboot", "arrow.clockwise", "reboot")
                        actionButton("Shut down", "power", "shutdown", role: .destructive)
                        actionButton("Take a snapshot", "camera", "snapshot")
                        actionButton("Back up now", "externaldrive", "backup")
                        actionButton("Check for updates", "magnifyingglass", "check")
                        if (g.updates.count.int ?? 0) > 0 { actionButton("Update now", "arrow.down.circle", "update") }
                    } else {
                        actionButton("Start", "play", "start")
                    }
                } header: { Text("Actions") } footer: { Text("The agent on the host carries these out. The VMs are only watched: agents never change them.") }
            } else if !model.canControl {
                Section { EmptyNote(text: "View only: this sign-in can't start, stop or update containers.") }
            }
        }
        .navigationTitle(g.name.str ?? "\(vmid)")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
        .confirmationDialog(confirm?.title ?? "", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }), titleVisibility: .visible) {
            if let c = confirm {
                Button(c.title, role: c.type == "shutdown" ? .destructive : nil) { Task { await model.containerAction(agent: agent, type: c.type, vmid: vmid) } }
                Button("Cancel", role: .cancel) {}
            }
        }
    }

    private func actionButton(_ title: String, _ icon: String, _ type: String, role: ButtonRole? = nil) -> some View {
        Button(role: role) { confirm = ("\(title): \(guest.name.text) (\(vmid))?", type) } label: { Label(title, systemImage: icon) }
    }
}
