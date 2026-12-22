package dev.webmgr.homelabstatus.ui

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext

/** The site's green (#16a34a) when the phone has no Material You colours (Android 11 and older). */
internal val BrandLight = lightColorScheme(
    primary = Color(0xFF15803D), onPrimary = Color.White,
    primaryContainer = Color(0xFFBBF7D0), onPrimaryContainer = Color(0xFF052E16),
    secondary = Color(0xFF4B6352), onSecondary = Color.White,
    secondaryContainer = Color(0xFFCDE9D3), onSecondaryContainer = Color(0xFF082011),
    tertiary = Color(0xFF3A6470), onTertiary = Color.White,
    background = Color(0xFFF8FAF6), onBackground = Color(0xFF191C19),
    surface = Color(0xFFF8FAF6), onSurface = Color(0xFF191C19),
    surfaceVariant = Color(0xFFDDE5DB), onSurfaceVariant = Color(0xFF414941),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFF2F5EF),
    surfaceContainer = Color(0xFFECF0E9), surfaceContainerHigh = Color(0xFFE6EAE3), surfaceContainerHighest = Color(0xFFE1E4DD),
    outline = Color(0xFF717970), outlineVariant = Color(0xFFC1C9BF),
)
internal val BrandDark = darkColorScheme(
    primary = Color(0xFF4ADE80), onPrimary = Color(0xFF003919),
    primaryContainer = Color(0xFF14532D), onPrimaryContainer = Color(0xFFBBF7D0),
    secondary = Color(0xFFB2CCB7), onSecondary = Color(0xFF1E3526),
    secondaryContainer = Color(0xFF344B3B), onSecondaryContainer = Color(0xFFCDE9D3),
    tertiary = Color(0xFFA2CDDB), onTertiary = Color(0xFF033541),
    background = Color(0xFF10140F), onBackground = Color(0xFFE0E4DC),
    surface = Color(0xFF10140F), onSurface = Color(0xFFE0E4DC),
    surfaceVariant = Color(0xFF414941), onSurfaceVariant = Color(0xFFC1C9BF),
    surfaceContainerLowest = Color(0xFF0B0F0A), surfaceContainerLow = Color(0xFF191D18),
    surfaceContainer = Color(0xFF1D211C), surfaceContainerHigh = Color(0xFF272B26), surfaceContainerHighest = Color(0xFF323631),
    outline = Color(0xFF8B9389), outlineVariant = Color(0xFF414941),
)

/** Status colours stay green / amber / red whatever the wallpaper colours are, so a problem always looks like one. */
@Immutable
data class StatusColors(val good: Color, val warn: Color, val bad: Color, val idle: Color)

private val StatusLight = StatusColors(good = Color(0xFF16A34A), warn = Color(0xFFD97706), bad = Color(0xFFDC2626), idle = Color(0xFF8A938A))
private val StatusDark = StatusColors(good = Color(0xFF4ADE80), warn = Color(0xFFFBBF24), bad = Color(0xFFF87171), idle = Color(0xFF8B9389))

val LocalStatusColors = staticCompositionLocalOf { StatusLight }

@Composable
fun HomelabTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val scheme = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
            if (dark) dynamicDarkColorScheme(LocalContext.current) else dynamicLightColorScheme(LocalContext.current)
        dark -> BrandDark
        else -> BrandLight
    }
    CompositionLocalProvider(LocalStatusColors provides if (dark) StatusDark else StatusLight) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
