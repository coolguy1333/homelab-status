import SwiftUI
import WidgetKit

@main
struct HomelabWidgetBundle: WidgetBundle {
    var body: some Widget {
        StatusWidget()
        UptimeWidget()
        UpdatesWidget()
    }
}

// MARK: data

struct Entry: TimelineEntry {
    let date: Date
    let snap: WidgetSnapshot?      // nil: not paired
    var preview = false
}

struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry { Entry(date: .now, snap: .sample, preview: true) }
    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : Entry(date: .now, snap: WidgetStore.load()))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        let done = Handoff(completion)
        Task {
            let snap: WidgetSnapshot?
            switch await WidgetStore.refresh() {
            case .fresh(let s): snap = s
            case .unchanged: snap = WidgetStore.load()
            case .unpaired: snap = nil
            }
            // iOS decides when a widget really runs; ask for every 15 minutes.
            done.call(Timeline(entries: [Entry(date: .now, snap: snap)], policy: .after(.now.addingTimeInterval(15 * 60))))
        }
    }
    /// The completion handler is not Sendable; it is called exactly once.
    private final class Handoff: @unchecked Sendable {
        let call: (Timeline<Entry>) -> Void
        init(_ call: @escaping (Timeline<Entry>) -> Void) { self.call = call }
    }
}

/// Hands the widget's size to its picture.
private struct Framed<V: View>: View {
    @Environment(\.widgetFamily) private var family
    let entry: Entry
    @ViewBuilder let content: (Entry, WidgetFamily) -> V
    var body: some View { content(entry, family) }
}

struct StatusWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "status", provider: Provider()) { entry in
            Framed(entry: entry) { StatusView(snap: $0.snap, family: $1) }.containerBackground(.fill.tertiary, for: .widget).widgetURL(URL(string: "homelabstatus://open/overview"))
        }
        .configurationDisplayName("Status")
        .description("Whether anything needs attention, with sites, approvals and agents.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryInline, .accessoryCircular, .accessoryRectangular])
    }
}

struct UptimeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "uptime", provider: Provider()) { entry in
            Framed(entry: entry) { UptimeWidgetView(snap: $0.snap, family: $1) }.containerBackground(.fill.tertiary, for: .widget).widgetURL(URL(string: "homelabstatus://open/uptime"))
        }
        .configurationDisplayName("Uptime")
        .description("Your sites, the ones that are down first, with their 24-hour uptime.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct UpdatesWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "updates", provider: Provider()) { entry in
            Framed(entry: entry) { UpdatesWidgetView(snap: $0.snap, family: $1) }.containerBackground(.fill.tertiary, for: .widget).widgetURL(URL(string: "homelabstatus://open/updates"))
        }
        .configurationDisplayName("Updates")
        .description("What is waiting for your approval and which containers have updates.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
