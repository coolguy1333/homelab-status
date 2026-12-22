package dev.webmgr.homelabstatus

import dev.webmgr.homelabstatus.notify.Channel
import dev.webmgr.homelabstatus.notify.NotifyDiff
import dev.webmgr.homelabstatus.notify.NotifySettings
import dev.webmgr.homelabstatus.notify.NotifyState
import dev.webmgr.homelabstatus.widget.Snapshot
import dev.webmgr.homelabstatus.widget.Snapshot.Line
import dev.webmgr.homelabstatus.widget.Snapshot.Mon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NotifyDiffTest {
    private fun snap(mons: List<Mon> = emptyList(), lines: List<Line> = emptyList(), approvals: Int = 0) =
        Snapshot(paired = true, updatedAt = 1, monitors = mons, attention = lines, approvals = approvals)
    private val on = NotifySettings()
    private fun up(n: String) = Mon(n, "up", false, 100.0)
    private fun down(n: String) = Mon(n, "down", false, 50.0)

    @Test fun firstRunOnlyRemembers() {
        val (n, state) = NotifyDiff.diff(null, snap(listOf(down("a")), listOf(Line("error", "x")), 2), on, post = true)
        assertTrue(n.isEmpty())
        assertEquals(setOf("a"), state.down); assertEquals(2, state.approvals)
    }

    @Test fun siteDownThenBackUp() {
        val s0 = NotifyDiff.diff(null, snap(listOf(up("a"), up("b"))), on, true).second
        val (n1, s1) = NotifyDiff.diff(s0, snap(listOf(down("a"), up("b"))), on, true)
        assertEquals(listOf("Site down"), n1.map { it.title }); assertEquals(Channel.Important, n1[0].channel); assertEquals("uptime", n1[0].page)
        assertTrue(NotifyDiff.diff(s1, snap(listOf(down("a"), up("b"))), on, true).first.isEmpty()) // still down: once only
        val n2 = NotifyDiff.diff(s1, snap(listOf(up("a"), up("b"))), on, true).first
        assertEquals(listOf("Back up"), n2.map { it.title }); assertEquals(Channel.General, n2[0].channel)
    }

    @Test fun pausedSitesNeverAnnounced() {
        val s0 = NotifyDiff.diff(null, snap(listOf(up("a"))), on, true).second
        assertTrue(NotifyDiff.diff(s0, snap(listOf(Mon("a", "down", true, null))), on, true).first.isEmpty())
    }

    @Test fun problemsDeduplicatedByTextWithoutNumbers() {
        val s0 = NotifyDiff.diff(null, snap(), on, true).second
        val (n1, s1) = NotifyDiff.diff(s0, snap(lines = listOf(Line("error", "Agent x offline — last report 6 h ago"))), on, true)
        assertEquals(1, n1.size); assertEquals("Problem", n1[0].title); assertEquals("overview", n1[0].page)
        assertTrue(NotifyDiff.diff(s1, snap(lines = listOf(Line("error", "Agent x offline — last report 17 h ago"))), on, true).first.isEmpty())
        assertEquals("Agent x offline — last report # h ago", NotifyDiff.key("Agent x offline — last report 17 h ago"))
    }

    @Test fun warningsOffByDefaultButTracked() {
        val s0 = NotifyDiff.diff(null, snap(), on, true).second
        val (n1, s1) = NotifyDiff.diff(s0, snap(lines = listOf(Line("warn", "pve1 needs a reboot"))), on, true)
        assertTrue(n1.isEmpty()); assertEquals(1, s1.warnings.size)
        // switched on later: what was already there is not announced
        assertTrue(NotifyDiff.diff(s1, snap(lines = listOf(Line("warn", "pve1 needs a reboot"))), on.copy(warnings = true), true).first.isEmpty())
        assertEquals(1, NotifyDiff.diff(s0, snap(lines = listOf(Line("warn", "w"))), on.copy(warnings = true), true).first.size)
    }

    @Test fun approvalsOnlyWhenTheCountGrows() {
        val s0 = NotifyDiff.diff(null, snap(approvals = 1), on, true).second
        val (n1, s1) = NotifyDiff.diff(s0, snap(approvals = 3), on, true)
        assertEquals("3 waiting for your approval", n1.single().text); assertEquals("updates", n1[0].page)
        val s2 = NotifyDiff.diff(s1, snap(approvals = 0), on, true).second // drops: reset
        assertEquals(0, s2.approvals)
        assertEquals("1 waiting for your approval", NotifyDiff.diff(s2, snap(approvals = 1), on, true).first.single().text)
    }

    @Test fun foregroundAndSwitchesOffPostNothingButRemember() {
        val s0 = NotifyDiff.diff(null, snap(listOf(up("a"))), on, true).second
        val (n, s1) = NotifyDiff.diff(s0, snap(listOf(down("a")), approvals = 2), on, post = false)
        assertTrue(n.isEmpty()); assertEquals(setOf("a"), s1.down)
        val off = NotifySettings(false, false, false, false)
        assertTrue(NotifyDiff.diff(s0, snap(listOf(down("a")), listOf(Line("error", "e")), 5), off, true).first.isEmpty())
    }

    @Test fun stateRoundTrip() {
        val s = NotifyState(setOf("a b"), setOf("e #"), setOf("w"), 4)
        assertEquals(s, NotifyState.fromJson(s.toJson()))
        assertEquals(null, NotifyState.fromJson(null))
    }
}
