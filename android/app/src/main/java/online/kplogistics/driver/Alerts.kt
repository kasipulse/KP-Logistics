package online.kplogistics.driver

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

object Alerts {
    const val TRIPS = "trips"
    const val SHARING = "sharing"
    const val EXTRA_REF = "ref"
    private const val TRIP_ID = 1
    private const val RING_MS = 60_000L

    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val sound = Uri.parse("android.resource://${context.packageName}/${R.raw.trip}")
        // Played as an alarm, so a driver who is online hears it when the ringer is off
        val alarm = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        manager.createNotificationChannel(
            NotificationChannel(TRIPS, context.getString(R.string.trip_channel), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.trip_channel_about)
                setSound(sound, alarm)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 500, 250, 500, 250, 700)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(SHARING, context.getString(R.string.sharing_channel), NotificationManager.IMPORTANCE_LOW).apply {
                description = context.getString(R.string.sharing_channel_about)
            }
        )
    }

    fun allowed(context: Context): Boolean {
        val permission = Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        return permission && NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    /** What the server sends (see alertDriver in server.js). Anything else is ignored. */
    fun onPush(context: Context, data: Map<String, String>) {
        val ref = data["ref"]
        when (data["type"]) {
            "trip" -> if (ref != null && Site.isRef(ref)) ringForTrip(context, ref, data["pickup"].orEmpty(), data["dropoff"].orEmpty())
            "test" -> ring(context, context.getString(R.string.test_title), context.getString(R.string.test_text), null)
        }
    }

    private fun ringForTrip(context: Context, ref: String, pickup: String, dropoff: String) {
        val route = listOf(pickup, dropoff).filter { it.isNotBlank() }.joinToString(" to ")
        ring(context, context.getString(R.string.new_trip), route.ifEmpty { context.getString(R.string.new_trip_locked) }, ref)
    }

    private fun ring(context: Context, title: String, text: String, ref: String?) {
        if (!allowed(context)) return
        val open = PendingIntent.getActivity(
            context, ref?.hashCode() ?: 0,
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(EXTRA_REF, ref),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        // On a locked screen, do not show the customer's address
        val locked = NotificationCompat.Builder(context, TRIPS)
            .setSmallIcon(R.drawable.ic_note)
            .setContentTitle(title)
            .setContentText(context.getString(R.string.new_trip_locked))
            .build()
        val note = NotificationCompat.Builder(context, TRIPS)
            .setSmallIcon(R.drawable.ic_note)
            .setColor(ContextCompat.getColor(context, R.color.orange))
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(locked)
            .setContentIntent(open)
            .setAutoCancel(true)
            .setTimeoutAfter(if (ref == null) 15_000L else 30 * RING_MS)
            .addAction(0, context.getString(if (ref == null) R.string.stop else R.string.open_trip), open)
            .build()
        // Keep ringing until the driver opens it or pulls down the notifications
        note.flags = note.flags or Notification.FLAG_INSISTENT
        try {
            NotificationManagerCompat.from(context).notify(TRIP_ID, note)
        } catch (e: SecurityException) {
            // The permission was taken away a moment ago
        }
    }

    fun stopRinging(context: Context) = NotificationManagerCompat.from(context).cancel(TRIP_ID)

    fun sharing(context: Context, ref: String): Notification =
        NotificationCompat.Builder(context, SHARING)
            .setSmallIcon(R.drawable.ic_note)
            .setColor(ContextCompat.getColor(context, R.color.orange))
            .setContentTitle(context.getString(R.string.sharing_title))
            .setContentText(context.getString(R.string.sharing_text))
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(
                PendingIntent.getActivity(
                    context, 2,
                    Intent(context, MainActivity::class.java).putExtra(EXTRA_REF, ref),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            )
            .build()
}
