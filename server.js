const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const admin = require('firebase-admin');
const { whyNotReady, dayKey, firstName } = require('./lib/driver');
const { splitFare, calcReturnFare } = require('./lib/fare');
const registerApi = require('./routes/api');

const app = express();
app.set('trust proxy', 1);

const STORAGE_BUCKET = 'kp-logistics-1a015.firebasestorage.app';
const FIREBASE_AUTH_HOST = 'https://kp-logistics-1a015.firebaseapp.com';

// ─────────────────────────────────────────────────────────────
// FIREBASE ADMIN INIT — using a Secret File on Render
// ─────────────────────────────────────────────────────────────
if (!admin.apps.length) {
  let serviceAccountPath = '/etc/secrets/firebase-service-account.json';
  if (!fs.existsSync(serviceAccountPath)) {
    serviceAccountPath = path.join(__dirname, 'firebase-service-account.json');
  }

  if (!fs.existsSync(serviceAccountPath)) {
    console.error('FATAL: service account file not found at', serviceAccountPath);
    process.exit(1);
  }

  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));

  if (!serviceAccount.private_key || typeof serviceAccount.private_key !== 'string') {
    console.error('FATAL: private_key missing or not a string in service account');
    process.exit(1);
  }

  console.log('Firebase credentials loaded for:', serviceAccount.client_email);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}
const db = admin.firestore();

// ─────────────────────────────────────────────────────────────
// SMS CONFIG (SMSMessenger)
// ─────────────────────────────────────────────────────────────
const SMS_BASE = 'https://sms1.smsmessenger.co.za/app/api/rest/v1';
const cleanEnv = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
const SMS_API_TOKEN = cleanEnv(process.env.SMS_API_TOKEN);
const SMS_API_EMAIL = cleanEnv(process.env.SMS_API_EMAIL);
console.log(`[SMS CONFIG] token length: ${SMS_API_TOKEN.length}, email: ${SMS_API_EMAIL ? SMS_API_EMAIL.replace(/^(.).*(@.*)$/, '$1***$2') : '(empty)'}`);

function normalisePhone(raw) {
  let phone = String(raw || '').replace(/\s+/g, '').replace('+', '');
  if (phone.startsWith('0')) phone = '27' + phone.slice(1);
  return phone;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─────────────────────────────────────────────────────────────
// TRIP LIFECYCLE HELPERS
// ─────────────────────────────────────────────────────────────
// LIFECYCLE-HELPERS-START
const WAIT_BLOCK_MINUTES = 15;
const WAIT_RULES = {
  bakkie: { free: 30, rate: 50 },
  closedbakkie: { free: 30, rate: 50 },
  panelvan: { free: 30, rate: 60 },
  medtruck: { free: 60, rate: 100 },
  '8ton': { free: 60, rate: 150 },
  '8tonside': { free: 60, rate: 150 },
  flatbed: { free: 60, rate: 150 },
  towtruck: { free: 60, rate: 150 },
};

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function isValidRef(ref) {
  return /^KP_PAY_[A-Za-z0-9]{4,32}$/.test(String(ref || ''));
}

function tsMillis(ts) {
  if (!ts) return null;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  return null;
}

function parseRand(v) {
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function getWaitRule(vehicleType) {
  return WAIT_RULES[vehicleType] || { free: 30, rate: 50 };
}

function calcWait(startMs, endMs, rule) {
  const base = { freeMinutes: rule.free, rate: rule.rate };
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { ...base, minutes: 0, blocks: 0, charge: 0 };
  }
  const minutes = (endMs - startMs) / 60000;
  const over = Math.max(0, minutes - rule.free);
  const blocks = over > 0 ? Math.ceil(over / WAIT_BLOCK_MINUTES) : 0;
  return { ...base, minutes: Math.round(minutes), blocks, charge: blocks * rule.rate };
}

function buildSettlement(b, waiting, includeReturn) {
  const waitRand = (waiting?.pickup?.charge || 0) + (waiting?.dropoff?.charge || 0);
  const returnRand = includeReturn ? (b.returnRequest?.fareRand || 0) : 0;
  const totalRand = waitRand + returnRand;
  if (totalRand <= 0) return { status: 'Completed', extras: null };
  return {
    status: 'Awaiting Payment',
    extras: { waitingRand: waitRand, returnRand, totalRand, totalCents: totalRand * 100, paid: false, method: null },
  };
}
// LIFECYCLE-HELPERS-END

// The driver details a booking carries, for the customer's tracking page and the payout.
function driverOnBooking(id, d) {
  return {
    driverId: id,
    driverName: d.name || null,
    vehiclePlate: d.vehiclePlate || d.plate || d.registration || d.vehicleReg || null,
    driverPhotoUrl: d.photoUrl || d.photoURL || d.profilePhoto || d.profilePic || d.profileImage || d.avatar || d.image || null,
    driverPhone: d.phone || null,
    assignedAt: admin.firestore.Timestamp.now(),
  };
}

async function createDriverToken(bookingId) {
  const token = crypto.randomBytes(16).toString('hex');
  await db.collection('bookingSecrets').doc(bookingId).set(
    { driverToken: token, createdAt: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true }
  );
  return token;
}

async function authDriver(req, res) {
  const { ref, token } = req.body || {};
  if (!isValidRef(ref)) {
    res.status(400).json({ error: 'Bad request' });
    return null;
  }
  // No SMS link token: accept a logged-in driver, but only for their own trip.
  if (typeof token !== 'string' || !token) {
    let driverId;
    try {
      driverId = await api.requireDriver(req);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
      return null;
    }
    const bookingRef = db.collection('bookings').doc(ref);
    const snap = await bookingRef.get();
    if (!snap.exists || snap.data().driverId !== driverId) {
      res.status(403).json({ error: 'This trip is not assigned to you.' });
      return null;
    }
    return bookingRef;
  }
  const secretSnap = await db.collection('bookingSecrets').doc(ref).get();
  const expected = secretSnap.exists ? String(secretSnap.data().driverToken || '') : '';
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'This driver link is not valid.' });
    return null;
  }
  return db.collection('bookings').doc(ref);
}

// Rings the driver's phone, if they use the app. The SMS still goes out either way.
async function alertDriver(driverId, data) {
  const secretRef = db.collection('driverSecrets').doc(driverId);
  const token = (await secretRef.get()).data()?.pushToken;
  if (!token) return false;
  try {
    await admin.messaging().send({ token, data, android: { priority: 'high', ttl: 10 * 60 * 1000 } });
    return true;
  } catch (e) {
    console.error('[App alert] Failed:', e.code || e.message);
    if (e.code === 'messaging/registration-token-not-registered') {
      await secretRef.update({ pushToken: admin.firestore.FieldValue.delete() });
    }
    return false;
  }
}

async function finalizeTrip(ref) {
  const bookingRef = db.collection('bookings').doc(ref);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(bookingRef);
    if (!snap.exists) return;
    const b = snap.data();
    const driverRef = b.driverId ? db.collection('drivers').doc(b.driverId) : null;
    const driverSnap = driverRef ? await tx.get(driverRef) : null;
    if (b.walletCredited) return;

    const tripFare = parseRand(b.estimatedFare);
    const { helperRand, commission, tripNet } = splitFare(tripFare, b.helperRand);
    const extrasPaid = b.extras && b.extras.paid;
    const extrasCard = extrasPaid && b.extras.method === 'card' ? b.extras.totalRand : 0;
    const extrasCash = extrasPaid && b.extras.method === 'cash' ? b.extras.totalRand : 0;
    const driverCredit = Math.round((tripNet + extrasCard) * 100) / 100;

    tx.update(bookingRef, {
      status: 'Completed',
      completedAt: b.completedAt || admin.firestore.Timestamp.now(),
      walletCredited: true,
      earnings: { tripFare, helperRand, commission, tripNet, extrasCard, extrasCash, driverCredit },
      driverLocation: admin.firestore.FieldValue.delete(),
    });

    if (driverRef && driverSnap && driverSnap.exists) {
      const d = driverSnap.data();
      const today = dayKey();
      tx.update(driverRef, {
        status: whyNotReady(d) ? 'offline' : 'online',
        earnedDay: today,
        earnedToday: Math.round(((d.earnedDay === today ? d.earnedToday || 0 : 0) + driverCredit) * 100) / 100,
        walletBalance: admin.firestore.FieldValue.increment(driverCredit),
        totalTrips: admin.firestore.FieldValue.increment(1),
      });
    }
  });
}

async function handleExtrasPaid(ref, event) {
  if (!isValidRef(ref)) return;
  const bookingRef = db.collection('bookings').doc(ref);
  const snap = await bookingRef.get();
  if (!snap.exists) {
    console.error(`[Extras] No booking for ${ref}`);
    return;
  }
  const b = snap.data();
  if (!b.extras || b.extras.paid) return;

  const paidCents = Number(event.payload?.amount);
  if (Number.isFinite(paidCents) && paidCents !== b.extras.totalCents) {
    console.warn(`[Extras] AMOUNT MISMATCH for ${ref}: paid ${paidCents}, expected ${b.extras.totalCents}`);
    await bookingRef.update({ 'extras.amountMismatch': true });
  }
  await bookingRef.update({
    'extras.paid': true,
    'extras.method': 'card',
    'extras.paidAt': admin.firestore.FieldValue.serverTimestamp(),
  });
  await finalizeTrip(ref);
  console.log(`[Extras] Paid by card and trip finalised: ${ref}`);
}

function getDistanceFromLatLonInKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// ─────────────────────────────────────────────────────────────
// 0. Firebase Auth same-domain proxy
//    (No www redirect here — Render handles it automatically)
// ─────────────────────────────────────────────────────────────
app.use(['/__/auth', '/__/firebase'], async (req, res) => {
  try {
    const upstream = await fetch(FIREBASE_AUTH_HOST + req.originalUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': req.headers['user-agent'] || '',
        'accept-language': req.headers['accept-language'] || '',
      },
    });

    res.status(upstream.status);
    const contentType = upstream.headers.get('content-type');
    if (contentType) res.set('content-type', contentType);
    res.set('cache-control', 'no-store');
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.error('Firebase auth proxy error:', err.message);
    res.status(502).send('Auth proxy error');
  }
});

// ─────────────────────────────────────────────────────────────
// 1. Core Middleware
// ─────────────────────────────────────────────────────────────
app.use(cors());

// ⚠️ Yoco webhook MUST be registered BEFORE express.json()
app.post('/api/webhooks/yoco', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const webhookSecret = process.env.YOCO_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('YOCO_WEBHOOK_SECRET not set');
      return res.status(500).send('Webhook secret not configured');
    }

    const webhookId = req.headers['webhook-id'];
    const webhookTimestamp = req.headers['webhook-timestamp'];
    const webhookSignature = req.headers['webhook-signature'];

    if (!webhookId || !webhookTimestamp || !webhookSignature) {
      return res.status(400).send('Missing webhook headers');
    }

    const ts = Number(webhookTimestamp);
    if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 180) {
      return res.status(400).send('Timestamp outside tolerance');
    }

    const rawBody = req.body.toString('utf8');
    const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
    const secretKey = webhookSecret.replace('whsec_', '');
    const decodedKey = Buffer.from(secretKey, 'base64');

    const expectedSignature = crypto
      .createHmac('sha256', decodedKey)
      .update(signedContent)
      .digest('base64');

    const signatures = webhookSignature.split(' ');
    let valid = false;
    for (const sig of signatures) {
      const sigValue = sig.replace('v1,', '');
      const a = Buffer.from(sigValue);
      const b = Buffer.from(expectedSignature);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        valid = true;
        break;
      }
    }

    if (!valid) {
      console.error('Yoco webhook signature mismatch');
      return res.status(401).send('Invalid signature');
    }

    const event = JSON.parse(rawBody);
    console.log('Yoco webhook received:', event.type);

    if (event.type === 'payment.succeeded') {
      const metadata = event.payload?.metadata || {};
      const bookingRef = metadata.bookingRef;

      if (!bookingRef) {
        console.error('No bookingRef in webhook metadata');
        return res.status(200).send('OK');
      }

      if (metadata.kind === 'extras') {
        await handleExtrasPaid(bookingRef, event);
        return res.status(200).send('OK');
      }

      console.log(`[Yoco] Payment confirmed for booking: ${bookingRef}`);

      try {
        const snap = await db
          .collection('bookings')
          .where('paymentReference', '==', bookingRef)
          .limit(1)
          .get();

        if (snap.empty) {
          console.error(`[Yoco] No booking found for ref: ${bookingRef}`);
          return res.status(200).send('OK');
        }

        const bookingDoc = snap.docs[0];
        const booking = bookingDoc.data();
        const bookingId = bookingDoc.id;

        if (booking.status && booking.status !== 'Pending Payment') {
          console.log(`[Yoco] Booking ${bookingRef} already processed (${booking.status}). Skipping.`);
          return res.status(200).send('OK');
        }

        const paidCents = Number(event.payload?.amount);
        const expectedCents = booking.fareCents;
        if (paidCents !== expectedCents) {
          // Wrong amount, or a booking whose price was not set by this server: hold it for a person to check.
          console.warn(`[Yoco] AMOUNT MISMATCH for ${bookingRef}: paid ${paidCents} cents, expected ${expectedCents}`);
          await bookingDoc.ref.set({
            status: 'Payment Review',
            amountMismatch: true,
            paidCents: Number.isFinite(paidCents) ? paidCents : null,
          }, { merge: true });
          await sendSmsInternal(
            process.env.ADMIN_FALLBACK_PHONE || '0658177124',
            `KP-Logistics: Payment for ${bookingRef} does not match the fare. No driver was sent. Please check it.`,
            bookingId, 'admin'
          );
          return res.status(200).send('OK');
        }

        await bookingDoc.ref.set(
          {
            status: 'Paid',
            waitRule: getWaitRule(booking.vehicleType),
            paidAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        console.log(`[Dispatch] Searching for driver... Zone: ${booking.zone}, Vehicle: ${booking.vehicleType}`);

        const driversSnap = await db.collection('drivers')
          .where('status', '==', 'online')
          .where('zone', '==', booking.zone)
          .where('vehicleType', '==', booking.vehicleType)
          .get();

        let assignedDriver = null;

        if (!driversSnap.empty) {
          driversSnap.forEach(doc => {
            const d = doc.data();
            if (!assignedDriver && !whyNotReady(d)) assignedDriver = { id: doc.id, ...d };
          });
        }

        let driverPhone = process.env.ADMIN_FALLBACK_PHONE || '0658177124';

        if (assignedDriver) {
          console.log(`[Dispatch] Assigned to driver: ${assignedDriver.name} (${assignedDriver.phone})`);
          driverPhone = assignedDriver.phone;

          await bookingDoc.ref.update({
            status: 'Assigned',
            ...driverOnBooking(assignedDriver.id, assignedDriver),
          });

          await db.collection('drivers').doc(assignedDriver.id).update({
            status: 'busy'
          });
        } else {
          console.log(`[Dispatch] No available driver found. Alerting admin.`);
        }

        const driverToken = await createDriverToken(bookingId);
        if (assignedDriver) {
          alertDriver(assignedDriver.id, { type: 'trip', ref: bookingId, pickup: String(booking.pickup || ''), dropoff: String(booking.dropoff || '') })
            .catch((e) => console.error('[App alert]', e.message));
        }

        const customerMsg =
          `KP-Logistics: Paid! Ref: ${bookingRef}. ` +
          `From: ${booking.pickup} To: ${booking.dropoff} ` +
          `(${booking.vehicleType}). Fare: ${booking.estimatedFare}. ` +
          `${assignedDriver ? `Driver ${firstName(assignedDriver.name)} assigned. ` : 'Assigning driver shortly. '}` +
          `Track: kplogistics.online/track.html?ref=${bookingId}`;

        const driverMsg =
          `${assignedDriver ? 'NEW LOAD!' : 'NO DRIVER ONLINE. Forward this to a driver, who must log in to accept.'} Ref:${bookingRef}. ` +
          `From:${booking.pickup} To:${booking.dropoff} ` +
          `(${booking.vehicleType}, Helpers:${booking.assistantCount || booking.assistantsRequested || 0}). ` +
          `Client:${booking.phone}. Fare:${booking.estimatedFare}. ` +
          `Open: kplogistics.online/driver-update.html?ref=${bookingId}&t=${driverToken}`;

        await sendSmsInternal(booking.phone, customerMsg, bookingId, 'customer');
        await sendSmsInternal(driverPhone, driverMsg, bookingId, 'driver');

        if (booking.clientEmail) {
          sendConfirmationEmail(booking.clientEmail, {
            paymentReference: bookingRef,
            vehicleType: booking.vehicleType || 'N/A',
            pickup: booking.pickup,
            dropoff: booking.dropoff,
            estimatedFare: booking.estimatedFare,
          }).catch((e) => console.error('[Zoho] Email failed:', e.message));
        }
      } catch (innerErr) {
        console.error('[Yoco post-payment error]', innerErr);
      }
    }

    return res.status(200).send('OK');
  } catch (err) {
    console.error('Yoco webhook error:', err);
    return res.status(500).send('Webhook processing error');
  }
});

// Proof-of-delivery photo
app.post('/api/driver/pod', express.json({ limit: '1.5mb' }), async (req, res) => {
  try {
    const bookingRef = await authDriver(req, res);
    if (!bookingRef) return;

    const photo = String((req.body || {}).photo || '');
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > 1200000) {
      return res.status(400).json({ error: 'Photo must be a JPEG under about 900 KB.' });
    }

    const snap = await bookingRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Booking not found' });
    const allowed = ['At Dropoff', 'Return Pending', 'Returning', 'Awaiting Payment'];
    if (!allowed.includes(snap.data().status)) {
      return res.status(409).json({ error: 'Photos can only be added at the drop-off.' });
    }

    await db.collection('bookingProofs').doc(bookingRef.id).set({
      deliveryPhoto: photo,
      deliveryPhotoAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await bookingRef.update({ hasProof: true, proofAt: admin.firestore.FieldValue.serverTimestamp() });
    return res.json({ ok: true });
  } catch (err) {
    console.error('POD upload error:', err);
    return res.status(500).json({ error: 'Server error saving photo' });
  }
});

app.use(express.json({ limit: '100kb' }));

// ─────────────────────────────────────────────────────────────
// 2. Serve static frontend assets (with security filter)
// ─────────────────────────────────────────────────────────────
// Only files on this list are public. Everything else in this folder (server code, keys) is never served.
const PUBLIC_FILE = /^\/(?:[a-z0-9-]+\.(?:html|png|jpg|jpeg|webp|svg|ico|css)|app\.js|driver-session\.js|driver-apply\.js|manifest\.json|robots\.txt|llms\.txt|sitemap\.xml|BingSiteAuth\.xml)$/;
const PUBLIC_DIR = express.static(__dirname, { dotfiles: 'ignore', index: false });

app.use((req, res, next) => {
  if (PUBLIC_FILE.test(req.path)) return PUBLIC_DIR(req, res, next);
  // Anything else that looks like a file gets "not found" instead of the home page.
  if (req.path !== '/' && !/^\/(api|__)\//.test(req.path) && /\.[^/]*$|^\/\/|%|\\/.test(req.path)) {
    return res.status(404).send('Not found');
  }
  next();
});

// 3. Health Check
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// ─────────────────────────────────────────────────────────────
// 3b. SEO: sitemap.xml and robots.txt
// ─────────────────────────────────────────────────────────────
app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});

// ─────────────────────────────────────────────────────────────
// 4. Login, booking, tracking and admin API (routes/api.js)
// ─────────────────────────────────────────────────────────────
const api = registerApi(app, {
  admin, db, authDriver, isValidRef, normalisePhone,
  sendSms: sendSmsInternal, alertDriver,
  storageBucket: STORAGE_BUCKET,
});

// ─────────────────────────────────────────────────────────────
// DRIVER + CUSTOMER TRIP ENDPOINTS
// ─────────────────────────────────────────────────────────────
const SIMPLE_TRANSITIONS = {
  accept:          { from: ['Paid'],        to: 'Assigned',   stamps: ['acceptedAt'] },
  enroute:         { from: ['Assigned'],    to: 'En Route',   stamps: ['enrouteAt'] },
  arrived_pickup:  { from: ['En Route'],    to: 'Arrived',    stamps: ['arrivedAt', 'arrivedPickupAt'] },
  loaded:          { from: ['Arrived'],     to: 'In Transit', stamps: ['departedPickupAt'] },
  arrived_dropoff: { from: ['In Transit'],  to: 'At Dropoff', stamps: ['arrivedDropoffAt'] },
};
const LIVE_STATUSES = ['En Route', 'Arrived', 'In Transit', 'At Dropoff', 'Return Pending', 'Returning'];

app.post('/api/driver/action', async (req, res) => {
  try {
    const bookingRef = await authDriver(req, res);
    if (!bookingRef) return;

    const action = String(req.body.action || '');
    const note = String(req.body.note || '').trim().slice(0, 300);
    const outcome = { finalize: false, sms: null, phone: null };
    // The SMS link alone cannot accept a trip: we must know which driver is taking it, to pay them and show them to the customer.
    const acceptingId = action === 'accept' ? await api.requireDriver(req) : null;

    await db.runTransaction(async (tx) => {
      outcome.finalize = false;
      outcome.sms = null;

      const snap = await tx.get(bookingRef);
      if (!snap.exists) throw httpErr(404, 'Booking not found');
      const b = snap.data();
      const driverRef = acceptingId ? db.collection('drivers').doc(acceptingId) : null;
      const driver = driverRef ? (await tx.get(driverRef)).data() : null;
      const status = b.status;
      const now = admin.firestore.Timestamp.now();
      const nowMs = now.toMillis();
      const rule = b.waitRule || getWaitRule(b.vehicleType);
      const patch = { updatedAt: now };
      outcome.phone = b.phone;

      const simple = SIMPLE_TRANSITIONS[action];
      if (simple) {
        if (!simple.from.includes(status)) throw httpErr(409, `Cannot do "${action}" while the trip is "${status}".`);
        patch.status = simple.to;
        simple.stamps.forEach((f) => { patch[f] = now; });
        if (action === 'accept') {
          if (!driver) throw httpErr(401, 'Driver account not found.');
          if (whyNotReady(driver)) throw httpErr(403, whyNotReady(driver));
          if (driver.status === 'busy') throw httpErr(409, 'Please finish your current trip first.');
          if (driver.vehicleType !== b.vehicleType) throw httpErr(403, 'This trip needs a different vehicle type.');
          Object.assign(patch, driverOnBooking(acceptingId, driver));
          outcome.sms = `KP-Logistics: ${firstName(driver.name) || 'Your driver'} is assigned to your trip. Track: kplogistics.online/track.html?ref=${bookingRef.id}`;
        }
        if (!b.waitRule) patch.waitRule = rule;
        if (action === 'loaded') {
          patch['waiting.pickup'] = calcWait(tsMillis(b.arrivedPickupAt || b.arrivedAt), nowMs, rule);
        }
      } else if (action === 'deliver') {
        if (status !== 'At Dropoff') throw httpErr(409, `Cannot deliver while the trip is "${status}".`);
        const dropoff = calcWait(tsMillis(b.arrivedDropoffAt), nowMs, rule);
        const s = buildSettlement(b, { pickup: b.waiting?.pickup, dropoff }, false);
        patch.deliveredAt = now;
        patch['waiting.dropoff'] = dropoff;
        patch.status = s.status;
        patch.driverLocation = admin.firestore.FieldValue.delete();
        if (s.extras) {
          patch.extras = s.extras;
          outcome.sms = `KP-Logistics: Extra charges of R${s.extras.totalRand} are due (waiting time). Pay by card here or give your driver cash: kplogistics.online/track.html?ref=${bookingRef.id}`;
        } else {
          patch.completedAt = now;
          outcome.finalize = true;
        }
      } else if (action === 'request_return') {
        if (status !== 'At Dropoff') throw httpErr(409, `Cannot request a return while the trip is "${status}".`);
        const fareRand = calcReturnFare(b);
        patch.status = 'Return Pending';
        patch.returnRequest = { note, fareRand, requestedAt: now };
        outcome.sms = `KP-Logistics: Your driver reports items/paperwork to bring back (return fee R${fareRand}). Approve or decline here: kplogistics.online/track.html?ref=${bookingRef.id}`;
      } else if (action === 'cancel_return') {
        if (status !== 'Return Pending') throw httpErr(409, 'There is no return request to cancel.');
        patch.status = 'At Dropoff';
        patch.returnRequest = admin.firestore.FieldValue.delete();
      } else if (action === 'returned') {
        if (status !== 'Returning') throw httpErr(409, `Cannot confirm a return while the trip is "${status}".`);
        const s = buildSettlement(b, b.waiting, true);
        patch.returnedAt = now;
        patch.status = s.status;
        patch.driverLocation = admin.firestore.FieldValue.delete();
        if (s.extras) {
          patch.extras = s.extras;
          outcome.sms = `KP-Logistics: Extra charges of R${s.extras.totalRand} are due (return trip and waiting). Pay by card here or give your driver cash: kplogistics.online/track.html?ref=${bookingRef.id}`;
        } else {
          patch.completedAt = now;
          outcome.finalize = true;
        }
      } else if (action === 'cash_received') {
        if (status !== 'Awaiting Payment' || !b.extras) throw httpErr(409, 'No extra charges are waiting for payment.');
        if (!b.extras.paid) {
          patch['extras.paid'] = true;
          patch['extras.method'] = 'cash';
          patch['extras.paidAt'] = now;
        }
        outcome.finalize = true;
      } else {
        throw httpErr(400, 'Unknown action');
      }

      tx.update(bookingRef, patch);
      if (driverRef) tx.update(driverRef, { status: 'busy' });
    });

    if (outcome.finalize) await finalizeTrip(bookingRef.id);
    if (outcome.sms && outcome.phone) {
      sendSmsInternal(outcome.phone, outcome.sms, bookingRef.id, 'notice').catch(() => {});
    }
    return res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Driver action error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// The app keeps sending the location while the phone is locked. This key lets it do only that, for one trip.
app.post('/api/driver/location-key', async (req, res) => {
  try {
    const bookingRef = await authDriver(req, res);
    if (!bookingRef) return;
    const secretRef = db.collection('bookingSecrets').doc(bookingRef.id);
    const key = await db.runTransaction(async (tx) => {
      const old = (await tx.get(secretRef)).data()?.locationKey;
      if (old) return old;
      const made = crypto.randomBytes(24).toString('hex');
      tx.set(secretRef, { locationKey: made }, { merge: true });
      return made;
    });
    return res.json({ key });
  } catch (err) {
    console.error('Location key error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

async function authLocation(req, res) {
  const { ref, locationKey } = req.body || {};
  if (!locationKey) return authDriver(req, res);
  const saved = isValidRef(ref) ? (await db.collection('bookingSecrets').doc(ref).get()).data()?.locationKey : null;
  const a = Buffer.from(String(locationKey));
  const b = Buffer.from(String(saved || ''));
  if (!saved || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'Location sharing is not allowed for this trip.' });
    return null;
  }
  return db.collection('bookings').doc(ref);
}

app.post('/api/driver/location', async (req, res) => {
  try {
    const bookingRef = await authLocation(req, res);
    if (!bookingRef) return;

    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'Bad coordinates' });
    }
    const snap = await bookingRef.get();
    if (!snap.exists || !LIVE_STATUSES.includes(snap.data().status)) {
      return res.status(409).json({ error: 'Location sharing is not active for this trip.' });
    }
    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    await bookingRef.update({
      driverLocation: {
        lat, lng,
        heading: num(req.body.heading),
        speed: num(req.body.speed),
        accuracy: num(req.body.accuracy),
        updatedAt: admin.firestore.Timestamp.now(),
      },
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Location error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/booking/return-decision', async (req, res) => {
  try {
    const ref = String((req.body || {}).ref || '');
    const decision = String((req.body || {}).decision || '');
    if (!isValidRef(ref) || !['approve', 'decline'].includes(decision)) {
      return res.status(400).json({ error: 'Bad request' });
    }
    const bookingRef = db.collection('bookings').doc(ref);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(bookingRef);
      if (!snap.exists) throw httpErr(404, 'Booking not found');
      const b = snap.data();
      if (b.status !== 'Return Pending') throw httpErr(409, 'There is no return waiting for a decision.');
      const now = admin.firestore.Timestamp.now();
      if (decision === 'approve') {
        const rule = b.waitRule || getWaitRule(b.vehicleType);
        tx.update(bookingRef, {
          status: 'Returning',
          returnApprovedAt: now,
          'returnRequest.approved': true,
          'waiting.dropoff': calcWait(tsMillis(b.arrivedDropoffAt), now.toMillis(), rule),
          updatedAt: now,
        });
      } else {
        tx.update(bookingRef, {
          status: 'At Dropoff',
          returnDeclinedAt: now,
          returnRequest: admin.firestore.FieldValue.delete(),
          updatedAt: now,
        });
      }
    });
    return res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Return decision error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// After a trip we ask one question: was the vehicle clean and in good condition?
const FEEDBACK_MS = 7 * 24 * 3600 * 1000;
app.post('/api/booking/vehicle-feedback', async (req, res) => {
  try {
    const { ref, good } = req.body || {};
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 300) : '';
    if (!isValidRef(String(ref || '')) || typeof good !== 'boolean') return res.status(400).json({ error: 'Bad request' });
    const bookingRef = db.collection('bookings').doc(ref);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(bookingRef);
      if (!snap.exists) throw httpErr(404, 'Booking not found');
      const b = snap.data();
      if (b.status !== 'Completed' || !b.driverId || Date.now() - (tsMillis(b.completedAt) || 0) > FEEDBACK_MS) throw httpErr(409, 'This question is closed.');
      if (b.vehicleFeedback) throw httpErr(409, 'You have already answered. Thank you.');
      const driverRef = db.collection('drivers').doc(b.driverId);
      const driver = await tx.get(driverRef);
      const now = admin.firestore.Timestamp.now();
      tx.update(bookingRef, { vehicleFeedback: { good, comment: good ? '' : comment, at: now } });
      if (!good && driver.exists) {
        tx.update(driverRef, { vehicleComplaints: [...(driver.data().vehicleComplaints || []), { ref, comment, at: now }].slice(-10) });
      }
    });
    return res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Vehicle feedback error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/extras/checkout', async (req, res) => {
  try {
    const ref = String((req.body || {}).ref || '');
    if (!isValidRef(ref)) return res.status(400).json({ error: 'Bad request' });

    const snap = await db.collection('bookings').doc(ref).get();
    if (!snap.exists) return res.status(404).json({ error: 'Booking not found' });
    const b = snap.data();
    if (b.status !== 'Awaiting Payment' || !b.extras || b.extras.paid) {
      return res.status(409).json({ error: 'There is nothing to pay on this booking.' });
    }

    const response = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: b.extras.totalCents,
        currency: 'ZAR',
        successUrl: `https://kplogistics.online/track.html?ref=${encodeURIComponent(ref)}&extras=success`,
        cancelUrl: `https://kplogistics.online/track.html?ref=${encodeURIComponent(ref)}&extras=cancelled`,
        failureUrl: `https://kplogistics.online/track.html?ref=${encodeURIComponent(ref)}&extras=failed`,
        metadata: { bookingRef: ref, kind: 'extras' },
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('Yoco extras checkout failed:', data);
      return res.status(400).json({ error: data.message || 'Could not start the payment' });
    }
    return res.json({ redirectUrl: data.redirectUrl });
  } catch (err) {
    console.error('Extras checkout error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ─────────────────────────────────────────────────────────────
// Admin guard
// ─────────────────────────────────────────────────────────────
function requireAdminKey(req, res, next) {
  const key = process.env.ADMIN_API_KEY;
  if (!key) return res.status(403).json({ error: 'Endpoint disabled' });

  const provided = String(req.headers['x-admin-key'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(key);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ─────────────────────────────────────────────────────────────
// 5. Zoho SMTP Email Transporter
// ─────────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  host: 'smtp.zoho.com',
  port: 465,
  secure: true,
  auth: {
    user: process.env.ZOHO_EMAIL || 'support@kplogistics.online',
    pass: process.env.ZOHO_PASSWORD || '',
  },
});

// ─────────────────────────────────────────────────────────────
// 6. Booking Confirmation Email Route (admin only)
// ─────────────────────────────────────────────────────────────
app.post('/api/bookings/confirm', requireAdminKey, async (req, res) => {
  try {
    const { clientEmail, bookingData } = req.body;
    console.log(`[ZOHO MAIL] Preparing confirmation for: ${clientEmail}`);

    await sendConfirmationEmail(clientEmail, bookingData);
    return res.status(200).json({ success: true, message: 'Confirmation email sent.' });
  } catch (err) {
    console.error('Zoho Email Error:', err);
    return res.status(500).json({ error: 'Failed to dispatch email.' });
  }
});

async function sendConfirmationEmail(clientEmail, bookingData) {
  const mailOptions = {
    from: '"KP Logistics Dispatch" <support@kplogistics.online>',
    to: clientEmail,
    bcc: 'support@kplogistics.online',
    subject: `Booking Confirmed - Ref: ${escapeHtml(bookingData.paymentReference)}`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px;">
        <h2 style="color: #f97316; margin-top: 0;">KP Logistics - Booking Confirmation</h2>
        <p>Thank you for booking with KP Logistics. Your driver has been assigned and your load is secured.</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;">
        <p><strong>Reference Code:</strong> ${escapeHtml(bookingData.paymentReference)}</p>
        <p><strong>Vehicle Type:</strong> ${escapeHtml(String(bookingData.vehicleType || '').toUpperCase())}</p>
        <p><strong>Pickup Address:</strong> ${escapeHtml(bookingData.pickup)}</p>
        <p><strong>Drop-off Address:</strong> ${escapeHtml(bookingData.dropoff)}</p>
        <p><strong>Total Fare:</strong> ${escapeHtml(bookingData.estimatedFare)}</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;">
        <p style="font-size: 12px; color: #64748b;">Kasiplus (PTY) Ltd | Gauteng, South Africa</p>
      </div>
    `,
  };

  await transporter.sendMail(mailOptions);
  console.log(`[ZOHO MAIL SUCCESS] Dispatched to ${clientEmail}`);
}

// ─────────────────────────────────────────────────────────────
// 7. SMS SEND
// ─────────────────────────────────────────────────────────────
async function sendSmsInternal(recipientNumber, message, bookingRef, kind) {
  const phone = normalisePhone(recipientNumber);

  if (!SMS_API_TOKEN || !SMS_API_EMAIL) {
    console.error('[SMS FAIL] SMS_API_TOKEN or SMS_API_EMAIL not set');
    return { success: false, error: 'SMS credentials missing' };
  }

  try {
    const params = new URLSearchParams({
      token: SMS_API_TOKEN,
      email: SMS_API_EMAIL,
      recipientNumber: phone,
      message: message,
    });
    const url = `${SMS_BASE}/sms/send-url-parameters?${params.toString()}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    let response = await fetch(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timeout);

    if (response.status === 429) {
      await new Promise((r) => setTimeout(r, 5500));
      response = await fetch(url, { method: 'GET' });
    }

    const rawText = await response.text();
    let data = {};
    try { data = JSON.parse(rawText); } catch (e) { data = { raw: rawText }; }
    console.log('[SMS PROVIDER RESPONSE]', kind, response.status, rawText.slice(0, 500));

    if (!response.ok) {
      throw new Error(`Provider ${response.status}: ${rawText.slice(0, 200)}`);
    }

    const messageId = data?.messageId || data?.message_id || data?.id || null;

    if (bookingRef) {
      await db.doc(`bookings/${bookingRef}`).set(
        {
          sms: {
            [kind || 'customer']: {
              messageId,
              recipientNumber: phone,
              status: 'SENT',
              sentAt: admin.firestore.FieldValue.serverTimestamp(),
            },
          },
        },
        { merge: true }
      );
    }

    console.log(`[SMS SENT] ${kind} → ${phone} (id: ${messageId})`);
    return { success: true, messageId };
  } catch (err) {
    console.error(`[SMS FAIL] ${kind} → ${phone}:`, err.message);

    if (bookingRef) {
      await db
        .doc(`bookings/${bookingRef}`)
        .set(
          {
            sms: {
              [kind || 'customer']: {
                recipientNumber: phone,
                status: 'FAILED',
                error: err.message,
                failedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
            },
          },
          { merge: true }
        )
        .catch(() => {});
    }

    return { success: false, error: err.message };
  }
}

app.post('/api/sms/send', requireAdminKey, async (req, res) => {
  const { recipientNumber, message, bookingRef, kind } = req.body;

  if (!recipientNumber || !message) {
    return res.status(400).json({ error: 'Missing recipientNumber or message' });
  }

  const result = await sendSmsInternal(recipientNumber, message, bookingRef, kind);
  return res.status(result.success ? 200 : 500).json(result);
});

// ─────────────────────────────────────────────────────────────
// 8. SMS DELIVERY REPORT WEBHOOK
// ─────────────────────────────────────────────────────────────
app.all('/api/sms/dlr', async (req, res) => {
  res.status(200).send('OK');

  try {
    const payload = req.method === 'GET' ? req.query : req.body;
    console.log('RAW DLR WEBHOOK:', JSON.stringify(payload));

    const messageId = payload.messageId || payload.message_id || payload.id || null;
    const status = (payload.status || payload.deliveryStatus || payload.dlrStatus || '').toUpperCase();
    const recipient = payload.recipientNumber || payload.recipient || payload.msisdn || null;
    const errorCode = payload.errorCode || payload.error_code || null;

    if (!messageId && !recipient) {
      console.warn('DLR missing identifiers, ignoring.');
      return;
    }

    let bookingRef = null;

    if (messageId) {
      const snap = await db.collection('bookings').where('sms.customer.messageId', '==', messageId).limit(1).get();
      if (!snap.empty) bookingRef = snap.docs[0].ref;

      if (!bookingRef) {
        const snap2 = await db.collection('bookings').where('sms.driver.messageId', '==', messageId).limit(1).get();
        if (!snap2.empty) bookingRef = snap2.docs[0].ref;
      }
    }

    if (!bookingRef && recipient) {
      const snap = await db.collection('bookings').where('phone', '==', recipient).orderBy('createdAt', 'desc').limit(1).get();
      if (!snap.empty) bookingRef = snap.docs[0].ref;
    }

    if (!bookingRef) {
      console.warn('No booking matched DLR:', payload);
      return;
    }

    const isDelivered = ['DELIVRD', 'DELIVERED', 'SUCCESS'].includes(status);
    const isFailed = ['UNDELIV', 'EXPIRED', 'REJECTD', 'FAILED', 'ERROR'].includes(status);

    await bookingRef.set(
      {
        smsDLR: {
          messageId,
          recipientNumber: recipient,
          status: status || 'UNKNOWN',
          delivered: isDelivered,
          failed: isFailed,
          errorCode,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...(isDelivered ? { deliveredAt: admin.firestore.FieldValue.serverTimestamp() } : {}),
        },
      },
      { merge: true }
    );

    console.log(`DLR ${messageId || recipient} → ${status} (booking updated)`);
  } catch (err) {
    console.error('DLR processing error:', err);
  }
});

// ─────────────────────────────────────────────────────────────
// 9. Wildcard Fallback (never swallow /__/ or /api paths)
// ─────────────────────────────────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/__/') || req.path.startsWith('/api/')) {
    return res.status(404).send('Not found');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`KP Logistics Web Service listening on port ${PORT}`));