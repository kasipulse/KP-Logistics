# KP Driver for Android

Shows the driver pages of kplogistics.online and adds what a browser cannot do:

- rings for a new trip, also when the phone is locked (`Alerts.kt`, `PushService.kt`)
- keeps sharing the location during a trip, also when the phone is locked (`TripService.kt`)
- opens Google Maps, calls and WhatsApp in their own apps (`MainActivity.kt`)

The pages talk to the app through `KPApp` in `driver-session.js`. Most changes to the driver pages do not need a new app version.

Build with JDK 17 or newer, Gradle 8.14 and the Android SDK:

    gradle assembleDebug

Ringing needs the Firebase App ID in `gradle.properties`. Tests need a phone or emulator: `gradle connectedDebugAndroidTest`.

A signed build reads `KP_KEYSTORE` and `KP_KEYSTORE_PASSWORD`. Never commit the keystore.
