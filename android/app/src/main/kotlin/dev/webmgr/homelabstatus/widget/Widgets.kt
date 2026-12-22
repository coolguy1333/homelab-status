package dev.webmgr.homelabstatus.widget

import android.content.Context
import android.content.Intent
import android.os.Build
import android.text.format.DateUtils
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.ActionParameters
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.color.ColorProvider
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.material3.ColorProviders
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import dev.webmgr.homelabstatus.MainActivity
import dev.webmgr.homelabstatus.R
import dev.webmgr.homelabstatus.ui.BrandDark
import dev.webmgr.homelabstatus.ui.BrandLight
import java.util.Locale

// The widgets show only this summary on the home screen; everything else stays behind the app lock.

private val Good = ColorProvider(day = Color(0xFF16A34A), night = Color(0xFF4ADE80))
private val Warn = ColorProvider(day = Color(0xFFD97706), night = Color(0xFFFBBF24))
private val Bad = ColorProvider(day = Color(0xFFDC2626), night = Color(0xFFF87171))
private val Idle = ColorProvider(day = Color(0xFF8A938A), night = Color(0xFF8B9389))

/** Opens the app on [page] (the app asks for the lock first, as always). */
private fun openApp(context: Context, page: String) =
    actionStartActivity(Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        putExtra(MainActivity.EXTRA_PAGE, page)
    })

class RefreshCallback : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        WidgetSync.refreshNow(context)
    }
}

/** Shared frame: theme, background, title row with the refresh button, "updated …" line, tap opens [page]. */
@Composable
private fun Frame(s: Snapshot, title: String, page: String, content: @Composable () -> Unit) {
    val context = LocalContext.current
    val colors = if (Build.VERSION.SDK_INT >= 31) GlanceTheme.colors else ColorProviders(light = BrandLight, dark = BrandDark)
    GlanceTheme(colors = colors) {
        Column(
            GlanceModifier.fillMaxSize().cornerRadius(20.dp).background(GlanceTheme.colors.widgetBackground)
                .padding(horizontal = 14.dp, vertical = 10.dp).clickable(openApp(context, page)),
        ) {
            Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Image(ImageProvider(R.drawable.logo), contentDescription = null, modifier = GlanceModifier.size(18.dp))
                Spacer(GlanceModifier.width(6.dp))
                Text(title, maxLines = 1, style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 14.sp, fontWeight = FontWeight.Medium),
                    modifier = GlanceModifier.defaultWeight())
                if (s.paired) Image(
                    ImageProvider(R.drawable.ic_widget_refresh), contentDescription = "Refresh",
                    colorFilter = ColorFilter.tint(GlanceTheme.colors.onSurfaceVariant),
                    modifier = GlanceModifier.size(28.dp).padding(4.dp).clickable(actionRunCallback<RefreshCallback>()),
                )
            }
            Spacer(GlanceModifier.height(6.dp))
            if (!s.paired) {
                Text("Open the app to pair", style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 13.sp))
            } else if (s.updatedAt == null) {
                Text(s.error ?: "Loading…", style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 13.sp))
            } else {
                Box(GlanceModifier.defaultWeight().fillMaxWidth()) { content() }
                Spacer(GlanceModifier.height(4.dp))
                Text(
                    updatedLine(s), maxLines = 1,
                    style = TextStyle(color = if (s.error != null) Warn else GlanceTheme.colors.onSurfaceVariant, fontSize = 11.sp),
                )
            }
        }
    }
}

private fun updatedLine(s: Snapshot): String {
    val at = s.updatedAt ?: return ""
    val now = System.currentTimeMillis()
    val ago = if (now - at < 60_000) "just now" else DateUtils.getRelativeTimeSpanString(at, now, DateUtils.MINUTE_IN_MILLIS).toString()
    return if (s.error != null) "Updated $ago · couldn't refresh" else "Updated $ago"
}

@Composable
private fun Dot(color: ColorProvider) {
    Box(GlanceModifier.size(8.dp).cornerRadius(4.dp).background(color)) {}
}

@Composable
private fun Count(value: String, label: String, color: ColorProvider, modifier: GlanceModifier) {
    Column(modifier) {
        Text(value, maxLines = 1, style = TextStyle(color = color, fontSize = 18.sp, fontWeight = FontWeight.Bold))
        Text(label, maxLines = 1, style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 11.sp))
    }
}

private fun pct(v: Double?): String = when {
    v == null -> "—"
    v >= 99.995 -> "100%"
    else -> String.format(Locale.getDefault(), "%.2f%%", v)
}

// ---------------------------------------------------------------- 1. Status

class StatusWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideContent {
            val s by SnapshotStore.flow(context).collectAsState()
            Frame(s, s.title, "overview") { StatusBody(s) }
        }
    }
}

@Composable
private fun StatusBody(s: Snapshot) {
    val tall = LocalSize.current.height >= 150.dp
    Column(GlanceModifier.fillMaxSize()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Dot(if (s.problems == 0) Good else if (s.attention.any { it.level == "error" }) Bad else Warn)
            Spacer(GlanceModifier.width(8.dp))
            Text(
                if (s.problems == 0) "All good" else if (s.problems == 1) "1 problem" else "${s.problems} problems",
                style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 17.sp, fontWeight = FontWeight.Bold),
            )
        }
        s.attention.take(if (tall) 2 else 1).forEach {
            Text(it.text, maxLines = 2, style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp),
                modifier = GlanceModifier.padding(top = 2.dp))
        }
        Spacer(GlanceModifier.defaultWeight())
        Row(GlanceModifier.fillMaxWidth()) {
            Count("${s.sitesUp}/${s.sitesTotal}", "sites up", if (s.sitesDown > 0) Bad else GlanceTheme.colors.onSurface, GlanceModifier.defaultWeight())
            Count("${s.approvals}", "approvals", if (s.approvals > 0) Warn else GlanceTheme.colors.onSurface, GlanceModifier.defaultWeight())
            Count("${s.agentsOnline}/${s.agentsTotal}", "agents", if (s.agentsOnline < s.agentsTotal) Bad else GlanceTheme.colors.onSurface, GlanceModifier.defaultWeight())
        }
    }
}

// ---------------------------------------------------------------- 2. Uptime

class UptimeWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideContent {
            val s by SnapshotStore.flow(context).collectAsState()
            Frame(s, "Uptime · ${s.sitesUp}/${s.sitesTotal} up", "uptime") { UptimeBody(s) }
        }
    }
}

@Composable
private fun UptimeBody(s: Snapshot) {
    if (s.monitors.isEmpty()) {
        Text("No monitors yet.", style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 13.sp))
        return
    }
    LazyColumn(GlanceModifier.fillMaxSize()) {
        items(s.monitors) { m ->
            val dim = m.paused
            Row(GlanceModifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                Dot(if (m.paused) Idle else when (m.status) { "up" -> Good; "down" -> Bad; "pending" -> Warn; else -> Idle })
                Spacer(GlanceModifier.width(8.dp))
                Text(m.name, maxLines = 1, modifier = GlanceModifier.defaultWeight(),
                    style = TextStyle(color = if (dim) GlanceTheme.colors.onSurfaceVariant else GlanceTheme.colors.onSurface, fontSize = 13.sp))
                Spacer(GlanceModifier.width(6.dp))
                Text(if (m.paused) "paused" else pct(m.uptime24h), maxLines = 1,
                    style = TextStyle(color = if (m.status == "down" && !dim) Bad else GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp))
            }
        }
    }
}

// ---------------------------------------------------------------- 3. Updates

class UpdatesWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        // Placing this widget is what makes the background job fetch /infra: get it once now.
        if (!SnapshotStore.load(context).hasInfra) WidgetSync.refreshNow(context)
        provideContent {
            val s by SnapshotStore.flow(context).collectAsState()
            Frame(s, "Updates", "updates") { UpdatesBody(s) }
        }
    }
}

@Composable
private fun UpdatesBody(s: Snapshot) {
    data class Item(val dot: ColorProvider, val text: String, val end: String?)
    val items = buildList {
        if (s.approvals == 0) add(Item(Good, "No approvals waiting", null))
        else {
            add(Item(Warn, if (s.approvals == 1) "1 approval waiting" else "${s.approvals} approvals waiting", null))
            s.approvalTitles.forEach { add(Item(Warn, it, null)) }
        }
        if (s.hasInfra) {
            if (s.updates.isEmpty()) add(Item(Good, "Every container is up to date", null))
            else s.updates.forEach {
                add(Item(if (it.security > 0) Bad else Warn, "${it.name} · ${it.host}", if (it.security > 0) "${it.count} (${it.security} security)" else "${it.count}"))
            }
        }
    }
    LazyColumn(GlanceModifier.fillMaxSize()) {
        items(items) { i ->
            Row(GlanceModifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                Dot(i.dot)
                Spacer(GlanceModifier.width(8.dp))
                Text(i.text, maxLines = 2, modifier = GlanceModifier.defaultWeight(),
                    style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = 13.sp))
                if (i.end != null) Spacer(GlanceModifier.width(6.dp))
                i.end?.let { Text(it, maxLines = 1, style = TextStyle(color = GlanceTheme.colors.onSurfaceVariant, fontSize = 12.sp)) }
            }
        }
    }
}

// ---------------------------------------------------------------- receivers

class StatusWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = StatusWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); WidgetSync.schedule(context); WidgetSync.refreshNow(context) }
}

class UptimeWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = UptimeWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); WidgetSync.schedule(context); WidgetSync.refreshNow(context) }
}

class UpdatesWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = UpdatesWidget()
    override fun onEnabled(context: Context) { super.onEnabled(context); WidgetSync.schedule(context); WidgetSync.refreshNow(context) }
}
