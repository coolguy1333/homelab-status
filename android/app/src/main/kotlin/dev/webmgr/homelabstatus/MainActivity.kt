package dev.webmgr.homelabstatus

import android.content.Intent
import android.os.Bundle
import android.os.Build
import android.view.WindowManager
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.compose.runtime.snapshotFlow
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.material3.Surface
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.windowsizeclass.ExperimentalMaterial3WindowSizeClassApi
import androidx.compose.material3.windowsizeclass.calculateWindowSizeClass
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.fillMaxSize
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.webmgr.homelabstatus.ui.AppRoot
import dev.webmgr.homelabstatus.ui.DebugStart
import dev.webmgr.homelabstatus.ui.HomelabTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class MainActivity : FragmentActivity() {
    companion object {
        /** From a home-screen widget: open on this page (after the app lock, as always). */
        const val EXTRA_PAGE = "dev.webmgr.homelabstatus.PAGE"
    }

    private val model: AppModel by viewModels()
    private val debugStart = mutableStateOf<DebugStart?>(null)

    @OptIn(ExperimentalMaterial3WindowSizeClassApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) { applyPage(intent); applyDebugExtras(intent) }
        setContent {
            val size = calculateWindowSizeClass(this)
            HomelabTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) {
                    AppRoot(model, size.widthSizeClass, debugStart.value) { debugStart.value = null }
                }
            }
        }
        model.requestUnlock = { askToUnlock() }
        if (model.paired) dev.webmgr.homelabstatus.widget.WidgetSync.schedule(this)
        // Hide the app's content in the recents list while it is locked (all of it on Android 13+, where that is simple).
        lifecycleScope.launch {
            snapshotFlow { model.paired to model.locked }.collect { (paired, locked) ->
                if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(!paired)
                if (paired && locked) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }
        // Fresh numbers every 30 s while the app is in front (and at once when it comes back).
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (isActive) {
                    if (model.paired && !model.locked) model.refreshNow()
                    delay(30_000)
                }
            }
        }
    }

    // ---- app lock: fingerprint, face or the device PIN every time the app comes to the front while paired

    private val authenticators =
        if (Build.VERSION.SDK_INT >= 30) BIOMETRIC_STRONG or DEVICE_CREDENTIAL else BIOMETRIC_WEAK or DEVICE_CREDENTIAL
    /** The prompt is up (on older Android the PIN screen is another activity: its onStop must not lock again). */
    private var authenticating = false

    override fun onStart() {
        super.onStart()
        dev.webmgr.homelabstatus.notify.Notifier.foreground = true
        if (!model.paired) return
        val can = BiometricManager.from(this).canAuthenticate(authenticators)
        if (can == BiometricManager.BIOMETRIC_SUCCESS) {
            model.noScreenLock = false
            if (model.locked && !authenticating) askToUnlock()
        } else {
            // No screen lock at all (or no way to check one): the app opens, and Account says why it didn't ask.
            model.noScreenLock = true
            model.locked = false
        }
    }

    override fun onStop() {
        super.onStop()
        dev.webmgr.homelabstatus.notify.Notifier.foreground = false
        if (model.paired && !authenticating && !isChangingConfigurations) model.locked = true
    }

    private fun askToUnlock() {
        if (authenticating) return
        authenticating = true
        model.unlockError = null
        val prompt = BiometricPrompt(this, ContextCompat.getMainExecutor(this), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                authenticating = false
                model.locked = false
            }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                authenticating = false
                if (errorCode != BiometricPrompt.ERROR_USER_CANCELED && errorCode != BiometricPrompt.ERROR_CANCELED &&
                    errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON) model.unlockError = errString.toString()
            }
        })
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("Unlock ${model.siteTitle}")
            .setSubtitle("Use your fingerprint, face or screen lock")
            .setAllowedAuthenticators(authenticators)
            .build()
        try { prompt.authenticate(info) } catch (e: Exception) { authenticating = false; model.unlockError = e.message }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applyPage(intent)
        applyDebugExtras(intent)
    }

    private fun applyPage(intent: Intent?) {
        intent?.getStringExtra(EXTRA_PAGE)?.let { debugStart.value = DebugStart(it, null) }
    }

    /**
     * Debug builds only, for screenshots in the emulator:
     * `adb shell am start -n dev.webmgr.homelabstatus/.MainActivity --es server http://10.0.2.2:18765 --es code ABCD-EFGH --es screen backups`
     * Extras: pinWidget=status|uptime|updates (asks the launcher to add that widget), server + code (pair, unless already paired with that server), screen (a page id, e.g. guests, uptime,
     * schedule, account), detail ("g|agent|vmid|ct", "m|monitorId", "r|agent|runId"), unpair=true (back to pairing).
     */
    private fun applyDebugExtras(intent: Intent?) {
        if (!BuildConfig.DEBUG || intent == null) return
        val x = intent.extras ?: return
        if (x.getBoolean("unpair", false) || x.getString("unpair") == "true") model.unpair()
        val server = x.getString("server")
        val code = x.getString("code")
        if (server != null) {
            model.serverText = server
            if (code != null && !(model.paired && model.serverBase == dev.webmgr.homelabstatus.api.ServerAddress.normalize(server))) {
                if (model.paired) model.unpair()
                model.pair(code)
            }
        }
        // notifyDemo=true: pretends the first site that is up went down and a new problem appeared, and posts that.
        if (x.getBoolean("notifyDemo", false)) {
            val app = applicationContext
            kotlin.concurrent.thread {
                val base = dev.webmgr.homelabstatus.widget.SnapshotStore.load(app)
                val n = dev.webmgr.homelabstatus.notify.Notifier
                n.clearState(app)
                n.process(app, base, forcePost = true) // first run: only remembers
                val up = base.monitors.firstOrNull { !it.paused && it.status == "up" }
                n.process(app, base.copy(
                    monitors = base.monitors.map { if (it == up) it.copy(status = "down") else it },
                    attention = base.attention + dev.webmgr.homelabstatus.widget.Snapshot.Line("error", "Demo problem 1 seen 3 min ago"),
                    approvals = base.approvals + 1,
                ), forcePost = true)
            }
        }
        x.getString("pinWidget")?.let { w ->
            val cls = when (w) {
                "status" -> dev.webmgr.homelabstatus.widget.StatusWidgetReceiver::class.java
                "uptime" -> dev.webmgr.homelabstatus.widget.UptimeWidgetReceiver::class.java
                else -> dev.webmgr.homelabstatus.widget.UpdatesWidgetReceiver::class.java
            }
            android.appwidget.AppWidgetManager.getInstance(this).requestPinAppWidget(android.content.ComponentName(this, cls), null, null)
        }
        val screen = x.getString("screen")
        val detail = x.getString("detail")
        if (screen != null || detail != null) debugStart.value = DebugStart(screen, detail)
    }
}
