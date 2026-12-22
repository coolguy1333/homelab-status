import SwiftUI

enum Tone { case good, warn, bad, idle
    var color: Color {
        switch self {
        case .good: return .goodText
        case .warn: return .warnText
        case .bad: return .badText
        case .idle: return .secondary
        }
    }
    /// Dots and bars: the plain system colours (a small shape does not have to be readable as text).
    var fill: Color {
        switch self {
        case .good: return .green
        case .warn: return .orange
        case .bad: return .red
        case .idle: return .secondary
        }
    }
    static func of(status: String?) -> Tone {
        switch status ?? "" {
        case "up", "running", "ok", "OK", "online", "success", "done": return .good
        case "down", "failed", "error", "problems", "offline", "failure", "rolled-back", "degraded": return .bad
        case "pending", "warn", "warning", "warnings", "stale", "queued", "starting": return .warn
        default: return .idle
        }
    }
}

/// Status colours for text. The system green and orange are about 2:1 on white, so light mode gets darker ones;
/// dark mode keeps the system colours.
extension Color {
    private static func text(light: UIColor, dark: UIColor) -> Color { Color(UIColor { $0.userInterfaceStyle == .dark ? dark : light }) }
    static let goodText = text(light: UIColor(red: 0.07, green: 0.47, blue: 0.20, alpha: 1), dark: .systemGreen)
    static let warnText = text(light: UIColor(red: 0.66, green: 0.33, blue: 0.00, alpha: 1), dark: .systemOrange)
    static let badText = text(light: UIColor(red: 0.76, green: 0.10, blue: 0.09, alpha: 1), dark: .systemRed)
}

struct StatusDot: View {
    let tone: Tone
    var body: some View {
        Circle().fill(tone.fill).frame(width: 10, height: 10)
            .accessibilityLabel(tone == .good ? "OK" : tone == .bad ? "Problem" : tone == .warn ? "Warning" : "Unknown")
    }
}

/// A labelled usage bar: "Memory ▓▓▓░░ 34%".
struct Meter: View {
    let label: String
    let fraction: Double?
    var detail: String? = nil

    var body: some View {
        let f = min(max(fraction ?? 0, 0), 1)
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(label).font(.subheadline)
                Spacer()
                Text(fraction == nil ? "—" : (detail ?? "\(Int((f * 100).rounded()))%")).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            }
            ProgressView(value: f).tint(f >= 0.9 ? .red : f >= 0.75 ? .orange : .green)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label) \(Int((f * 100).rounded())) percent")
    }
}

struct Pill: View {
    let text: String
    var tone: Tone = .idle
    var body: some View {
        Text(text.uppercased()).font(.caption2.weight(.bold))
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(tone.color.opacity(0.16), in: Capsule())
            .foregroundStyle(tone == .idle ? Color.secondary : tone.color)
            .lineLimit(1).fixedSize()
    }
}

/// The corner of our own cards (Overview tiles), matched to the system's list cards beside them:
/// iOS 26 draws those much rounder (and with a smooth, continuous curve) than iOS 17/18 did.
enum Card {
    static var radius: CGFloat {
        if #available(iOS 26, *) { return 22 }
        return 12
    }
    static var shape: RoundedRectangle { RoundedRectangle(cornerRadius: radius, style: .continuous) }
}

/// A disclosure row whose arrow looks like the system's other row arrows (small, grey) instead of the
/// default bold arrow in the text colour, and which keeps its content inside the same row.
struct QuietDisclosure: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy) { configuration.isExpanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    configuration.label
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(configuration.isExpanded ? "Collapses" : "Expands")
            if configuration.isExpanded { configuration.content }
        }
    }
}

/// Two-line row used all over: a title with a dot, and a quieter line under it.
struct InfoRow: View {
    let tone: Tone?
    let title: String
    var subtitle: String? = nil
    var trailing: String? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if let tone { StatusDot(tone: tone).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 } }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.body)
                if let subtitle, !subtitle.isEmpty { Text(subtitle).font(.footnote).foregroundStyle(.secondary) }
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            if let trailing, !trailing.isEmpty { Text(trailing).font(.footnote.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1).fixedSize() }
        }
        .accessibilityElement(children: .combine)
    }
}

struct EmptyNote: View {
    let text: String
    var body: some View { Text(text).font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
}

/// The line under a list when loading failed, and the "updated" time otherwise.
struct LoadFooter: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if let e = model.loadError {
            Label(e, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Color.badText)
        } else if let t = model.loadedAt {
            Text("Updated \(t.formatted(date: .omitted, time: .standard))").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

enum Fmt {
    static func ago(_ d: Date?) -> String {
        guard let d else { return "—" }
        let s = Int(Date().timeIntervalSince(d))
        if s < 0 { return "in " + span(-s) }
        return s < 5 ? "just now" : span(s) + " ago"
    }
    static func span(_ s: Int) -> String {
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m" }
        if s < 86400 { let h = s / 3600, m = (s % 3600) / 60; return m > 0 && h < 10 ? "\(h)h \(m)m" : "\(h)h" }
        let d = s / 86400, h = (s % 86400) / 3600
        return h > 0 && d < 10 ? "\(d)d \(h)h" : "\(d)d"
    }
    static func bytes(_ n: Double?) -> String {
        guard let n, n > 0 else { return "—" }
        return ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .binary)
    }
    static func pct(_ n: Double?) -> String { n.map { $0 >= 99.995 ? "100%" : String(format: "%.2f%%", $0) } ?? "—" }
    static func frac(_ used: Double?, _ total: Double?) -> Double? {
        guard let used, let total, total > 0 else { return nil }
        return used / total
    }
    static func when(_ d: Date?) -> String { d?.formatted(date: .abbreviated, time: .shortened) ?? "—" }
}
