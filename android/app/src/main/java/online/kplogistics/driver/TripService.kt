package online.kplogistics.driver

import android.Manifest
import android.annotation.SuppressLint
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationListenerCompat
import androidx.core.location.LocationManagerCompat
import androidx.core.location.LocationRequestCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** Sends the driver's location during one trip, also while the phone is locked. */
class TripService : Service() {
    private val sender = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private val main = Handler(Looper.getMainLooper())
    private val places by lazy { getSystemService(Context.LOCATION_SERVICE) as LocationManager }
    private var listening = false
    private var lastGps = 0L
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var ref = ""
    @Volatile private var key = ""

    // Android's own location, so it also works on phones without Google services, such as newer Huawei phones
    private val listener = LocationListenerCompat { at ->
        val now = SystemClock.elapsedRealtime()
        if (at.provider == LocationManager.GPS_PROVIDER) lastGps = now
        else if (lastGps != 0L && now - lastGps < 30_000) return@LocationListenerCompat // GPS is more exact
        send(at)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val newRef = intent?.getStringExtra(REF).orEmpty()
        val newKey = intent?.getStringExtra(KEY).orEmpty()
        if (newRef.isEmpty() || newKey.isEmpty()) return stop()
        try {
            ServiceCompat.startForeground(
                this, NOTE_ID, Alerts.sharing(this, newRef),
                if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
            )
        } catch (e: RuntimeException) {
            // Android does not allow this from the background. It starts again when the driver opens the trip.
            return stop()
        }
        ref = newRef
        key = newKey
        if (!hasPermission(this)) {
            tell("denied")
            return stop()
        }
        if (!listening) listen()
        tell(if (isGpsOn()) "starting" else "nogps")
        return START_REDELIVER_INTENT
    }

    private fun stop(): Int {
        stopSelf()
        return START_NOT_STICKY
    }

    @SuppressLint("MissingPermission") // checked in onStartCommand, and caught below
    private fun listen() {
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "kpdriver:trip")
            .apply { acquire(MAX_TRIP_MS) }
        main.postDelayed({ stopSelf() }, MAX_TRIP_MS)
        listening = true
        // The other one helps where GPS is weak, such as inside a warehouse
        val backup = if (Build.VERSION.SDK_INT >= 31) LocationManager.FUSED_PROVIDER else LocationManager.NETWORK_PROVIDER
        val providers = listOf(LocationManager.GPS_PROVIDER, backup).filter { it in places.allProviders }
        val request = LocationRequestCompat.Builder(EVERY_MS).setMinUpdateIntervalMillis(EVERY_MS / 2)
            .setQuality(LocationRequestCompat.QUALITY_HIGH_ACCURACY).build()
        try {
            for (provider in providers) LocationManagerCompat.requestLocationUpdates(places, provider, request, listener, Looper.getMainLooper())
        } catch (e: SecurityException) {
            tell("denied") // the driver took the permission away a moment ago
            stopSelf()
        }
    }

    private fun isGpsOn() = LocationManagerCompat.isLocationEnabled(places)

    private fun send(at: Location) {
        if (!busy.compareAndSet(false, true)) return // the next location is fresher than a queue of old ones
        val tripRef = ref
        val body = body(tripRef, key, at).toString()
        sender.execute {
            val code = try { post(body) } catch (e: java.io.IOException) { 0 }
            busy.set(false)
            main.post {
                when {
                    code == 200 -> tell("on")
                    // The trip is done, or this phone may no longer share it
                    code in STOP_CODES -> if (tripRef == ref) { tell("off"); stopSelf() }
                    else -> tell("offline")
                }
            }
        }
    }

    private fun post(body: String): Int {
        val link = URL(BuildConfig.SITE_URL + "/api/driver/location").openConnection() as HttpURLConnection
        try {
            link.requestMethod = "POST"
            link.connectTimeout = 15_000
            link.readTimeout = 15_000
            link.doOutput = true
            link.setRequestProperty("Content-Type", "application/json")
            link.outputStream.use { it.write(body.toByteArray()) }
            return link.responseCode
        } finally {
            link.disconnect()
        }
    }

    private fun tell(state: String) {
        lastState = state
        onState?.invoke(state)
    }

    override fun onDestroy() {
        try {
            LocationManagerCompat.removeUpdates(places, listener)
        } catch (e: SecurityException) {
            // No permission any more, so there is nothing to stop
        }
        wakeLock?.takeIf { it.isHeld }?.release()
        main.removeCallbacksAndMessages(null)
        sender.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val REF = "ref"
        private const val KEY = "key"
        private const val NOTE_ID = 2
        private const val EVERY_MS = 10_000L
        private const val MAX_TRIP_MS = 12 * 60 * 60 * 1000L
        private val STOP_CODES = setOf(400, 401, 403, 404, 409)

        /** The open page listens here. Main thread only. */
        var onState: ((String) -> Unit)? = null
        var lastState = "off"
            private set

        fun hasPermission(context: Context) =
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun start(context: Context, ref: String, key: String) =
            ContextCompat.startForegroundService(context, Intent(context, TripService::class.java).putExtra(REF, ref).putExtra(KEY, key))

        fun stop(context: Context) {
            context.stopService(Intent(context, TripService::class.java))
            lastState = "off"
        }

        fun body(ref: String, key: String, at: Location) = JSONObject()
            .put("ref", ref)
            .put("locationKey", key)
            .put("lat", at.latitude)
            .put("lng", at.longitude)
            .put("heading", if (at.hasBearing()) at.bearing.toDouble() else JSONObject.NULL)
            .put("speed", if (at.hasSpeed()) at.speed.toDouble() else JSONObject.NULL)
            .put("accuracy", if (at.hasAccuracy()) at.accuracy.toDouble() else JSONObject.NULL)
    }
}
