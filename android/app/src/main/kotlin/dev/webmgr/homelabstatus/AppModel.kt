package dev.webmgr.homelabstatus

import android.app.Application
import android.os.Build
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.neverEqualPolicy
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.webmgr.homelabstatus.api.ApiClient
import dev.webmgr.homelabstatus.api.ApiError
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.api.ServerAddress
import dev.webmgr.homelabstatus.api.jsonBody
import dev.webmgr.homelabstatus.api.seg
import dev.webmgr.homelabstatus.notify.Notifier
import dev.webmgr.homelabstatus.widget.Snapshot
import dev.webmgr.homelabstatus.widget.WidgetSync
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

/** Everything the screens show, and every action they can take. */
class AppModel(app: Application) : AndroidViewModel(app) {
    private val storage = Storage(app)

    var paired by mutableStateOf(false); private set
    var serverText by mutableStateOf(storage.server ?: "")
    var siteTitle by mutableStateOf(storage.title ?: "Homelab Status"); private set
    var busy by mutableStateOf(false); private set
    var problem by mutableStateOf<String?>(null)   // shown on the pairing screen
    var notice by mutableStateOf<String?>(null)    // shown as a snackbar after an action

    var status by mutableStateOf(J.Null, neverEqualPolicy()); private set       // /status: monitors, who, canControl
    var overview by mutableStateOf(J.Null, neverEqualPolicy()); private set     // /overview: needs attention + counts
    var infra by mutableStateOf(J.Null, neverEqualPolicy()); private set        // /infra: agents, services, backups
    var schedule by mutableStateOf(J.Null, neverEqualPolicy()); private set
    var ci by mutableStateOf(J.Null, neverEqualPolicy()); private set
    var webmanager by mutableStateOf(J.Null, neverEqualPolicy()); private set
    var servers by mutableStateOf(J.Null, neverEqualPolicy()); private set
    var loadedAt by mutableStateOf<Long?>(null); private set
    var loadError by mutableStateOf<String?>(null); private set
    var refreshing by mutableStateOf(false); private set

    private var api: ApiClient? = null
    private val refreshLock = Mutex()

    val canControl: Boolean get() = status["canControl"].flag
    val agents: List<J> get() = infra["agents"].arr
    val userName: String get() = status["user"]["email"].str ?: status["user"]["name"].str ?: ""
    val serverBase: String? get() = api?.base
    val deviceName: String? get() = storage.deviceName
    val deviceId: String? get() = storage.deviceId
    val pairedAt: Long get() = storage.pairedAt

    init {
        val base = storage.server
        val token = storage.token
        if (base != null && token != null) {
            api = ApiClient(base, token)
            paired = true
        }
    }

    /** What the server calls this device in Settings: maker and model, e.g. "Google Pixel 8". */
    fun defaultDeviceName(): String {
        val named = try { Settings.Global.getString(getApplication<Application>().contentResolver, Settings.Global.DEVICE_NAME) } catch (_: Exception) { null }
        val maker = Build.MANUFACTURER.orEmpty().replaceFirstChar { it.uppercase() }
        val model = Build.MODEL.orEmpty()
        val m = if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model".trim()
        return (named?.takeIf { it.isNotBlank() && !it.startsWith("sdk_") } ?: m).ifBlank { "Android" }.take(60)
    }

    // ---- pairing

    // ---- app lock (MainActivity asks for the fingerprint/face/PIN; these only hold the state)

    /** Paired and not unlocked since the app last came to the front: only the lock screen shows. */
    var locked by mutableStateOf(true)
    /** The device has no screen lock at all, so the app opens without one (said on the Account page). */
    var noScreenLock by mutableStateOf(false)
    /** Set by the activity: shows the system's unlock prompt. */
    var requestUnlock: (() -> Unit)? = null
    var unlockError by mutableStateOf<String?>(null)

    /** What the server will call this device (editable on the pairing screen). */
    var deviceNameText by mutableStateOf(defaultDeviceName())

    fun pair(code: String) {
        val base = ServerAddress.normalize(serverText)
        if (base == null) { problem = "Enter your server's address, for example status.example.com or http://192.168.1.20:3000."; return }
        if (code.count { it.isLetterOrDigit() } < 8) { problem = "Enter the 8-character code from Settings > Phone app on the dashboard."; return }
        if (busy) return
        busy = true; problem = null
        viewModelScope.launch {
            try {
                val name = deviceNameText.trim().ifEmpty { defaultDeviceName() }.take(60)
                val client = ApiClient(base)
                val r = withContext(Dispatchers.IO) { client.pair(code, name) }
                client.token = r.token
                storage.server = base
                storage.token = r.token
                storage.title = r.title
                storage.deviceId = r.device["id"].str
                storage.deviceName = r.device["name"].str ?: name
                storage.pairedAt = System.currentTimeMillis()
                if (storage.token == null) throw ApiError.Unreachable("This phone could not store the pairing safely (its keystore failed).")
                api = client
                serverText = base
                r.title?.takeIf { it.isNotBlank() }?.let { siteTitle = it }
                locked = false // just proved who it is by pairing
                WidgetSync.schedule(getApplication())
                Notifier.clearState(getApplication()) // a new pairing starts by only remembering what is there
                paired = true
                busy = false
                // A failed first load (network, a 429...) keeps the fresh pairing: the error shows on the signed-in pages.
                refreshNow()
            } catch (e: ApiError) {
                problem = e.message
            } catch (e: Exception) {
                problem = e.message ?: "Pairing failed."
            } finally {
                busy = false
            }
        }
    }

    /** "Unpair this device": tell the server (DELETE /api/app/self, best effort), then forget the pairing here. */
    fun unpairFromServer() {
        val client = api
        viewModelScope.launch {
            if (client != null) {
                try { withContext(Dispatchers.IO) { client.call("DELETE", "self") } } catch (_: Exception) { }
            }
            unpair()
        }
    }

    /** Forget the pairing on this phone only (used when the server says the token was revoked). */
    fun unpair(message: String? = null) {
        storage.forgetPairing()
        val app = getApplication<Application>()
        WidgetSync.cancel(app)
        Notifier.clearState(app)
        viewModelScope.launch(Dispatchers.IO) { try { WidgetSync.publish(app, Snapshot.Unpaired) } catch (_: Exception) { } }
        api = null
        paired = false
        problem = message
        clearData()
    }

    private fun clearData() {
        status = J.Null; overview = J.Null; infra = J.Null; schedule = J.Null; ci = J.Null; webmanager = J.Null; servers = J.Null
        loadedAt = null; loadError = null
    }

    // ---- loading

    private fun handle(e: Throwable) {
        when (e) {
            // Only a 401 with "revoked": true ends the pairing. A 403, a 429, other 401s, Access and network errors keep it.
            is ApiError.NotPaired -> unpair(e.message)
            else -> loadError = e.message ?: e.javaClass.simpleName
        }
    }

    /** The three answers every main screen needs. From a pull or the refresh button: shows the spinner. */
    fun refresh() { viewModelScope.launch { refreshNow(user = true) } }

    /** [user] = someone asked for it (spinner); the 30 s tick and reloads after an action stay quiet. */
    suspend fun refreshNow(user: Boolean = false) {
        val api = api ?: return
        if (!refreshLock.tryLock()) return
        if (user) refreshing = true
        try {
            val (st, ov, inf) = withContext(Dispatchers.IO) {
                val s = async { api.get("status") }
                val o = async { api.get("overview") }
                val i = async { api.get("infra") }
                Triple(s.await(), o.await(), i.await())
            }
            // Never seen with a device token (an unknown one gets 401 "revoked"), so it keeps the pairing too.
            if (!st["authed"].flag) throw ApiError.Server(200, "The server did not sign this device in. Try again later, or pair again from Settings > Account.")
            status = st; overview = ov; infra = inf
            // The widgets get the same numbers (no second fetch).
            val app = getApplication<Application>()
            viewModelScope.launch(Dispatchers.IO) { try { WidgetSync.fromApp(app, st, ov, inf) } catch (_: Exception) { } }
            st["title"].str?.takeIf { it.isNotBlank() }?.let { siteTitle = it; storage.title = it }
            loadedAt = System.currentTimeMillis(); loadError = null
        } catch (e: Exception) {
            handle(e)
        } finally {
            refreshing = false
            refreshLock.unlock()
        }
    }

    enum class Extra(val path: String) { Schedule("schedule"), CI("ci"), WebManager("webmanager"), Servers("servers") }

    fun load(which: Extra) {
        viewModelScope.launch {
            val r = fetch(which.path) ?: return@launch
            when (which) {
                Extra.Schedule -> schedule = r
                Extra.CI -> ci = r
                Extra.WebManager -> webmanager = r
                Extra.Servers -> servers = r
            }
        }
    }

    /** One GET; null (and the error shown) when it failed. */
    suspend fun fetch(path: String): J? {
        val api = api ?: return null
        return try { withContext(Dispatchers.IO) { api.get(path) } } catch (e: Exception) { handle(e); null }
    }

    // ---- actions (the server checks every one again: only devices that may control get through)

    private fun act(done: String, method: String, path: String, body: JsonObject? = null, after: (suspend () -> Unit)? = null) {
        val api = api ?: return
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.call(method, path, body) }
                notice = done
                refreshNow()
                after?.invoke()
            } catch (e: ApiError.NotPaired) {
                handle(e)
            } catch (e: Exception) {
                notice = e.message ?: "That did not work."
            }
        }
    }

    fun decide(agent: String, id: String, approve: Boolean) = act(
        if (approve) "Approved. The agent picks it up within a minute." else "Denied.",
        "POST", "infra/${seg(agent)}/decision", jsonBody("id" to id, "decision" to if (approve) "approve" else "deny"),
    )

    fun containerAction(agent: String, type: String, vmid: Int?) = act(
        "Sent to $agent. It shows under Activity when done.",
        "POST", "infra/${seg(agent)}/actions", if (vmid != null) jsonBody("type" to type, "vmid" to vmid) else jsonBody("type" to type),
    )

    fun checkNow(monitorId: String, after: suspend () -> Unit) = act("Checked.", "POST", "monitors/${seg(monitorId)}/check", after = after)
    fun setPaused(monitorId: String, paused: Boolean, after: suspend () -> Unit) =
        act(if (paused) "Paused." else "Resumed.", "PUT", "monitors/${seg(monitorId)}", jsonBody("paused" to paused), after)

    fun ask(agent: String, text: String) =
        act("Sent. The answer appears here when the agent has it.", "POST", "infra/${seg(agent)}/tasks", jsonBody("text" to text))

    fun runNow(job: Long) = act("Starting a runner for it.", "POST", "ci/promote", jsonBody("job" to job)) { fetch("ci")?.let { ci = it } }
}
