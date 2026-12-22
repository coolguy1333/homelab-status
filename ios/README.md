# Homelab Status for iPhone and iPad

A native SwiftUI app (iOS 17 and later, iPhone and iPad) for your own Homelab Status server. It shows what the
dashboard shows and can approve updates, act on containers and ask the agents, if the person who paired it may.

## Signing in

- **Pairing code** (every server): on the dashboard open **Settings → Phone app → Show a pairing code**, then
  enter the site's address and the code in the app. The app keeps its device token in the Keychain. Behind
  Cloudflare Access you sign in on the website as usual to get the code; the server's `api/app/` path has to be in
  the Access bypass application.
- **Password** (`AUTH_MODE=password` servers only): the dashboard password.

**App lock.** Once paired, the app asks for Face ID (or Touch ID, with the device passcode as the fallback) every
time it is opened or comes back from the background. Nothing is shown or loaded before that. There is no switch
to turn it off; a device with no passcode at all has nothing to ask for and opens directly.

**Widgets.** Three home screen widgets, Status (also for the lock screen), Uptime and Updates, in `Widgets/` and
`WidgetViews/`. The app saves a small summary for them every time it loads, and a paired device's widgets also
refresh by themselves about every 15 minutes (`Shared/WidgetData.swift`). They deliberately show that summary
(counts, site names, what waits for approval) outside the app lock; tapping one opens the app, lock first, on its
page. They need the app group `group.dev.webmgr.homelabstatus` (a re-signed, sideloaded copy gets its own group,
found from its provisioning profile). The simulator in a VM cannot place widgets: `-screen widgets` (with
`-wpage 1`, `-wpage 2` or `-wsample YES`) draws them inside a debug build instead.

**Notifications.** Account > Notifications (off until switched on): sites down and back up, problems, approvals
waiting, and optionally warnings. There is no push service behind them: when iOS gives the app a background refresh
it asks the paired server for its summary and announces what is new (`App/Alerts.swift`, logic in
`App/AlertLogic.swift`). So they are not instant (iOS picks the moments, from 15 minutes to a few hours), they need
a device paired with a code, and their text shows on the lock screen. Check the logic on a Mac with
`swiftc -parse-as-library -o /tmp/alert-logic App/JSON.swift Shared/WidgetData.swift App/AlertLogic.swift Tests/alert-logic.swift && /tmp/alert-logic`.

The server side is described in [docs/API.md](../docs/API.md#paired-devices) and
[docs/CLOUDFLARE_ACCESS.md](../docs/CLOUDFLARE_ACCESS.md#phone-and-tablet-apps).

## Build

The Xcode project is generated with [XcodeGen](https://github.com/yonaskolb/XcodeGen) from `project.yml`
(it is not checked in):

```bash
cd ios
xcodegen generate
xcodebuild -scheme HomelabStatus -destination 'generic/platform=iOS Simulator' build
```

or open `HomelabStatus.xcodeproj` in Xcode (16 or later), pick your team under Signing & Capabilities and run.
Set your team in `Config.xcconfig`; the bundle identifier is in `project.yml` (change it if you sign with your own
account).

Debug builds take launch arguments for testing: `-server <url>`, `-code <pairing code>`, `-password <password>`,
`-screen <overview|guests|updates|uptime|backups|schedule|…>`, `-nolock` (skip the app lock) and
`-showlock` (stay on the lock screen).

## Layout

| Path | What |
|---|---|
| `App/API.swift` | the HTTP client: pairing, the password sign-in, `api/…` paths |
| `App/AppModel.swift` | state, refresh every 30 seconds, the actions |
| `App/Keychain.swift`, `App/JSON.swift` | token storage, loose JSON values |
| `App/Views/` | one file per page |
