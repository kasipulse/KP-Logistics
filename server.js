const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const admin = require('firebase-admin');

const app = express();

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
// .trim() + quote stripping protects against stray spaces/newlines/quotes pasted into Render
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
// 0. Firebase Auth same-domain proxy (MUST be near the top)
//    Serves /__/auth/* and /__/firebase/* from kplogistics.online
//    so login works with authDomain: "kplogistics.online".
//    This is a real pass-through, NOT a redirect.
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

        // Ignore duplicate webhook deliveries (avoids double dispatch / double SMS)
        if (booking.status && booking.status !== 'Pending Payment') {
          console.log(`[Yoco] Booking ${bookingRef} already processed (${booking.status}). Skipping.`);
          return res.status(200).send('OK');
        }

        // Compare what was actually paid with the stored fare (log only, does not block)
        const paidCents = Number(event.payload?.amount);
        const expectedRand = parseFloat(String(booking.estimatedFare || '').replace(/[^0-9.]/g, ''));
        if (Number.isFinite(paidCents) && Number.isFinite(expectedRand) && Math.round(expectedRand * 100) !== paidCents) {
          console.warn(`[Yoco] AMOUNT MISMATCH for ${bookingRef}: paid ${paidCents} cents, expected ${Math.round(expectedRand * 100)}`);
          await bookingDoc.ref.set({ amountMismatch: true, paidCents }, { merge: true });
        }

        await bookingDoc.ref.set(
          {
            status: 'Paid',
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
            if (!assignedDriver) assignedDriver = { id: doc.id, ...d };
          });
        }

        let driverPhone = process.env.ADMIN_FALLBACK_PHONE || '0658177124';

        if (assignedDriver) {
          console.log(`[Dispatch] Assigned to driver: ${assignedDriver.name} (${assignedDriver.phone})`);
          driverPhone = assignedDriver.phone;

          await bookingDoc.ref.update({
            status: 'Assigned',
            driverId: assignedDriver.id,
            driverName: assignedDriver.name,
            vehiclePlate: assignedDriver.plate,
            driverPhone: assignedDriver.phone,
            assignedAt: admin.firestore.FieldValue.serverTimestamp()
          });

          await db.collection('drivers').doc(assignedDriver.id).update({
            status: 'busy'
          });
        } else {
          console.log(`[Dispatch] No available driver found. Alerting admin.`);
        }

        const customerMsg =
          `KP-Logistics: Paid! Ref: ${bookingRef}. ` +
          `From: ${booking.pickup} To: ${booking.dropoff} ` +
          `(${booking.vehicleType}). Fare: ${booking.estimatedFare}. ` +
          `${assignedDriver ? `Driver ${assignedDriver.name} assigned. ` : 'Assigning driver shortly. '}` +
          `Track: kplogistics.online/track.html?ref=${bookingId}`;

        const driverMsg =
          `NEW LOAD! Ref:${bookingRef}. ` +
          `From:${booking.pickup} To:${booking.dropoff} ` +
          `(${booking.vehicleType}, Helpers:${booking.assistantCount || booking.assistantsRequested || 0}). ` +
          `Client:${booking.phone}. Fare:${booking.estimatedFare}. ` +
          `Open: kplogistics.online/driver-update.html?ref=${bookingId}`;

        // Sent one after the other (not in parallel) so the SMS provider's rate limiter isn't tripped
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

app.use(express.json({ limit: '100kb' }));

// ─────────────────────────────────────────────────────────────
// 2. Serve static frontend assets
//    SECURITY: express.static(__dirname) would otherwise expose
//    server.js, package.json and the service account file.
// ─────────────────────────────────────────────────────────────
const BLOCKED_FILES = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/firebase-service-account.json',
  '/render.yaml',
  '/.env',
]);

app.use((req, res, next) => {
  let p;
  try {
    p = decodeURIComponent(req.path).toLowerCase();
  } catch (e) {
    return res.status(400).send('Bad request');
  }
  if (
    BLOCKED_FILES.has(p) ||
    p.startsWith('/node_modules') ||
    p.startsWith('/.git') ||
    p.includes('/.') && !p.startsWith('/.well-known')
  ) {
    return res.status(404).send('Not found');
  }
  next();
});

app.use(express.static(__dirname, { dotfiles: 'ignore' }));

// 3. Health Check
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// ─────────────────────────────────────────────────────────────
// 4. Yoco Checkout Initiation
// ─────────────────────────────────────────────────────────────
const MIN_FARE_CENTS = 10000;    // R100 floor
const MAX_FARE_CENTS = 2000000;  // R20,000 ceiling

app.post('/api/payments/yoco-initiate', async (req, res) => {
  try {
    const { amountInCents, bookingRef } = req.body || {};

    if (!amountInCents || !bookingRef) {
      return res.status(400).json({ error: 'Missing amount or reference' });
    }

    const cents = Number(amountInCents);
    if (!Number.isInteger(cents) || cents < MIN_FARE_CENTS || cents > MAX_FARE_CENTS) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    if (!/^KP_PAY_\d{1,10}$/.test(String(bookingRef))) {
      return res.status(400).json({ error: 'Invalid reference' });
    }

    const response = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: cents,
        currency: 'ZAR',
        successUrl: `https://kplogistics.online/?payment=success&ref=${encodeURIComponent(bookingRef)}`,
        cancelUrl: `https://kplogistics.online/?payment=cancelled`,
        failureUrl: `https://kplogistics.online/?payment=failed`,
        metadata: { bookingRef: bookingRef },
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('Yoco checkout creation failed:', data);
      return res.status(400).json({ error: data.message || 'Yoco checkout failed' });
    }

    return res.status(200).json({
      redirectUrl: data.redirectUrl,
      id: data.id,
    });
  } catch (err) {
    console.error('Yoco initiation error:', err.message);
    return res.status(500).json({ error: 'Server error initiating Yoco payment.' });
  }
});

// ─────────────────────────────────────────────────────────────
// Admin guard for internal endpoints (SMS send, manual email).
// Set ADMIN_API_KEY in Render env vars and send it as header
// "x-admin-key". If it is not set, these endpoints are disabled.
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
// 6. Booking Confirmation Email Route (manual call, admin only)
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

    // Provider rate limit: wait and retry once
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

    const messageId =
      data?.messageId ||
      data?.message_id ||
      data?.id ||
      null;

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

// Admin only: stops strangers from sending SMS on your account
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
    const status = (
      payload.status ||
      payload.deliveryStatus ||
      payload.dlrStatus ||
      ''
    ).toUpperCase();
    const recipient =
      payload.recipientNumber || payload.recipient || payload.msisdn || null;
    const errorCode = payload.errorCode || payload.error_code || null;

    if (!messageId && !recipient) {
      console.warn('DLR missing identifiers, ignoring.');
      return;
    }

    let bookingRef = null;

    if (messageId) {
      const snap = await db
        .collection('bookings')
        .where('sms.customer.messageId', '==', messageId)
        .limit(1)
        .get();
      if (!snap.empty) bookingRef = snap.docs[0].ref;

      if (!bookingRef) {
        const snap2 = await db
          .collection('bookings')
          .where('sms.driver.messageId', '==', messageId)
          .limit(1)
          .get();
        if (!snap2.empty) bookingRef = snap2.docs[0].ref;
      }
    }

    if (!bookingRef && recipient) {
      const snap = await db
        .collection('bookings')
        .where('phone', '==', recipient)
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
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
          ...(isDelivered
            ? { deliveredAt: admin.firestore.FieldValue.serverTimestamp() }
            : {}),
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
