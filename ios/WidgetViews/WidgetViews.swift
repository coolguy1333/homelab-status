import SwiftUI
import WidgetKit

/// The widgets' pictures. Compiled into the widget extension and into the app (its debug preview page).

// MARK: pieces

private extension Color {
    static let ok = Color.green, warn = Color.orange, bad = Color.red
}

private func tone(_ s: WidgetSnapshot) -> Color { s.errors > 0 || s.sitesDown > 0 ? .bad : s.problems.isEmpty ? .ok : .warn }
private func headline(_ s: WidgetSnapshot) -> String {
    if s.problems.isEmpty { return "All good" }
    return s.problems.count == 1 ? "1 thing needs attention" : "\(s.problems.count) things need attention"
}
private func pct(_ v: Double?) -> String {
    guard let v else { return "—" }
    return v >= 99.995 ? "100%" : String(format: "%.2f%%", v)
}

private struct Header: View {
    let title: String
    let at: Date?
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "waveform.path.ecg").font(.caption2.weight(.bold)).foregroundStyle(.tint)
            Text(title).font(.caption2.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 4)
            if let at { Text(at, style: .time).font(.caption2).foregroundStyle(.tertiary) }
        }
    }
}

private struct Unpaired: View {
    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "link.badge.plus").font(.title3).foregroundStyle(.secondary)
            Text("Open the app to pair").font(.caption).multilineTextAlignment(.center).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct Count: View {
    let value: String
    let label: String
    var color: Color = .primary
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(value).font(.system(.title3, design: .rounded).weight(.bold)).monospacedDigit().foregroundStyle(color).minimumScaleFactor(0.7).lineLimit(1)
            Text(label).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct Dot: View {
    let color: Color
    var body: some View { Circle().fill(color).frame(width: 7, height: 7) }
}

// MARK: Status

struct StatusView: View {
    let snap: WidgetSnapshot?
    let family: WidgetFamily

    var body: some View {
        if let s = snap {
            switch family {
            case .accessoryInline:
                Label(s.problems.isEmpty ? "Homelab: all good" : "Homelab: \(s.problems.count) to look at", systemImage: s.problems.isEmpty ? "checkmark.circle" : "exclamationmark.triangle")
            case .accessoryCircular:
                ZStack {
                    AccessoryWidgetBackground()
                    VStack(spacing: 0) {
                        Image(systemName: s.problems.isEmpty ? "checkmark" : "exclamationmark.triangle.fill").font(.caption.weight(.bold))
                        Text(s.problems.isEmpty ? "\(s.sitesUp)" : "\(s.problems.count)").font(.system(.title3, design: .rounded).weight(.bold))
                    }
                }
                .accessibilityLabel(headline(s))
            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 1) {
                    // "1 thing needs attention" does not fit the lock screen's narrow box: a shorter line here.
                    Text(s.problems.isEmpty ? "All good" : s.problems.count == 1 ? "1 thing to check" : "\(s.problems.count) things to check")
                        .font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                    Text("\(s.sitesUp)/\(s.sitesTotal) sites up").font(.caption)
                    Text(s.approvals > 0 ? "\(s.approvals) waiting for approval" : "\(s.agentsOnline)/\(s.agentsTotal) agents online").font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            case .systemSmall:
                VStack(alignment: .leading, spacing: 6) {
                    Header(title: s.title, at: nil)
                    Spacer(minLength: 0)
                    Image(systemName: s.problems.isEmpty ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").font(.title2).foregroundStyle(tone(s))
                    Text(headline(s)).font(.subheadline.weight(.semibold)).lineLimit(2).minimumScaleFactor(0.8)
                    Text("\(s.sitesUp)/\(s.sitesTotal) sites up").font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            default:
                VStack(alignment: .leading, spacing: 6) {
                    Header(title: s.title, at: s.at)
                    HStack(spacing: 6) {
                        Image(systemName: s.problems.isEmpty ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").foregroundStyle(tone(s))
                        Text(headline(s)).font(.subheadline.weight(.semibold)).lineLimit(1)
                    }
                    ForEach(Array(s.problems.prefix(family == .systemLarge ? 6 : 2).enumerated()), id: \.offset) { _, p in
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Dot(color: p.level == "error" ? .bad : .warn)
                            Text(p.text).font(.caption).lineLimit(family == .systemLarge ? 2 : 1).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                    HStack(spacing: 8) {
                        Count(value: "\(s.sitesUp)/\(s.sitesTotal)", label: "sites up", color: s.sitesDown > 0 ? .bad : .primary)
                        Count(value: "\(s.approvals)", label: "approvals", color: s.approvals > 0 ? .warn : .primary)
                        Count(value: "\(s.agentsOnline)/\(s.agentsTotal)", label: "agents", color: s.agentsOnline < s.agentsTotal ? .bad : .primary)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        } else if family == .accessoryInline {
            Text("Homelab: not paired")
        } else {
            Unpaired()
        }
    }
}


// MARK: Uptime

struct UptimeWidgetView: View {
    let snap: WidgetSnapshot?
    let family: WidgetFamily

    var body: some View {
        if let s = snap {
            let rows = family == .systemLarge ? 11 : family == .systemMedium ? 4 : 3
            VStack(alignment: .leading, spacing: 4) {
                Header(title: s.sitesDown > 0 ? "\(s.sitesDown) down" : "\(s.sitesUp)/\(s.sitesTotal) sites up", at: family == .systemSmall ? nil : s.at)
                if s.sites.isEmpty { Spacer(); Text("No monitors yet").font(.caption).foregroundStyle(.secondary); Spacer() }
                ForEach(Array(s.sites.prefix(rows).enumerated()), id: \.offset) { _, m in
                    HStack(spacing: 6) {
                        Dot(color: m.paused ? .secondary : m.status == "down" ? .bad : m.status == "up" ? .ok : .warn)
                        Text(m.name).font(.caption).lineLimit(1).foregroundStyle(m.paused ? .secondary : .primary)
                        Spacer(minLength: 4)
                        if family != .systemSmall { Text(m.paused ? "paused" : m.status == "down" ? "down" : pct(m.uptime24)).font(.caption.monospacedDigit()).foregroundStyle(m.status == "down" && !m.paused ? Color.bad : .secondary) }
                    }
                }
                Spacer(minLength: 0)
                if s.sites.count > rows { Text("and \(s.sites.count - rows) more").font(.caption2).foregroundStyle(.tertiary) }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            Unpaired()
        }
    }
}


// MARK: Updates

struct UpdatesWidgetView: View {
    let snap: WidgetSnapshot?
    let family: WidgetFamily

    var body: some View {
        if let s = snap {
            VStack(alignment: .leading, spacing: 5) {
                Header(title: "Updates", at: family == .systemSmall ? nil : s.at)
                if family == .systemSmall {
                    Spacer(minLength: 0)
                    Count(value: "\(s.approvals)", label: s.approvals == 1 ? "waits for approval" : "wait for approval", color: s.approvals > 0 ? .warn : .primary)
                    Count(value: s.updatesKnown ? "\(s.updates.count)" : "—", label: "containers to update")
                } else {
                    HStack(alignment: .top, spacing: 10) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(s.approvals == 0 ? "Nothing waits for you" : "\(s.approvals) waiting for approval").font(.caption.weight(.semibold)).foregroundStyle(s.approvals > 0 ? Color.warn : .primary)
                            ForEach(Array(s.waiting.prefix(3).enumerated()), id: \.offset) { _, t in Text(t).font(.caption2).lineLimit(1).foregroundStyle(.secondary) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(!s.updatesKnown ? "Open the app for updates" : s.updates.isEmpty ? "Containers up to date" : "\(s.updates.count) with updates").font(.caption.weight(.semibold))
                            ForEach(Array(s.updates.prefix(3).enumerated()), id: \.offset) { _, t in Text(t).font(.caption2).lineLimit(1).foregroundStyle(.secondary) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Spacer(minLength: 0)
                    // The totals along the bottom, like the Status widget, so the lower half is not left empty.
                    HStack(spacing: 8) {
                        Count(value: "\(s.approvals)", label: "approvals", color: s.approvals > 0 ? .warn : .primary)
                        Count(value: s.updatesKnown ? "\(s.updates.count)" : "—", label: "to update")
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            Unpaired()
        }
    }
}
