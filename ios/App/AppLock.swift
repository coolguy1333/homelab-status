import LocalAuthentication
import SwiftUI

/// The app is locked whenever it is opened or comes back from the background: Face ID (or Touch ID), with the
/// device passcode as the fallback. Nothing from the server is on screen, and nothing is loaded, until it is unlocked.
/// Always on while a server is paired; there is no switch to turn it off.
@MainActor
final class AppLock: ObservableObject {
    @Published private(set) var locked = true
    @Published private(set) var asking = false
    @Published private(set) var problem: String?
    /// False when the device has no passcode at all: then there is nothing to ask for, and the app opens.
    @Published private(set) var deviceHasLock = true

    static var kindName: String {
        let c = LAContext()
        _ = c.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        switch c.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "your passcode"
        }
    }

    func lock() {
        guard !asking else { return }   // the Face ID sheet itself makes the app inactive for a moment
        locked = true; problem = nil
    }

    func unlock() async {
        guard locked, !asking else { return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-showlock") { return }   // screenshots of the lock screen
        if ProcessInfo.processInfo.arguments.contains("-nolock") { locked = false; return }   // simulator screenshots (debug builds only)
        #endif
        let context = LAContext()
        var why: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &why) else {
            // No passcode set on this device (the only way this policy is unavailable): nothing can be asked.
            deviceHasLock = false; locked = false
            return
        }
        deviceHasLock = true
        asking = true; problem = nil
        defer { asking = false }
        do {
            if try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Homelab Status") { locked = false }
        } catch let e as LAError where [.userCancel, .appCancel, .systemCancel].contains(e.code) {
            // Their choice, or the app went away: stay locked, the button is there.
        } catch {
            problem = error.localizedDescription
        }
    }
}

struct LockScreen: View {
    @EnvironmentObject var lock: AppLock
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(spacing: 14) {
            Spacer()
            Image(systemName: "lock.fill").font(.system(size: 44)).foregroundStyle(.secondary)
            Text(model.siteTitle).font(.title2.weight(.semibold))
            Text("Locked").foregroundStyle(.secondary)
            if let p = lock.problem { Text(p).font(.footnote).foregroundStyle(Color.badText).multilineTextAlignment(.center).padding(.horizontal, 32) }
            Spacer()
            Button { Task { await lock.unlock() } } label: {
                Label("Unlock with \(AppLock.kindName)", systemImage: "faceid").fontWeight(.semibold).frame(maxWidth: 320)
            }
            .buttonStyle(.borderedProminent).controlSize(.large).disabled(lock.asking)
            .padding(.bottom, 40)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemGroupedBackground).ignoresSafeArea())
    }
}
