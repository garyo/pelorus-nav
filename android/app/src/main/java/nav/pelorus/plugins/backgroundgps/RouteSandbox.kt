package nav.pelorus.plugins.backgroundgps

import android.content.Context
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Follows the active route while the app is frozen, so passing a waypoint
 * chimes with the screen off. The WebView stops running JavaScript about 90 s
 * after the screen goes off; a [JavaScriptSandbox] — the system WebView's
 * engine in a process of its own, with no page — does not, so this runs the
 * app's own route-following code there (assets/route-sandbox.js, built from
 * src/navigation/route-sandbox.ts). No navigation rule lives on this side.
 *
 * The app hands over the route with [setRoute] whenever its navigation
 * changes; each fix then goes to [onFix], and an arrival comes back through
 * [onArrival]. The leg reached is kept here too, so a sandbox process that
 * dies resumes from it rather than from the leg the app last sent.
 *
 * All sandbox calls run on one background thread. Devices whose WebView
 * lacks the sandbox simply never chime in the background.
 */
class RouteSandbox(
    context: Context,
    private val onArrival: (reached: String, next: String?, vibrate: LongArray) -> Unit,
    /** The route as followed (leg current) and whether it is finished,
     *  whenever either changes. */
    private val onFollowed: (route: String?, finished: Boolean) -> Unit,
) {
    private val appContext = context.applicationContext
    private val executor = Executors.newSingleThreadExecutor()
    private var sandbox: JavaScriptSandbox? = null
    private var isolate: JavaScriptIsolate? = null
    private var unsupported = false
    /** The route as the sandbox should hold it, legIndex kept current; past
     *  the last waypoint once finished, so a stale leg can't restart it. */
    private var route: JSONObject? = null

    /** The route is followed to its end: no fix needs evaluating. */
    private var finished = false

    /**
     * Follow `json` (a SandboxRoute), or stop following on null. With
     * `keepAhead`, a leg behind the one this side has already reached on the
     * same route is ignored: an app still running hidden can catch up on a
     * waypoint after the sandbox has passed it, and following its leg would
     * chime for that waypoint again.
     */
    fun setRoute(json: String?, keepAhead: Boolean) = executor.execute {
        val incoming = json?.let { JSONObject(it) }
        if (keepAhead && isBehind(incoming, route)) return@execute
        route = incoming
        publish()
        val iso = isolate ?: return@execute
        try {
            load(iso)
        } catch (e: Exception) {
            DiagLog.log(appContext, "route", "sandbox setRoute failed: ${e.message}")
        }
    }

    /** Follow the route on one fix as the receiver gave it, taken at `timeMs`. */
    fun onFix(
        lat: Double,
        lon: Double,
        sogKn: Double?,
        cogDeg: Double?,
        accuracyM: Double?,
        timeMs: Long,
    ) = executor.execute {
        if (route == null || finished) return@execute
        val iso = isolate ?: connect() ?: return@execute
        try {
            val result = iso.evaluateJavaScriptAsync(
                "pelorusRoute.onFix($lat, $lon, ${sogKn ?: "null"}, ${cogDeg ?: "null"}, " +
                    "${accuracyM ?: "null"}, $timeMs)",
            ).get(EVAL_TIMEOUT_S, TimeUnit.SECONDS)
            if (result.isEmpty()) return@execute
            val arrival = JSONObject(result)
            val legIndex = arrival.getInt("legIndex")
            val count = route?.optJSONArray("waypoints")?.length() ?: 0
            route?.put("legIndex", if (legIndex < 0) count else legIndex)
            publish()
            val pattern = arrival.getJSONArray("vibrate")
            onArrival(
                arrival.getString("reached"),
                if (arrival.isNull("next")) null else arrival.getString("next"),
                // Android patterns start with a delay; navigator.vibrate's
                // start with the first pulse.
                LongArray(pattern.length() + 1) { if (it == 0) 0L else pattern.getLong(it - 1) },
            )
        } catch (e: Exception) {
            DiagLog.log(appContext, "route", "sandbox eval failed: ${e.javaClass.simpleName}: ${e.message}")
            // A dead sandbox process: reconnect on the next fix.
            close(isolate, sandbox)
            isolate = null
            sandbox = null
        }
    }

    fun close() {
        executor.execute {
            close(isolate, sandbox)
            isolate = null
            sandbox = null
        }
        executor.shutdown()
    }

    private fun connect(): JavaScriptIsolate? {
        if (unsupported) return null
        if (!JavaScriptSandbox.isSupported()) {
            unsupported = true
            DiagLog.log(appContext, "route", "JavaScriptSandbox unsupported; no background chimes")
            return null
        }
        return try {
            val box = JavaScriptSandbox.createConnectedInstanceAsync(appContext)
                .get(CONNECT_TIMEOUT_S, TimeUnit.SECONDS)
            val iso = box.createIsolate()
            val script = appContext.assets.open(SCRIPT_ASSET).bufferedReader().use { it.readText() }
            iso.evaluateJavaScriptAsync(script).get(EVAL_TIMEOUT_S, TimeUnit.SECONDS)
            sandbox = box
            isolate = iso
            load(iso)
            DiagLog.log(appContext, "route", "sandbox connected")
            iso
        } catch (e: Exception) {
            DiagLog.log(appContext, "route", "sandbox connect failed: ${e.javaClass.simpleName}: ${e.message}")
            null
        }
    }

    private fun publish() {
        val r = route
        finished = isFinished(r)
        onFollowed(r?.toString(), finished)
    }

    private fun load(iso: JavaScriptIsolate) {
        // JSONObject.quote makes the route JSON a JS string literal.
        val arg = route?.let { JSONObject.quote(it.toString()) } ?: "\"\""
        iso.evaluateJavaScriptAsync("pelorusRoute.setRoute($arg)")
            .get(EVAL_TIMEOUT_S, TimeUnit.SECONDS)
    }

    private fun close(iso: JavaScriptIsolate?, box: JavaScriptSandbox?) {
        try {
            iso?.close()
            box?.close()
        } catch (_: Exception) {
            // Already dead.
        }
    }

    companion object {
        /** `incoming` is the same route as `current` on an earlier leg. */
        fun isBehind(incoming: JSONObject?, current: JSONObject?): Boolean =
            incoming != null && current != null &&
                incoming.optJSONArray("waypoints")?.toString() ==
                current.optJSONArray("waypoints")?.toString() &&
                incoming.optInt("legIndex") < current.optInt("legIndex")

        /** The route is followed past its last waypoint. */
        fun isFinished(route: JSONObject?): Boolean =
            route != null &&
                route.optInt("legIndex") >= (route.optJSONArray("waypoints")?.length() ?: 0)

        private const val SCRIPT_ASSET = "route-sandbox.js"
        private const val CONNECT_TIMEOUT_S = 10L
        private const val EVAL_TIMEOUT_S = 5L
    }
}
