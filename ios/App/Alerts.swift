import BackgroundTasks
import Foundation
import UserNotifications
import WidgetKit

/// Notifications on this device, with no outside service: when iOS lets the app refresh in the background it asks
/// the paired server for its summary and announces what is new since the last look. That is not instant (iOS
/// picks the moments, from every 15 minutes to a few hours), and the texts show on the lock screen like the widgets.
extension Alerts {
    // MARK: state on this device

    private static let stateKey = "alerts.state"
    static func loadState() -> State { UserDefaults.standard.data(forKey: stateKey).flatMap { try? JSONDecoder().decode(State.self, from: $0) } ?? State() }
    private static func save(_ s: State) { if let d = try? JSONEncoder().encode(s) { UserDefaults.standard.set(d, forKey: stateKey) } }
    /// Signed out, unpaired, or switched off: forget what was announced, so the next look starts quietly.
    static func reset() { UserDefaults.standard.removeObject(forKey: stateKey) }

    /// A new snapshot. `post` is false while the app is open: the person is looking at it already.
    static func take(_ snap: WidgetSnapshot, post: Bool) async {
        let (notes, state) = diff(old: loadState(), snap: snap, settings: .load())
        save(state)
        guard post, !notes.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .authorized else { return }
        for n in notes {
            let c = UNMutableNotificationContent()
            c.title = n.title; c.body = n.body; c.userInfo = ["page": n.page]
            c.sound = n.important ? .default : nil
            c.interruptionLevel = n.important ? .timeSensitive : .active
            c.threadIdentifier = n.page
            try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
        }
    }

    /// Ask iOS for permission (once); false when the person said no, now or earlier.
    static func askPermission() async -> Bool {
        let center = UNUserNotificationCenter.current()
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return true
        case .denied: return false
        default: return (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        }
    }

    // MARK: background refresh

    static let taskID = "dev.webmgr.homelabstatus.refresh"

    /// Call once, before the app has finished starting.
    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskID, using: nil) { task in
            schedule()
            let work = Task {
                if case .fresh(let snap) = await WidgetStore.refresh() {
                    await take(snap, post: true)
                    WidgetCenter.shared.reloadAllTimelines()
                }
                task.setTaskCompleted(success: !Task.isCancelled)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    /// Ask for the next background look (when the app goes to the background, and after each look).
    static func schedule() {
        guard Settings.load().on, WidgetStore.loadLink() != nil else { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskID); return }
        let r = BGAppRefreshTaskRequest(identifier: taskID)
        r.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(r)
    }
}

/// A tapped notification opens its page (behind the app lock, like a widget).
final class AlertTaps: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AlertTaps()
    var open: ((String) -> Void)?

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let page = response.notification.request.content.userInfo["page"] as? String, ["overview", "updates", "uptime"].contains(page) else { return }
        await MainActor.run { open?(page) }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .list] }
}
