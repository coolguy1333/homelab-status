import SwiftUI

/// Public sites checked by the server, and internal services checked by the agents.
struct UptimeView: View {
    @EnvironmentObject var model: AppModel
    @State private var search = ""
    @State private var onlyProblems = false

    var body: some View {
        let monitors = model.status.monitors.arr.filter { m in
            let q = search.trimmingCharacters(in: .whitespaces).lowercased()
            return (q.isEmpty || m.name.text.lowercased().contains(q) || (m.target.str ?? "").lowercased().contains(q)) && (!onlyProblems || m.status.str == "down" || m.status.str == "pending")
        }
        List {
            Section {
                let c = model.status.counts
                HStack(spacing: 16) {
                    count(c.up.int, "up", .good); count(c.down.int, "down", .bad); count(c.pending.int, "pending", .warn); count(c.paused.int, "paused", .idle)
                }
                Toggle("Only problems", isOn: $onlyProblems)
            }
            Section("Public sites") {
                if monitors.isEmpty { EmptyNote(text: model.status.isNull ? "Loading…" : "No monitors match.") }
                ForEach(monitors, id: \.id.text) { m in
                    NavigationLink { MonitorDetail(id: m.id.text) } label: {
                        HStack(spacing: 10) {
                            StatusDot(tone: m.paused.flag ? .idle : Tone.of(status: m.status.str))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(m.name.text).lineLimit(2)
                                RecentBars(checks: m.recent.arr)
                            }
                            .layoutPriority(1)
                            Spacer(minLength: 8)
                            VStack(alignment: .trailing, spacing: 2) {
                                Text(m.paused.flag ? "paused" : Fmt.pct(m.uptime["24h"].num)).font(.footnote.monospacedDigit())
                                if let ms = m.last.ms.num, !m.paused.flag { Text("\(Int(ms.rounded())) ms").font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
                            }
                            .fixedSize()
                        }
                    }
                }
            }
            let services = model.infra.services.arr.filter { !onlyProblems || $0.status.str == "down" }
            if !services.isEmpty {
                Section("Internal services") {
                    ForEach(services, id: \.id.text) { s in
                        InfoRow(tone: s.stale.flag ? .idle : Tone.of(status: s.status.str),
                                title: "\(s.container.text) \((s.port.int ?? 0) > 0 ? ":\(s.port.text)" : "ping")",
                                subtitle: [s.proc.str, s.ip.str, s.stale.flag ? "no fresh check" : nil].compactMap { $0 }.joined(separator: " · "),
                                trailing: s.uptime24h.num.map(Fmt.pct))
                    }
                }
            }
            Section { LoadFooter() }.listRowBackground(Color.clear)
        }
        .navigationTitle("Uptime")
        .searchable(text: $search, prompt: "Site or address")
        .refreshable { await model.refresh() }
    }

    private func count(_ n: Int?, _ label: String, _ tone: Tone) -> some View {
        VStack(spacing: 2) {
            Text("\(n ?? 0)").font(.title2.weight(.bold).monospacedDigit()).foregroundStyle((n ?? 0) > 0 && tone != .good ? tone.color : Color.primary)
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// The last checks as small bars, like the site.
struct RecentBars: View {
    let checks: [JSON]
    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(checks.suffix(30).enumerated()), id: \.offset) { _, c in
                RoundedRectangle(cornerRadius: 1).fill(c.ok.flag ? Color.goodText : Color.badText).frame(width: 3, height: 12)
            }
        }
        .accessibilityHidden(true)
    }
}

struct MonitorDetail: View {
    @EnvironmentObject var model: AppModel
    let id: String
    @State private var detail: JSON = .null

    private var monitor: JSON { model.status.monitors.arr.first { $0.id.str == id } ?? detail }

    var body: some View {
        let m = monitor
        List {
            Section {
                LabeledContent("Status") { HStack { StatusDot(tone: m.paused.flag ? .idle : Tone.of(status: m.status.str)); Text(m.paused.flag ? "paused" : m.status.text) } }
                if let t = m.target.str { Stacked(label: "Checks", value: t) }
                Stacked(label: "Last check", value: "\(Fmt.ago(m.last.t.date))\(m.last.msg.str.map { " · \($0)" } ?? "")")
                LabeledContent("Response", value: m.avgMs24h.num.map { "\(Int($0.rounded())) ms average (24 h)" } ?? "—")
                if let days = m.cert.daysLeft.int { LabeledContent("Certificate", value: "\(days) days left") }
            }
            Section("Uptime") {
                ForEach(["24h", "7d", "30d", "90d"], id: \.self) { k in LabeledContent(k == "24h" ? "24 hours" : k.replacingOccurrences(of: "d", with: " days"), value: Fmt.pct(m.uptime[k].num)) }
            }
            if model.status.authed.flag {
                Section {
                    Button { Task { await model.checkNow(monitor: id); detail = await model.fetch("api/monitors/\(id)") } } label: { Label("Check now", systemImage: "arrow.clockwise") }
                    Button { Task { await model.setPaused(monitor: id, !m.paused.flag) } } label: { Label(m.paused.flag ? "Resume" : "Pause", systemImage: m.paused.flag ? "play" : "pause") }
                }
            }
            Section("Recent events") {
                let ev = detail.events.arr
                if ev.isEmpty { EmptyNote(text: detail.isNull ? "Loading…" : detail.error.str ?? "No status changes recorded.") }
                ForEach(Array(ev.prefix(30).enumerated()), id: \.offset) { _, e in
                    InfoRow(tone: Tone.of(status: e.status.str), title: e.status.text.capitalized, subtitle: e.msg.str, trailing: Fmt.ago(e.t.date))
                }
            }
        }
        .navigationTitle(m.name.text)
        .navigationBarTitleDisplayMode(.inline)
        .task { detail = await model.fetch("api/monitors/\(id)") }
        .refreshable { await model.refresh(); detail = await model.fetch("api/monitors/\(id)") }
    }
}

/// A label above its value, for values too long to sit beside it (addresses, error messages).
struct Stacked: View {
    let label: String
    let value: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.footnote).foregroundStyle(.secondary)
            Text(verbatim: value).textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }
}
