package online.kplogistics.driver

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        Alerts.onPush(this, message.data)
    }
    // A new address is sent to the server the next time the portal opens (see MainActivity.sendStatus).
}
