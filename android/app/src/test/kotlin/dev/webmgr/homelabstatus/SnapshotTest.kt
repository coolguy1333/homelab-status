package dev.webmgr.homelabstatus

import dev.webmgr.homelabstatus.api.J
import dev.webmgr.homelabstatus.widget.Snapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapshotTest {
    private val status = J.parse("""{"title":"Lab","authed":true,"monitors":[
        {"id":"a","name":"zeta.example","status":"up","paused":false,"uptime":{"24h":99.5}},
        {"id":"b","name":"Alpha","status":"up","paused":false,"uptime":{"24h":100}},
        {"id":"c","name":"broken.example","status":"down","paused":false,"uptime":{"24h":80.25}},
        {"id":"d","name":"Aaa paused","status":"up","paused":true,"uptime":{"24h":null}},
        {"id":"e","status":"pending","paused":false}]}""")
    private val overview = J.parse("""{"needs_attention":[{"level":"error","area":"agents","text":"Agent x offline"},
        {"level":"warn","text":"pve1 needs a reboot"}],
        "counts":{"monitors_up":3,"monitors_down":1,"agents_online":1,"agents_total":2,"approvals_waiting":2}}""")
    private val infra = J.parse("""{"agents":[{"name":"agent1","decisions":{"p2":{"decision":"approve"}},
        "report":{"host":{"node":"pve1"},"pending":[{"id":"p1","summary":"Reboot pve1"},{"id":"p2","summary":"Already answered"}],
        "containers":[{"name":"web","updates":{"count":3,"security":0}},{"name":"db","updates":{"count":1,"security":1}},{"name":"ok","updates":{"count":0}}]}}]}""")

    @Test fun mapsCountsAndAttention() {
        val s = Snapshot.from(status, overview, null, 1000L)
        assertTrue(s.paired)
        assertEquals("Lab", s.title)
        assertEquals(1000L, s.updatedAt)
        assertEquals(2, s.problems)
        assertEquals("error", s.attention[0].level)
        assertEquals(3, s.sitesUp)
        assertEquals(4, s.sitesTotal) // paused ones are not counted
        assertEquals(1, s.sitesDown)
        assertEquals(2, s.approvals)
        assertEquals(1, s.agentsOnline); assertEquals(2, s.agentsTotal)
        assertFalse(s.hasInfra)
    }

    @Test fun monitorsDownFirstThenByNamePausedLast() {
        val names = Snapshot.from(status, overview, null, 0L).monitors.map { it.name }
        assertEquals(listOf("broken.example", "e", "Alpha", "zeta.example", "Aaa paused"), names)
        val paused = Snapshot.from(status, overview, null, 0L).monitors.last()
        assertTrue(paused.paused); assertNull(paused.uptime24h)
    }

    @Test fun approvalsAndUpdatesFromInfra() {
        val s = Snapshot.from(status, overview, infra, 0L)
        assertTrue(s.hasInfra)
        assertEquals(listOf("Reboot pve1"), s.approvalTitles)
        assertEquals(listOf("db", "web"), s.updates.map { it.name }) // security first
        assertEquals("pve1", s.updates[0].host)
        // without /infra the last known lists stay
        val later = Snapshot.from(status, overview, null, 5L, previous = s)
        assertEquals(s.approvalTitles, later.approvalTitles)
        assertEquals(s.updates, later.updates)
        assertTrue(later.hasInfra)
    }

    @Test fun emptyAnswersAreSafe() {
        val s = Snapshot.from(J.Null, J.Null, null, 0L)
        assertEquals(0, s.problems); assertEquals(0, s.sitesTotal); assertTrue(s.monitors.isEmpty())
        assertEquals("Homelab Status", s.title)
    }

    @Test fun survivesTheFileRoundTrip() {
        val s = Snapshot.from(status, overview, infra, 1234L).copy(error = "Couldn't reach the server")
        assertEquals(s, Snapshot.fromJson(J.parse(s.toJson().toString())))
        assertEquals(Snapshot.Unpaired, Snapshot.fromJson(J.parse(Snapshot.Unpaired.toJson().toString())))
        assertNull(Snapshot.fromJson(J.parse("{}")))
    }
}
