package dev.webmgr.homelabstatus.widget

import android.content.Context
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.webmgr.homelabstatus.Storage
import dev.webmgr.homelabstatus.api.ApiClient
import dev.webmgr.homelabstatus.api.ApiError
import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.notify.Notifier
import java.util.concurrent.TimeUnit

/** Keeps the widgets' snapshot (and the notifications) fresh: every 15 minutes (with network), on the refresh button, and when the app loads. */
object WidgetSync {
    private const val PERIODIC = "widget-refresh"
    private const val NOW = "widget-refresh-now"

    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    fun schedule(context: Context) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<RefreshWorker>(15, TimeUnit.MINUTES).setConstraints(network).build(),
        )
    }

    fun refreshNow(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            NOW, ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<RefreshWorker>().setConstraints(network).build(),
        )
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
    }

    /** Store [s] and redraw every widget. */
    suspend fun publish(context: Context, s: Snapshot) {
        SnapshotStore.save(context, s)
        try { Notifier.process(context, s) } catch (_: Exception) { }
        StatusWidget().updateAll(context)
        UptimeWidget().updateAll(context)
        UpdatesWidget().updateAll(context)
    }

    /** The app just loaded these: no second fetch needed. */
    suspend fun fromApp(context: Context, status: J, overview: J, infra: J) {
        val s = Snapshot.from(status, overview, infra, System.currentTimeMillis(), SnapshotStore.load(context))
        if (!hasWidgets(context)) { SnapshotStore.save(context, s); try { Notifier.process(context, s) } catch (_: Exception) { }; return }
        publish(context, s)
    }

    suspend fun hasWidgets(context: Context): Boolean {
        val m = GlanceAppWidgetManager(context)
        return listOf(StatusWidget::class.java, UptimeWidget::class.java, UpdatesWidget::class.java).any { m.getGlanceIds(it).isNotEmpty() }
    }

    /** One fetch with the stored device key. Same rules as the app: only 401 + "revoked": true forgets the pairing. */
    suspend fun fetch(context: Context) {
        val storage = Storage(context)
        val base = storage.server
        val token = storage.token
        val previous = SnapshotStore.load(context)
        if (base == null || token == null) { publish(context, Snapshot.Unpaired); return }
        val api = ApiClient(base, token)
        try {
            val status = api.get("status")
            val overview = api.get("overview")
            // /infra is large: only for the Updates widget's titles and containers.
            val infra = if (GlanceAppWidgetManager(context).getGlanceIds(UpdatesWidget::class.java).isNotEmpty()) api.get("infra") else null
            publish(context, Snapshot.from(status, overview, infra, System.currentTimeMillis(), previous))
        } catch (e: ApiError.NotPaired) {
            storage.forgetPairing()
            Notifier.clearState(context)
            publish(context, Snapshot.Unpaired)
        } catch (e: Exception) {
            val old = if (previous.paired) previous else Snapshot(paired = true, title = storage.title ?: "Homelab Status")
            publish(context, old.copy(error = e.message ?: "Couldn't refresh."))
        }
    }
}

class RefreshWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        WidgetSync.fetch(applicationContext)
        return Result.success()
    }
}
