package dev.webmgr.homelabstatus.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsBottomHeight
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import dev.webmgr.homelabstatus.api.J
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

// ---------------------------------------------------------------- status tones

enum class Tone {
    Good, Warn, Bad, Idle;

    val label: String get() = when (this) { Good -> "OK"; Warn -> "Warning"; Bad -> "Problem"; Idle -> "Unknown" }

    companion object {
        fun of(status: String?): Tone = when (status ?: "") {
            "up", "running", "ok", "OK", "online", "success", "done" -> Good
            "down", "failed", "error", "problems", "offline", "failure", "rolled-back" -> Bad
            "pending", "warn", "warning", "warnings", "stale", "queued", "starting" -> Warn
            else -> Idle
        }
    }
}

@Composable
fun Tone.color(): Color = LocalStatusColors.current.let {
    when (this) { Tone.Good -> it.good; Tone.Warn -> it.warn; Tone.Bad -> it.bad; Tone.Idle -> it.idle }
}

/** A coloured dot. TalkBack reads [label] (or OK / Warning / Problem / Unknown). */
@Composable
fun StatusDot(tone: Tone, label: String? = null, size: Int = 10) {
    val c = tone.color()
    Box(
        Modifier
            .size(size.dp)
            .clip(CircleShape)
            .background(c)
            .semantics { contentDescription = label ?: tone.label }
    )
}

/** A labelled usage bar: "Memory ▓▓▓░░ 34%". */
@Composable
fun Meter(label: String, fraction: Double?, detail: String? = null) {
    val f = (fraction ?: 0.0).coerceIn(0.0, 1.0)
    val pct = (f * 100).roundToInt()
    val s = LocalStatusColors.current
    val color = when { f >= 0.9 -> s.bad; f >= 0.75 -> s.warn; else -> s.good }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .clearAndSetSemantics { contentDescription = if (fraction == null) "$label unknown" else "$label $pct percent${detail?.let { ", $it" } ?: ""}" }
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                if (fraction == null) "—" else (detail ?: "$pct%"),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Spacer(Modifier.height(4.dp))
        LinearProgressIndicator(
            progress = { f.toFloat() }, color = color, trackColor = MaterialTheme.colorScheme.surfaceVariant,
            strokeCap = StrokeCap.Round, gapSize = 0.dp, drawStopIndicator = {},
            modifier = Modifier.fillMaxWidth().height(6.dp),
        )
    }
}

@Composable
fun Pill(text: String, tone: Tone = Tone.Idle) {
    val c = if (tone == Tone.Idle) MaterialTheme.colorScheme.onSurfaceVariant else tone.color()
    Text(
        text.uppercase(),
        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
        color = c, maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(c.copy(alpha = 0.14f))
            .padding(horizontal = 7.dp, vertical = 2.dp),
    )
}

/** The row used all over: a dot, a title, a quieter line under it, and a value on the right. */
@Composable
fun InfoRow(
    tone: Tone?,
    title: String,
    subtitle: String? = null,
    trailing: String? = null,
    toneLabel: String? = null,
    selected: Boolean = false,
    below: (@Composable () -> Unit)? = null,
    end: (@Composable () -> Unit)? = null,
    // Last, so a trailing lambda is always the click (never a composable slot run during composition).
    onClick: (() -> Unit)? = null,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (selected) Modifier.background(MaterialTheme.colorScheme.secondaryContainer) else Modifier)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 10.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (tone != null) StatusDot(tone, toneLabel)
        Column(Modifier.weight(1f)) {
            Text(title.ifEmpty { "—" }, style = MaterialTheme.typography.bodyLarge)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (below != null) { Spacer(Modifier.height(4.dp)); below() }
        }
        if (!trailing.isNullOrBlank()) {
            Text(
                trailing, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2, modifier = Modifier.widthIn(max = 140.dp),
            )
        }
        end?.invoke()
        if (onClick != null && !LocalListPane.current) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** True inside the list pane of a two-pane layout: rows open beside the list, so they show no chevron. */
val LocalListPane = androidx.compose.runtime.staticCompositionLocalOf { false }

/** "Label ........ value" (SwiftUI's LabeledContent): the value is right-aligned and wraps under itself. */
@Composable
fun LabeledRow(label: String, value: String, valueContent: (@Composable () -> Unit)? = null) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 10.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(end = 16.dp))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
            if (valueContent != null) valueContent() else Text(
                value.ifEmpty { "—" }, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = androidx.compose.ui.text.style.TextAlign.End,
            )
        }
    }
}

@Composable
fun EmptyNote(text: String) {
    Text(
        text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp),
    )
}

@Composable
fun SwitchRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Switch) { onChange(!checked) }
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        Switch(checked = checked, onCheckedChange = null)
    }
}

@Composable
fun ActionRow(label: String, icon: ImageVector, destructive: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val c = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(icon, contentDescription = null, tint = c)
        Text(label, style = MaterialTheme.typography.bodyLarge, color = c)
    }
}

/** Monospaced line, for logs. */
@Composable
fun LogLine(text: String, level: String?, sub: String? = null) {
    val s = LocalStatusColors.current
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp)) {
        Text(
            text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
            color = when (level) { "error" -> s.bad; "warn" -> s.warn; else -> MaterialTheme.colorScheme.onSurface },
        )
        if (!sub.isNullOrBlank()) Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** The last checks as small bars, like the site. Decorative: the row says the status in words. */
@Composable
fun RecentBars(checks: List<J>) {
    val s = LocalStatusColors.current
    Row(Modifier.clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        checks.takeLast(30).forEach { c ->
            Box(Modifier.width(3.dp).height(12.dp).clip(RoundedCornerShape(1.dp)).background(if (c["ok"].flag) s.good else s.bad))
        }
    }
}

@Composable
fun SearchField(value: String, onChange: (String) -> Unit, placeholder: String) {
    val focus = LocalFocusManager.current
    OutlinedTextField(
        value = value, onValueChange = onChange, singleLine = true,
        placeholder = { Text(placeholder) },
        leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
        trailingIcon = if (value.isNotEmpty()) ({ IconButton(onClick = { onChange("") }) { Icon(Icons.Filled.Clear, contentDescription = "Clear search") } }) else null,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        shape = RoundedCornerShape(28.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    )
}

@Composable
fun ConfirmDialog(
    title: String,
    text: String?,
    confirm: String,
    destructive: Boolean = false,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = text?.let { { Text(it, style = MaterialTheme.typography.bodyMedium) } },
        confirmButton = {
            TextButton(onClick = { onDismiss(); onConfirm() }) {
                Text(confirm, color = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** An action waiting for "are you sure?". */
@Immutable
data class Pending(val title: String, val text: String?, val confirm: String, val destructive: Boolean = false, val run: () -> Unit)

@Composable
fun PendingDialog(p: Pending?, onDismiss: () -> Unit) {
    if (p != null) ConfirmDialog(p.title, p.text, p.confirm, p.destructive, p.run, onDismiss)
}

// ---------------------------------------------------------------- grouped lists

private val CardShape = 16.dp

/** A small heading over a group of rows. */
fun LazyListScope.header(text: String) {
    item(contentType = "header") {
        Text(
            text, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.padding(start = 32.dp, end = 32.dp, top = 20.dp, bottom = 8.dp).semantics { heading() },
        )
    }
}

/** Quiet text under a group. */
fun LazyListScope.footnote(text: String) {
    item(contentType = "footnote") {
        Text(
            text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(start = 32.dp, end = 32.dp, top = 6.dp),
        )
    }
}

@Composable
private fun GroupSurface(first: Boolean, last: Boolean, content: @Composable () -> Unit) {
    val r = CardShape
    val shape = RoundedCornerShape(
        topStart = if (first) r else 0.dp, topEnd = if (first) r else 0.dp,
        bottomStart = if (last) r else 0.dp, bottomEnd = if (last) r else 0.dp,
    )
    Surface(
        shape = shape, color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
    ) {
        Column {
            content()
            if (!last) HorizontalDivider(Modifier.padding(start = 16.dp), color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
        }
    }
}

/** Rows drawn as one rounded card, each its own lazy item (so long lists stay fast). */
fun <T> LazyListScope.rows(items: List<T>, row: @Composable (T) -> Unit) {
    itemsIndexed(items, contentType = { _, _ -> "row" }) { i, x ->
        GroupSurface(first = i == 0, last = i == items.lastIndex) { row(x) }
    }
}

/** One card holding a few composables (dividers between them are up to the caller). */
fun LazyListScope.card(content: @Composable ColumnScope.() -> Unit) {
    item(contentType = "card") {
        GroupSurface(first = true, last = true) { Column(content = content) }
    }
}

/** Several rows in one card, with dividers. For short fixed groups. */
fun LazyListScope.group(vararg parts: (@Composable () -> Unit)?) {
    val list = parts.filterNotNull()
    if (list.isEmpty()) return
    rows(list) { it() }
}

// ---------------------------------------------------------------- page frame

/** A page: top bar, pull to refresh, a centred list no wider than reads well, and the "updated" line at the end. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PageScaffold(
    title: String,
    refreshing: Boolean,
    onRefresh: () -> Unit,
    onBack: (() -> Unit)? = null,
    footer: (@Composable () -> Unit)? = null,
    listState: LazyListState = rememberLazyListState(),
    maxWidth: Int = 840,
    content: LazyListScope.() -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = {
                    if (onBack != null) IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") }
                },
                actions = { IconButton(onClick = onRefresh) { Icon(Icons.Filled.Refresh, contentDescription = "Refresh") } },
            )
        },
        contentWindowInsets = WindowInsets(0),
        containerColor = MaterialTheme.colorScheme.surface,
    ) { pad ->
        PullToRefreshBox(isRefreshing = refreshing, onRefresh = onRefresh, modifier = Modifier.padding(pad).fillMaxSize()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize().widthIn(max = maxWidth.dp),
                    contentPadding = PaddingValues(bottom = 24.dp),
                ) {
                    content()
                    if (footer != null) item { Box(Modifier.padding(horizontal = 32.dp, vertical = 16.dp)) { footer() } }
                    // Room for the gesture bar (tablets, no bottom bar) and the keyboard, whatever is not taken yet.
                    item { Spacer(Modifier.windowInsetsBottomHeight(WindowInsets.safeDrawing)) }
                }
            }
        }
    }
}

/** Under each main list: the load error, or when it was last updated. */
@Composable
fun LoadFooter(error: String?, loadedAt: Long?) {
    if (error != null) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Filled.ErrorOutline, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(18.dp))
            Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
    } else if (loadedAt != null) {
        Text("Updated ${Fmt.time(loadedAt)}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

// ---------------------------------------------------------------- formatting

object Fmt {
    fun ago(ms: Long?, now: Long = System.currentTimeMillis()): String {
        if (ms == null) return "—"
        val s = ((now - ms) / 1000).toInt()
        if (s < 0) return "in " + span(-s)
        return if (s < 5) "just now" else span(s) + " ago"
    }

    fun span(sec: Int): String {
        val s = abs(sec)
        if (s < 60) return "${s}s"
        if (s < 3600) return "${s / 60}m"
        if (s < 86400) { val h = s / 3600; val m = (s % 3600) / 60; return if (m > 0 && h < 10) "${h}h ${m}m" else "${h}h" }
        val d = s / 86400; val h = (s % 86400) / 3600
        return if (h > 0 && d < 10) "${d}d ${h}h" else "${d}d"
    }

    fun bytes(n: Double?): String {
        if (n == null || n <= 0) return "—"
        val units = listOf("bytes", "KB", "MB", "GB", "TB", "PB")
        var v = n; var i = 0
        while (v >= 1024 && i < units.lastIndex) { v /= 1024; i++ }
        return if (i == 0) "${v.toLong()} bytes" else if (v >= 100) "${v.roundToInt()} ${units[i]}" else String.format(Locale.getDefault(), "%.1f %s", v, units[i])
    }

    fun pct(n: Double?): String = when {
        n == null -> "—"
        n >= 99.995 -> "100%"
        else -> String.format(Locale.getDefault(), "%.2f%%", n)
    }

    fun frac(used: Double?, total: Double?): Double? = if (used == null || total == null || total <= 0) null else used / total

    fun whenAt(ms: Long?): String = ms?.let { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it)) } ?: "—"

    fun time(ms: Long): String = DateFormat.getTimeInstance(DateFormat.MEDIUM).format(Date(ms))

    fun plural(n: Int, one: String, many: String = one + "s") = "$n ${if (n == 1) one else many}"
}
