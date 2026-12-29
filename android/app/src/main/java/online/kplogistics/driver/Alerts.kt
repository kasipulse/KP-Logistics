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
    const val EXTRA_PORTAL = "portal"
    private const val TRIP_ID = 1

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
            "offer" -> if (Site.isRef(ref)) {
                val seconds = data["seconds"]?.toLongOrNull()?.coerceIn(5, 600) ?: 60
                // With the app open, the page shows the offer and the app rings (see MainActivity)
                if (!MainActivity.showOffer()) ringForOffer(context, data["pickup"].orEmpty(), data["dropoff"].orEmpty(), seconds)
            }
            "test" -> ring(context, context.getString(R.string.test_title), context.getString(R.string.test_text), 15)
        }
    }

    fun ringForOffer(context: Context, pickup: String, dropoff: String, seconds: Long) {
        val route = listOf(pickup, dropoff).filter { it.isNotBlank() }.joinToString(" to ")
        ring(context, context.getString(R.string.new_trip), route.ifEmpty { context.getString(R.string.new_trip_locked) }, seconds, R.string.open_offer)
    }

    private fun ring(context: Context, title: String, text: String, seconds: Long, button: Int = R.string.stop) {
        if (!allowed(context)) return
        val open = PendingIntent.getActivity(
            context, 1,
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(EXTRA_PORTAL, true),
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
            .setTimeoutAfter(seconds * 1000)
            .addAction(0, context.getString(button), open)
            .build()
        // Keep ringing until the driver opens it, pulls down the notifications, or the time is up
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
