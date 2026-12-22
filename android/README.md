# Homelab Status for Android

The native Android app for a Homelab Status server, for phones and tablets. It is built with Kotlin, Jetpack
Compose and Material 3, and is not a WebView. It is the twin of the iOS app in `../ios/App` and works with
any Homelab Status server (2.36.0 or newer).

## Signing in

The app signs in with a pairing code only:

1. On the website, go to Settings > Phone app > Show a pairing code. A code works once, for 10 minutes.
2. In the app, enter the server's address, a device name and the code.

The app trades the code for a device key (`POST /api/app/pair`), keeps that key encrypted with an Android
Keystore key, and sends it as `Authorization: Bearer` to `/api/app/...`.

- The app forgets the key only when the server answers 401 with `"revoked": true`. "Unpair this device"
  also calls `DELETE /api/app/self` first.
- An address typed without a scheme uses `http://` for LAN addresses (private IPv4, `.local`/`.lan`, a
  bare hostname) and `https://` for everything else.
- Plain http works. The address field says it is not encrypted, and it warns when http:// is used for an
  address that is not on your own network.
- Behind Cloudflare Access, `/api/app/` must be in the bypass application: see `../docs/CLOUDFLARE_ACCESS.md`.
  The app follows no redirects and says so when it sees Access.

**App lock:** while the app is paired, it asks for your fingerprint, face or screen lock (BiometricPrompt)
every time it opens or comes back to the front. Until then it shows only a lock screen, and the recents
thumbnail is hidden. A device with no screen lock opens without one, and Account says why.

**Widgets:** Status, Uptime and Updates (Jetpack Glance). They refresh every 15 minutes, from their refresh button, and whenever the app loads. They deliberately show this summary on the home screen without the app lock; tapping one opens the app (lock first) on that page.

**Notifications:** local only (no Firebase). The same 15-minute background check (and the app's own loads) compares the server's answer with what was last seen and posts what is new: sites down and back up, problems, approvals waiting, and warnings (off by default). Turn them on or off in Account > Notifications. The first check after pairing or turning them on only remembers, and nothing is posted while the app is open. The channels are Important (down, problems) and General. Debug builds: `--ez notifyDemo true` posts a sample.

**Phone layout:** bottom navigation (Overview, CTs & VMs, Updates, Uptime, More).

**Tablet or wide-window layout:**
- a navigation rail at medium width, or a permanent drawer at expanded width, listing every page
- list and detail side by side for guests, monitors and update runs

## Build

```sh
export JAVA_HOME=/path/to/jdk21 ANDROID_HOME=/path/to/android-sdk   # JDK 21 and the Android SDK
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest    # JVM tests: URLs, Access redirects, error mapping, loose JSON, pairing rules
./gradlew lint
./gradlew bundleRelease        # unsigned; sign it with your own upload key (never commit keystores)
```

Signed release builds: set `ANDROID_KEYSTORE` (path to a `.jks`), `ANDROID_KEYSTORE_PASSWORD` and optionally
`ANDROID_KEY_ALIAS` (default `homelabstatus`) / `ANDROID_KEY_PASSWORD`, then `./gradlew assembleRelease`.

Every GitHub release has the signed app attached as `homelab-status-android-X.Y.Z.apk` (built by the
`android-apk` job in `.github/workflows/release.yml` from the repository secrets `ANDROID_KEYSTORE_B64`, the
base64 of the keystore, and `ANDROID_KEYSTORE_PASSWORD`). All releases share one key, so a newer APK installs
over an older one. To add the APK to an existing release: run the release workflow by hand with `apk_tag`.

`versionName` in `app/build.gradle.kts` carries `// x-release-please-version`. `versionCode` is derived from it.

## Debug-only launch extras

These are for emulator screenshots and are ignored in release builds:

```sh
adb shell am start -n dev.webmgr.homelabstatus/.MainActivity \
  --es server http://10.0.2.2:3000 --es code ABCD-EFGH --es screen uptime --es detail "'m|<monitorId>'"
```

- `screen`: a page id, such as `overview`, `guests`, `updates`, `uptime`, `backups`, `schedule`, `webmanager`,
  `ci`, `ask`, `activity`, `logs`, `servers` or `account`.
- `detail`: `g|agent|vmid|ct`, `m|id` or `r|agent|runId`.
- `--ez unpair true` goes back to the pairing screen.
