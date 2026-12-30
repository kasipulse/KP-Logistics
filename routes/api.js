const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const express = require('express');
const { BASE_PRICES, WEIGHT_PREMIUMS, ZONES, MAX_HELPERS, has, calcBookingFare, splitFare, fareConfig } = require('../lib/fare');
const { whyNotReady, dayKey } = require('../lib/driver');
const { nextPayday, payableUntil, cents, finishedDay, isOwed } = require('../lib/payout');
const {
  TASKS, TASK_OF_FILE, PILOT_VEHICLES, PRIVACY_VERSION, KEEP_REJECTED_DAYS, FOUNDING_DRIVERS,
  readTask, missingFiles, taskStatus, allApproved, applicationView, vehicleCheck, RECHECK_DAYS, addDays,
  testCheck, readYear, tooOld, tooOldError, checkVehicleAge,
} = require('../lib/application');
const { hashSecret, verifySecret, clientIp, createLimiter } = require('../lib/security');
const { securePins } = require('../scripts/secure-driver-pins');
const { trackView, tripView, driverView, adminDriverView, toPlain } = require('../lib/views');

const MIN_FARE_RAND = 100;
const MAX_FARE_RAND = 20000;
const SHORT_LOCK_AFTER = 5;       // wrong PINs in a row before a 15 minute lock
const RESET_AFTER = 10;           // wrong PINs in a row before an SMS code is needed
const LOCK_MS = 15 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_TRIES = 5;
const CODES_PER_HOUR = 3;
const ACTIVE_TRIP = ['Assigned', 'En Route', 'Arrived', 'In Transit', 'At Dropoff', 'Return Pending', 'Returning', 'Awaiting Payment'];
const WEAK_PINS = new Set(['1234', '4321', '0123', '1212', '2580']);

// kind -> where the file goes. Photos get a shareable link; documents stay private.
const PHOTO_KINDS = { profile: 'photoUrl', vehicle: 'vehiclePhotoUrl' };
const DOCUMENT_KINDS = ['id', 'license', 'bank', 'disc', 'pdp', 'vehicle360', 'vfront', 'vback', 'vleft', 'vright', 'vload', 'owner', 'roadworthy', 'regcert', 'rroadworthy'];

module.exports = function registerApi(app, { admin, db, authDriver, isValidRef, sendSms, alertDriver, offers, normalisePhone, storageBucket }) {
  const { FieldValue, Timestamp } = admin.firestore;
  const drivers = db.collection('drivers');
  const secrets = db.collection('driverSecrets');
  const olderVehicles = db.collection('olderVehicles'); // phone numbers an admin allowed before they signed up
  const bookings = db.collection('bookings');
  const tickets = db.collection('tickets');
  const payouts = db.collection('payouts');

  const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
  const route = (handler) => async (req, res) => {
    try {
      res.set('cache-control', 'no-store');
      await handler(req, res);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
      console.error(`[API] ${req.method} ${req.path}:`, err);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

  // ── Who is calling? ────────────────────────────────────────
  async function decodeUser(req) {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
    if (!m) throw fail(401, 'Please log in.');
    try {
      return await admin.auth().verifyIdToken(m[1]);
    } catch (e) {
      throw fail(401, 'Your session has expired. Please log in again.');
    }
  }
  async function requireDriver(req) {
    const u = await decodeUser(req);
    if (u.role !== 'driver' || !u.driverId) throw fail(403, 'This is not a driver account.');
    return u.driverId;
  }
  async function requireCustomer(req) {
    const u = await decodeUser(req);
    if (!u.email || !u.email_verified) throw fail(403, 'Please log in with Google to book.');
    return u;
  }
  async function requireAdmin(req) {
    const u = await decodeUser(req);
    const allowed = String(process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    const viaGoogle = u.firebase?.sign_in_provider === 'google.com';
    if (!viaGoogle || !u.email_verified || !allowed.includes(String(u.email || '').toLowerCase())) {
      throw fail(403, 'This Google account does not have admin access.');
    }
    return u;
  }

  // ── Driver sign-up, login and PIN reset ────────────────────
  const registerLimit = createLimiter(10, 3600 * 1000);
  const alertTests = createLimiter(5, 10 * 60 * 1000);
  const loginLimit = createLimiter(50, 15 * 60 * 1000);
  const codeLimit = createLimiter(10, 3600 * 1000);

  const driverUid = (driverId) => `driver_${driverId}`;
  const driverToken = (driverId) => admin.auth().createCustomToken(driverUid(driverId), { role: 'driver', driverId });
  const cleanPhone = (raw) => {
    const phone = normalisePhone(raw);
    return /^27\d{9}$/.test(phone) ? phone : null;
  };
  function checkNewPin(pin) {
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) throw fail(400, 'Your PIN must be 4 digits.');
    if (WEAK_PINS.has(pin) || /^(\d)\1{3}$/.test(pin)) throw fail(400, 'That PIN is too easy to guess. Please choose another.');
  }
  // Step 1: SMS a code, so we know the phone number is really theirs.
  const signups = db.collection('signupCodes');
  app.post('/api/driver/signup/code', route(async (req, res) => {
    const ip = clientIp(req);
    if (codeLimit.blocked(ip)) throw fail(429, 'Too many code requests. Please try again later.');
    codeLimit.hit(ip);
    const driverId = cleanPhone(req.body?.phone);
    if (!driverId) throw fail(400, 'Please enter a valid South African cellphone number.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = await hashSecret(code);
    const taken = await db.runTransaction(async (tx) => {
      const driverSnap = await tx.get(drivers.doc(driverId));
      const snap = await tx.get(signups.doc(driverId));
      const recent = ((snap.exists && snap.data().codeTimes) || []).filter((t) => Date.now() - t < 3600 * 1000);
      if (recent.length >= CODES_PER_HOUR) throw fail(429, 'We already sent this number 3 codes. Please try again in an hour.');
      tx.set(signups.doc(driverId), { codeHash, codeExpires: Date.now() + CODE_TTL_MS, codeTries: 0, codeTimes: [...recent, Date.now()] });
      return driverSnap.exists;
    });
    // The page says the same either way, so strangers cannot find out who drives for us.
    const sent = await sendSms(driverId, taken
      ? 'KP-Logistics: You already have a driver account. Log in at kplogistics.online/driver-portal.html'
      : `KP-Logistics: Your sign-up code is ${code}. It expires in 10 minutes. Never share it.`, null, 'signup').catch(() => null);
    if (sent && sent.success === false) throw fail(502, 'We could not send the SMS. Please try again in a minute.');
    res.json({ ok: true });
  }));

  // Step 2: check the code and give back a ticket that is needed to create the account.
  app.post('/api/driver/signup/check', route(async (req, res) => {
    const driverId = cleanPhone(req.body?.phone);
    const code = String(req.body?.code || '').trim();
    const bad = () => fail(400, 'That code is wrong or has expired. Check the SMS, or ask for a new code.');
    if (!driverId || !/^\d{6}$/.test(code)) throw bad();
    const codeHash = await db.runTransaction(async (tx) => {
      const snap = await tx.get(signups.doc(driverId));
      const s = snap.exists ? snap.data() : {};
      if (!s.codeHash || s.codeExpires < Date.now() || s.codeTries >= CODE_MAX_TRIES) return null;
      tx.update(signups.doc(driverId), { codeTries: s.codeTries + 1 });
      return s.codeHash;
    });
    if (!codeHash || !(await verifySecret(code, codeHash))) throw bad();
    if ((await drivers.doc(driverId).get()).exists) throw fail(409, 'This phone number already has an account. Please log in to the driver portal.');
    const ticket = crypto.randomBytes(24).toString('hex');
    await signups.doc(driverId).update({
      codeHash: FieldValue.delete(), ticketHash: crypto.createHash('sha256').update(ticket).digest('hex'), ticketExpires: Date.now() + 2 * 3600 * 1000,
    });
    res.json({ ticket });
  }));

  // Tells a driver that a vehicle is too old before they spend time on the rest.
  app.post('/api/driver/signup/vehicle', route(async (req, res) => {
    const driverId = cleanPhone(req.body?.phone);
    const vehicleYear = readYear(req.body?.vehicleYear);
    if (tooOld(vehicleYear)) {
      const s = driverId ? (await signups.doc(driverId).get()).data() : null;
      const ticketHash = crypto.createHash('sha256').update(String(req.body?.ticket || '')).digest('hex');
      if (!s?.ticketHash || s.ticketHash !== ticketHash || !(await olderVehicles.doc(driverId).get()).exists) throw tooOldError();
    }
    res.json({ ok: true });
  }));

  app.post('/api/driver/register', route(async (req, res) => {
    const ip = clientIp(req);
    if (registerLimit.blocked(ip)) throw fail(429, 'Too many registrations from this connection. Please try again later.');
    registerLimit.hit(ip);

    const b = req.body || {};
    const driverId = cleanPhone(b.phone);
    const name = text(b.name, 80);
    const vehiclePlate = text(b.vehiclePlate, 15).toUpperCase();
    if (!driverId) throw fail(400, 'Please enter a valid South African cellphone number.');
    if (!/\S+\s+\S+/.test(name)) throw fail(400, 'Please enter your name and surname.');
    if (!ZONES.includes(b.zone)) throw fail(400, 'Please choose an area.');
    if (!PILOT_VEHICLES.includes(b.vehicleType)) throw fail(400, 'Please choose your vehicle.');
    if (vehiclePlate.length < 4) throw fail(400, 'Please enter your number plate.');
    const vehicleYear = readYear(b.vehicleYear);
    if (b.agree !== true) throw fail(400, 'Please read and accept the privacy notice.');
    checkNewPin(b.pin);
    const pinHash = await hashSecret(b.pin);
    const ticketHash = crypto.createHash('sha256').update(String(b.ticket || '')).digest('hex');

    await db.runTransaction(async (tx) => {
      const code = await tx.get(signups.doc(driverId));
      const existing = await tx.get(drivers.doc(driverId));
      const older = await tx.get(olderVehicles.doc(driverId));
      const c = code.exists ? code.data() : {};
      if (existing.exists) throw fail(409, 'This phone number already has an account. Please log in to the driver portal.');
      if (!c.ticketHash || c.ticketHash !== ticketHash || c.ticketExpires < Date.now()) throw fail(403, 'Please confirm your phone number again.', 'CONFIRM_PHONE');
      if (tooOld(vehicleYear) && !older.exists) throw tooOldError();
      const now = Timestamp.now();
      tx.set(drivers.doc(driverId), {
        name, phone: '0' + driverId.slice(2), vehicleType: b.vehicleType, vehiclePlate, vehicleYear, zone: b.zone,
        ...(older.exists ? { olderVehicleAllowed: vehiclePlate } : {}),
        photoUrl: null, vehiclePhotoUrl: null, status: 'offline', walletBalance: 0, rating: 5.0, totalTrips: 0, createdAt: now,
        application: { tasks: {} },
        consents: {
          privacy: { version: PRIVACY_VERSION, at: now },
          whatsappReminders: { agreed: b.whatsappReminders === true, at: now },
          marketing: { agreed: b.marketing === true, at: now },
        },
      });
      tx.set(secrets.doc(driverId), { pinHash, failedCount: 0, createdAt: now });
      tx.update(signups.doc(driverId), { ticketHash: null, ticketExpires: 0 });
      if (older.exists) tx.delete(olderVehicles.doc(driverId));
    });
    res.json({ customToken: await driverToken(driverId) });
  }));

  // ── The driver's checklist ─────────────────────────────────
  app.get('/api/driver/application', route(async (req, res) => {
    const snap = await drivers.doc(await requireDriver(req)).get();
    if (!snap.exists) throw fail(401, 'Driver account not found.');
    res.json(applicationView(snap.data()));
  }));

  app.post('/api/driver/application/:task', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const { task } = req.params;
    if (!has(TASKS, task)) throw fail(400, 'Unknown task.');
    const fields = readTask(task, req.body);
    const view = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      const sameId = fields.saId ? await tx.get(drivers.where('saId', '==', fields.saId).limit(2)) : null;
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      if (!d.application) throw fail(400, 'Your account does not use this checklist.');
      if (d.application.rejectedAt) throw fail(403, 'Your application was not approved.');
      if (sameId && sameId.docs.some((s) => s.id !== driverId)) throw fail(409, 'This ID number is already used by another account. Please contact us.');
      if (task === 'vehicle') {
        checkVehicleAge(d, fields);
        if (d.olderVehicleAllowed === true) fields.olderVehicleAllowed = fields.vehiclePlate; // for this vehicle only
      }
      const next = { ...d, ...fields };
      const missing = missingFiles(task, next);
      if (missing.length) throw fail(400, 'Please add all the photos first.');
      const now = Timestamp.now();
      const entry = { status: 'sent', sentAt: now };
      const patch = { ...fields, [`application.tasks.${task}`]: entry };
      if (task === 'criminal') patch['consents.criminalCheck'] = { agreed: true, at: now };
      tx.update(drivers.doc(driverId), patch);
      return applicationView({ ...next, application: { ...d.application, tasks: { ...d.application.tasks, [task]: entry } } });
    });
    res.json(view);
  }));

  app.post('/api/driver/login', route(async (req, res) => {
    const ip = clientIp(req);
    if (loginLimit.blocked(ip)) throw fail(429, 'Too many login attempts. Please wait 15 minutes.');
    const driverId = cleanPhone(req.body?.phone);
    const pin = String(req.body?.pin || '');
    const wrong = () => { loginLimit.hit(ip); return fail(401, 'Invalid phone number or PIN.'); };
    if (!driverId || !/^\d{4}$/.test(pin)) throw wrong();

    const secretRef = secrets.doc(driverId);
    // Count the attempt first, so many guesses sent at once cannot slip past the lock.
    const attempt = await db.runTransaction(async (tx) => {
      const driverSnap = await tx.get(drivers.doc(driverId));
      const secretSnap = await tx.get(secretRef);
      if (!driverSnap.exists) return { missing: true };
      const s = secretSnap.exists ? secretSnap.data() : {};
      if (s.resetRequired) return { resetRequired: true };
      if ((s.lockUntil || 0) > Date.now()) return { locked: true };
      const failedCount = (s.failedCount || 0) + 1;
      const patch = { failedCount };
      if (failedCount >= RESET_AFTER) patch.resetRequired = true;
      else if (failedCount % SHORT_LOCK_AFTER === 0) patch.lockUntil = Date.now() + LOCK_MS;
      tx.set(secretRef, patch, { merge: true });
      return { pinHash: s.pinHash, oldPin: driverSnap.data().pin };
    });

    if (attempt.resetRequired) throw fail(403, 'For your security, please set a new PIN using a code we will SMS you.', 'RESET_REQUIRED');
    if (attempt.locked) throw fail(429, 'Too many wrong PINs. Wait 15 minutes, or reset your PIN by SMS.', 'LOCKED');

    let ok;
    if (!attempt.pinHash && attempt.oldPin != null) {
      ok = await verifySecret(pin, await hashSecret(attempt.oldPin)); // driver from before PINs were hashed
    } else {
      ok = await verifySecret(pin, attempt.pinHash);
    }
    if (!ok || attempt.missing) throw wrong();

    await secretRef.set({
      failedCount: 0, lockUntil: 0, resetRequired: false,
      ...(attempt.pinHash ? {} : { pinHash: await hashSecret(pin) }),
    }, { merge: true });
    if (attempt.oldPin != null) await drivers.doc(driverId).update({ pin: FieldValue.delete() });
    res.json({ customToken: await driverToken(driverId) });
  }));

  app.post('/api/driver/pin/code', route(async (req, res) => {
    const ip = clientIp(req);
    if (codeLimit.blocked(ip)) throw fail(429, 'Too many code requests. Please try again later.');
    codeLimit.hit(ip);
    const driverId = cleanPhone(req.body?.phone);
    if (!driverId) throw fail(400, 'Please enter a valid South African mobile number.');

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const codeHash = await hashSecret(code);
    const send = await db.runTransaction(async (tx) => {
      const driverSnap = await tx.get(drivers.doc(driverId));
      const secretSnap = await tx.get(secrets.doc(driverId));
      if (!driverSnap.exists) return false;
      const s = secretSnap.exists ? secretSnap.data() : {};
      const recent = (s.codeTimes || []).filter((t) => Date.now() - t < 3600 * 1000);
      if (recent.length >= CODES_PER_HOUR) return false;
      tx.set(secrets.doc(driverId), {
        codeHash, codeExpires: Date.now() + CODE_TTL_MS, codeTries: 0, codeTimes: [...recent, Date.now()],
      }, { merge: true });
      return true;
    });
    if (send) sendSms(driverId, `KP-Logistics: Your PIN reset code is ${code}. It expires in 10 minutes. Never share it.`, null, 'pin-reset').catch(() => {});
    // Same answer either way, so this cannot be used to find out who is registered.
    res.json({ ok: true, message: 'If that number is registered, a code is on its way.' });
  }));

  app.post('/api/driver/pin/reset', route(async (req, res) => {
    const driverId = cleanPhone(req.body?.phone);
    const code = String(req.body?.code || '').trim();
    const bad = () => fail(400, 'That code is wrong or has expired. Please request a new one.');
    checkNewPin(req.body?.pin);
    if (!driverId || !/^\d{6}$/.test(code)) throw bad();

    const secretRef = secrets.doc(driverId);
    const codeHash = await db.runTransaction(async (tx) => {
      const snap = await tx.get(secretRef);
      const s = snap.exists ? snap.data() : {};
      if (!s.codeHash || s.codeExpires < Date.now() || s.codeTries >= CODE_MAX_TRIES) return null;
      tx.update(secretRef, { codeTries: s.codeTries + 1 });
      return s.codeHash;
    });
    if (!codeHash || !(await verifySecret(code, codeHash))) throw bad();

    const pinHash = await hashSecret(req.body.pin);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(secretRef);
      if (snap.data().codeHash !== codeHash) throw bad(); // already used
      tx.update(secretRef, {
        pinHash, failedCount: 0, lockUntil: 0, resetRequired: false,
        codeHash: FieldValue.delete(), codeExpires: FieldValue.delete(), codeTries: FieldValue.delete(),
      });
      tx.update(drivers.doc(driverId), { pin: FieldValue.delete() });
    });
    // Log out any other phone that was using the old PIN.
    await admin.auth().revokeRefreshTokens(driverUid(driverId)).catch((e) => {
      if (e.code !== 'auth/user-not-found') throw e;
    });
    res.json({ customToken: await driverToken(driverId) });
  }));

  // ── Driver portal ──────────────────────────────────────────
  async function findActiveTrip(driverId) {
    const snap = await bookings.where('driverId', '==', driverId).where('status', 'in', ACTIVE_TRIP).limit(1).get();
    return snap.empty ? null : snap.docs[0].id;
  }

  app.get('/api/driver/me', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const snap = await drivers.doc(driverId).get();
    if (!snap.exists) throw fail(401, 'Driver account not found.');
    res.json({ driver: driverView(snap.data()), activeTrip: await findActiveTrip(driverId), offer: await openOffer(snap.data()) });
  }));

  // What the driver gets from the fare, helper money included
  const driverShare = (b) => splitFare(Number(String(b.estimatedFare || '').replace(/[^0-9.]/g, '')) || 0, b.helperRand).tripNet;

  // What a driver needs to decide. The customer's phone number comes after accepting.
  async function openOffer(d) {
    if (!offers.isLive(d.offer)) return null;
    const b = (await bookings.doc(d.offer.ref).get()).data();
    if (b?.status !== 'Paid') return null;
    return {
      ref: d.offer.ref, pickup: b.pickup || '', dropoff: b.dropoff || '', distance: b.estimatedDistanceKm || null,
      helpers: b.assistantCount || b.assistantsRequested || 0, earn: driverShare(b),
      helperRand: b.helperRand || 0, weight: b.weightCategory || null,
      pickupLat: b.pickupLat, pickupLng: b.pickupLng, dropoffLat: b.dropoffLat, dropoffLng: b.dropoffLng,
      seconds: Math.max(1, Math.round((d.offer.until.toMillis() - Date.now()) / 1000)),
    };
  }
  app.post('/api/driver/offer', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const { ref, accept } = req.body || {};
    if (!isValidRef(ref) || typeof accept !== 'boolean') throw fail(400, 'Bad request');
    await offers.answer(driverId, ref, accept);
    res.json({ ok: true });
  }));

  // ── Wallet, earnings and tickets ───────────────────────────
  const millis = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);

  app.get('/api/driver/earnings', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const [snap, done, activeTrip, paid] = await Promise.all([
      drivers.doc(driverId).get(),
      bookings.where('driverId', '==', driverId).where('status', '==', 'Completed').get(),
      findActiveTrip(driverId),
      payouts.where('driverId', '==', driverId).get(),
    ]);
    if (!snap.exists) throw fail(401, 'Driver account not found.');
    const trips = done.docs.map((s) => ({ ref: s.id, ...s.data() }))
      .filter((b) => b.earnings && b.completedAt)
      .sort((x, y) => millis(y.completedAt) - millis(x.completedAt));
    // Weeks run Monday to Sunday, South African time.
    const today = dayKey();
    const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
    const monday = dayKey(new Date(Date.parse(`${today}T12:00:00Z`) - weekday * 864e5));
    const since = (day) => trips.filter((b) => !b.notOwed && dayKey(new Date(millis(b.completedAt))) >= day)
      .reduce((sum, b) => sum + cents(b.earnings.driverCredit), 0) / 100;
    res.json(toPlain({
      walletBalance: snap.data().walletBalance || 0,
      today: since(today),
      week: since(monday),
      activeTrip,
      nextPayout: {
        ...nextPayday(),
        amount: trips.filter((b) => isOwed(b) && finishedDay(b) <= nextPayday().cutoff).reduce((sum, b) => sum + cents(b.earnings.driverCredit), 0) / 100,
      },
      payouts: paid.docs.map((s) => ({ id: s.id, ...s.data() })).filter((p) => p.status === 'paid')
        .sort((x, y) => millis(y.paidAt) - millis(x.paidAt)).slice(0, 50)
        .map(({ id, amountCents, paidAt, bankLast4, refs }) => ({ id, amount: amountCents / 100, paidAt, bankLast4, trips: refs.length })),
      trips: trips.slice(0, 100).map((b) => ({
        paid: !!b.payoutId, notOwed: b.notOwed?.reason || null,
        ref: b.ref, completedAt: b.completedAt, pickup: b.pickup || '', dropoff: b.dropoff || '', earnings: b.earnings,
      })),
    }));
  }));

  const TICKET_CATEGORIES = { payment: 'pay or wallet', customer: 'customer', damage: 'damaged or missing goods', vehicle: 'vehicle', app: 'app', other: 'other' };
  const ticketLimit = createLimiter(5, 3600 * 1000);
  app.post('/api/driver/ticket', route(async (req, res) => {
    const b = req.body || {};
    const message = text(b.message, 1000);
    if (!has(TICKET_CATEGORIES, b.category)) throw fail(400, 'Please choose what it is about.');
    if (message.length < 5) throw fail(400, 'Please tell us what happened.');

    let ref = null;
    let trip = null;
    if (b.ref) {
      // Checks that the trip belongs to this driver, by login or by the SMS link
      const bookingRef = await authDriver(req, res);
      if (!bookingRef) return;
      ref = bookingRef.id;
      trip = (await bookingRef.get()).data() || {};
    }
    const driverId = trip ? trip.driverId || null : await requireDriver(req);
    const who = driverId || ref;
    if (ticketLimit.blocked(who)) throw fail(429, 'You have sent several tickets already. Please wait a while.');
    ticketLimit.hit(who);

    const d = driverId ? (await drivers.doc(driverId).get()).data() || {} : {};
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const id = 'T-' + Array.from(crypto.randomBytes(6), (n) => letters[n % 32]).join('');
    await tickets.doc(id).create({
      driverId, ref, message, category: b.category, status: 'open', createdAt: Timestamp.now(),
      driverName: d.name || trip?.driverName || null, driverPhone: d.phone || trip?.driverPhone || null,
    });
    sendSms(process.env.ADMIN_FALLBACK_PHONE || '0658177124',
      `KP-Logistics: Ticket ${id} from ${d.name || 'a driver'} about ${TICKET_CATEGORIES[b.category]}. See kplogistics.online/admin.html`, null, 'ticket')
      .catch((e) => console.error('[Ticket] SMS failed:', e.message));
    res.json({ id });
  }));

  app.get('/api/driver/tickets', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const snap = await tickets.where('driverId', '==', driverId).get();
    const list = snap.docs.map((s) => ({ id: s.id, ...s.data() }))
      .sort((x, y) => millis(y.createdAt) - millis(x.createdAt)).slice(0, 50)
      .map(({ id, ref, category, message, status, reply = null, createdAt }) => ({ id, ref, category, message, status, reply, createdAt }));
    res.json(toPlain({ tickets: list }));
  }));

  // The app gives us the address of this phone, so a new trip can ring it. No token means: stop ringing this phone.
  app.post('/api/driver/push-token', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const token = String(req.body?.token || '');
    if (token && !/^[\w:.-]{20,1000}$/.test(token)) throw fail(400, 'Bad request');
    if (token) {
      // If someone else used this phone before, their trips must not ring here
      const others = await secrets.where('pushToken', '==', token).get();
      await Promise.all(others.docs.filter((s) => s.id !== driverId).map((s) => s.ref.update({ pushToken: FieldValue.delete() })));
    }
    await secrets.doc(driverId).set({ pushToken: token || FieldValue.delete() }, { merge: true });
    res.json({ ok: true });
  }));

  app.post('/api/driver/push-test', route(async (req, res) => {
    const driverId = await requireDriver(req);
    if (alertTests.blocked(driverId)) throw fail(429, 'Please wait a few minutes before you test again.');
    alertTests.hit(driverId);
    await new Promise((r) => setTimeout(r, 4000)); // time to lock the phone
    if (!(await alertDriver(driverId, { type: 'test' }))) throw fail(409, 'We could not reach this phone. Close the app, open it and try again.');
    res.json({ ok: true });
  }));

  app.post('/api/driver/status', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const online = req.body?.online === true;
    const lat = req.body?.lat;
    const lng = req.body?.lng;
    if (online && !(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) {
      throw fail(400, 'Please allow location access to go online.');
    }
    if (await findActiveTrip(driverId)) throw fail(409, 'Please finish your current trip first.');
    const open = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      if (online && whyNotReady(d)) throw fail(403, whyNotReady(d));
      tx.update(drivers.doc(driverId), online
        ? { status: 'online', lat, lng, lastPing: Timestamp.now() }
        : { status: 'offline' });
      return d.offer;
    });
    // Going offline while a trip is offered means no
    if (!online && offers.isLive(open)) await offers.answer(driverId, open.ref, false).catch(() => {});
    res.json({ ok: true });
  }));

  app.post('/api/driver/profile', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const b = req.body || {};
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      const patch = {};
      if (b.vehiclePlate !== undefined) {
        patch.vehiclePlate = text(b.vehiclePlate, 15).toUpperCase();
        if (!patch.vehiclePlate) throw fail(400, 'Please enter your vehicle plate.');
        if (d.application) throw fail(400, 'Please change your number plate in your checklist, under Vehicle.');
      }
      if (b.bankingDetails !== undefined) {
        const k = b.bankingDetails || {};
        const bank = {
          bankName: text(k.bankName, 40), accountHolder: text(k.accountHolder, 80), accountNumber: text(k.accountNumber, 20).replace(/\s/g, ''),
          branchCode: text(k.branchCode, 20), accountType: text(k.accountType, 20),
        };
        if (Object.values(bank).some((v) => !v)) throw fail(400, 'Please fill in all your banking details.');
        if (!/^\d{6,16}$/.test(bank.accountNumber)) throw fail(400, 'Please check your account number.');
        const changed = Object.keys(bank).some((key) => bank[key] !== d.bankingDetails?.[key]);
        patch.bankingDetails = bank;
        // New bank details must be checked again before money goes there.
        if (changed) patch.bankVerified = false;
        if (d.status !== 'busy' && !d.application) patch.status = 'Profile Completed - Pending Review';
      }
      if (!Object.keys(patch).length) throw fail(400, 'Nothing to save.');
      tx.update(drivers.doc(driverId), patch);
    });
    res.json({ ok: true });
  }));

  function detectType(buf) {
    if (buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ['image/jpeg', 'jpg'];
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ['image/png', 'png'];
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
    if (buf.toString('latin1', 0, 5) === '%PDF-') return ['application/pdf', 'pdf'];
    if (/^ftyp(heic|heix|mif1)$/.test(buf.toString('latin1', 4, 12))) return ['image/heic', 'heic'];
    return null;
  }

  // Check the login before reading the file, so strangers cannot send large uploads.
  const driverOnly = async (req, res, next) => {
    try { req.driverId = await requireDriver(req); next(); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  };
  // The walk-around video goes straight to storage, so a large file never fills the server's memory.
  const videoLimit = createLimiter(12, 3600 * 1000);
  const MAX_VIDEO = 60 * 1024 * 1024;
  function detectVideo(buf) {
    if (buf.toString('latin1', 4, 8) === 'ftyp' && !/^(heic|heix|mif1|avif)$/.test(buf.toString('latin1', 8, 12))) return buf.toString('latin1', 8, 12) === 'qt  ' ? ['video/quicktime', 'mov'] : ['video/mp4', 'mp4'];
    if (buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return ['video/webm', 'webm'];
    return null;
  }
  app.post('/api/driver/upload-video/:kind', driverOnly, route(async (req, res) => {
    const { driverId } = req;
    const { kind } = req.params;
    if (!['vvideo', 'rvideo'].includes(kind)) throw fail(400, 'Unknown file type.');
    if (Number(req.headers['content-length']) > MAX_VIDEO) throw fail(413, 'That video is too large. Please keep it under 45 seconds.');
    if (videoLimit.blocked(driverId)) throw fail(429, 'Too many videos. Please try again in an hour.');
    videoLimit.hit(driverId);
    const ref = drivers.doc(driverId);
    const before = (await ref.get()).data();
    if (!before?.application) throw fail(400, 'Your account does not use this checklist.');
    if (before.application.rejectedAt) throw fail(403, 'This application is closed.');
    if (kind === 'rvideo' && !vehicleCheck(before)?.open) throw fail(409, 'Your next vehicle check is not open yet.');

    const input = req.iterator({ destroyOnReturn: false });
    let head = Buffer.alloc(0);
    while (head.length < 12) {
      const { value, done } = await input.next();
      if (done) break;
      head = Buffer.concat([head, value]);
    }
    const type = detectVideo(head);
    if (!type) throw fail(400, 'That is not a video. Please record it again.');
    const path = `drivers/${driverId}/${kind}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${type[1]}`;
    const bucket = admin.storage().bucket(storageBucket);
    let size = 0;
    async function* chunks() {
      size = head.length;
      yield head;
      for (;;) {
        const { value, done } = await input.next();
        if (done) return;
        size += value.length;
        if (size > MAX_VIDEO) throw fail(413, 'That video is too large. Please keep it under 45 seconds.');
        yield value;
      }
    }
    await pipeline(chunks(), bucket.file(path).createWriteStream({ resumable: false, metadata: { contentType: type[0] } }));

    const old = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      const patch = { [`files.${kind}`]: path };
      if (kind === 'vvideo' && ['sent', 'ok'].includes(taskStatus(d, 'vehicle'))) {
        patch['application.tasks.vehicle'] = { status: 'todo' };
        if (d.status === 'online') patch.status = 'offline';
      }
      tx.update(ref, patch);
      return d.files?.[kind];
    });
    if (old) bucket.file(old).delete().catch(() => {});
    res.json({ ok: true });
  }));

  // The 3-month check: only a new video. The driver keeps driving while we look at it.
  // The yearly roadworthy report for older vehicles
  app.post('/api/driver/roadworthy-check', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const { roadworthyStation: station, roadworthyDate: date } = readTask('roadworthy', req.body);
    const ref = drivers.doc(driverId);
    const view = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      if (!testCheck(d)?.open) throw fail(409, 'Your yearly roadworthy report is not due yet.');
      if (!d.files?.rroadworthy) throw fail(400, 'Please add the new report first.');
      if (date <= d.roadworthyDate) throw fail(400, 'That is the date of your last test. We need a new one.');
      const retest = { status: 'sent', station, date, sentAt: Timestamp.now() };
      tx.update(ref, { 'application.retest': retest });
      return applicationView({ ...d, application: { ...d.application, retest } });
    });
    res.json(view);
  }));

  app.post('/api/driver/vehicle-check', route(async (req, res) => {
    const driverId = await requireDriver(req);
    const ref = drivers.doc(driverId);
    const view = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      const d = snap.data();
      if (!vehicleCheck(d)?.open) throw fail(409, 'Your next vehicle check is not open yet.');
      if (!d.files?.rvideo) throw fail(400, 'Please record the video first.');
      if (req.body?.meetsStandard !== true) throw fail(400, 'Please confirm that your vehicle still meets the list.');
      const recheck = { status: 'sent', sentAt: Timestamp.now() };
      tx.update(ref, { 'application.recheck': recheck });
      return applicationView({ ...d, application: { ...d.application, recheck } });
    });
    res.json(view);
  }));

  app.post('/api/driver/upload/:kind', driverOnly, express.raw({ type: () => true, limit: '10mb' }), route(async (req, res) => {
    const { driverId } = req;
    const { kind } = req.params;
    const isPhoto = has(PHOTO_KINDS, kind);
    if (!isPhoto && !DOCUMENT_KINDS.includes(kind)) throw fail(400, 'Unknown file type.');
    const type = Buffer.isBuffer(req.body) ? detectType(req.body) : null;
    if (!type || (isPhoto && type[0] === 'application/pdf')) throw fail(400, isPhoto ? 'Please upload a photo.' : 'Please upload a photo or PDF.');

    const before = await drivers.doc(driverId).get();
    if (before.exists && before.data().application?.rejectedAt) throw fail(403, 'This application is closed.');
    if (kind === 'rroadworthy' && !testCheck(before.data() || {})?.open) throw fail(409, 'Your yearly roadworthy report is not due yet.');

    const bucket = admin.storage().bucket(storageBucket);
    const path = `drivers/${driverId}/${kind}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${type[1]}`;
    const metadata = { contentType: type[0] };
    const patch = {};
    if (isPhoto) {
      const token = crypto.randomUUID();
      metadata.metadata = { firebaseStorageDownloadTokens: token };
      patch[PHOTO_KINDS[kind]] = `https://firebasestorage.googleapis.com/v0/b/${storageBucket}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
    } else {
      patch[`files.${kind}`] = kind === 'vehicle360' ? FieldValue.arrayUnion(path) : path;
      patch[`${kind}Submitted`] = true;
    }
    await bucket.file(path).save(req.body, { resumable: false, metadata });
    // A new file on something we already have means it must be sent, and checked, again.
    const task = TASK_OF_FILE[kind];
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(401, 'Driver account not found.');
      if (task && ['sent', 'ok'].includes(taskStatus(snap.data(), task))) {
        patch[`application.tasks.${task}`] = { status: 'todo' };
        if (snap.data().status === 'online') patch.status = 'offline';
      }
      if (kind === 'rroadworthy') patch['application.retest'] = null;
      if (kind === 'bank' && snap.data().application) patch.bankVerified = false;
      tx.update(drivers.doc(driverId), patch);
    });
    res.json({ ok: true, ...(isPhoto ? { url: patch[PHOTO_KINDS[kind]] } : {}) });
  }));

  app.post('/api/driver/trip', route(async (req, res) => {
    const bookingRef = await authDriver(req, res);
    if (!bookingRef) return;
    const snap = await bookingRef.get();
    if (!snap.exists) throw fail(404, 'Booking not found');
    res.json({ trip: { ...tripView(snap.data()), earn: driverShare(snap.data()), helperRand: snap.data().helperRand || 0 } });
  }));

  // Google's key for the directions in the Android app. It works only in our app, and Google counts what it uses.
  app.post('/api/driver/directions-key', route(async (req, res) => {
    const bookingRef = await authDriver(req, res);
    if (!bookingRef) return;
    if (!ACTIVE_TRIP.includes((await bookingRef.get()).data()?.status)) throw fail(409, 'This trip is not active.');
    res.json({ key: process.env.GOOGLE_NAVIGATION_KEY || null });
  }));

  // ── Customer booking and tracking ──────────────────────────
  const bookingLimit = createLimiter(15, 3600 * 1000);

  async function getRoute(pickup, dropoff) {
    const key = process.env.GOOGLE_MAPS_SERVER_KEY;
    if (!key) {
      console.error('[Fare] GOOGLE_MAPS_SERVER_KEY is not set, so trips cannot be priced');
      throw fail(503, 'Online booking is unavailable right now. Please contact us on WhatsApp.');
    }
    let data = {};
    let ok = false;
    try {
      const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': 'routes.distanceMeters,routes.legs.startLocation,routes.legs.endLocation',
        },
        body: JSON.stringify({ origin: { address: pickup }, destination: { address: dropoff }, travelMode: 'DRIVE', regionCode: 'za' }),
        signal: AbortSignal.timeout(10000),
      });
      data = await r.json();
      ok = r.ok;
      if (!ok) console.error('[Fare] Google Routes error:', r.status, data.error?.message);
    } catch (e) {
      console.error('[Fare] Google Routes request failed:', e.message);
    }
    if (!ok) throw fail(502, 'We could not price this trip right now. Please try again in a minute.');
    const found = data.routes?.[0];
    if (!found) throw fail(422, 'We could not find a driving route between those addresses. Please check them.');
    const leg = found.legs?.[0] || {};
    const point = (loc) => ({ lat: loc?.latLng?.latitude ?? null, lng: loc?.latLng?.longitude ?? null });
    // Google leaves the distance out when it is zero.
    return { distanceKm: (found.distanceMeters || 0) / 1000, start: point(leg.startLocation), end: point(leg.endLocation) };
  }

  function newBookingRef() {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return 'KP_PAY_' + Array.from(crypto.randomBytes(14), (n) => letters[n % 32]).join('');
  }

  // Used when the browser cannot work out the distance itself.
  const distanceLimit = createLimiter(30, 3600 * 1000);
  app.post('/api/distance', route(async (req, res) => {
    const ip = clientIp(req);
    if (distanceLimit.blocked(ip)) throw fail(429, 'Too many price checks. Please try again later.');
    const pickup = text(req.body?.pickup, 250);
    const dropoff = text(req.body?.dropoff, 250);
    if (!pickup || !dropoff) throw fail(400, 'Please enter both addresses.');
    distanceLimit.hit(ip);
    res.json({ distanceKm: (await getRoute(pickup, dropoff)).distanceKm });
  }));

  app.get('/api/fare-config', route(async (req, res) => { res.json(fareConfig()); }));

  app.post('/api/bookings', route(async (req, res) => {
    const user = await requireCustomer(req);
    if (bookingLimit.blocked(user.uid)) throw fail(429, 'Too many bookings in the last hour. Please contact us on WhatsApp.');

    const b = req.body || {};
    const pickup = text(b.pickup, 250);
    const dropoff = text(b.dropoff, 250);
    const phone = cleanPhone(b.phone);
    const assistantCount = Number(b.assistantCount || 0);
    if (!pickup || !dropoff) throw fail(400, 'Please enter both addresses.');
    if (!phone) throw fail(400, 'Please enter a valid South African mobile number.');
    if (!ZONES.includes(b.zone)) throw fail(400, 'Please choose a zone.');
    if (!has(BASE_PRICES, b.vehicleType)) throw fail(400, 'Please choose a vehicle.');
    if (!has(WEIGHT_PREMIUMS, b.weightCategory)) throw fail(400, 'Please choose a load weight.');
    if (!Number.isInteger(assistantCount) || assistantCount < 0 || assistantCount > MAX_HELPERS) throw fail(400, 'Please choose 0 to 10 helpers.');
    bookingLimit.hit(user.uid);

    const trip = await getRoute(pickup, dropoff);
    const { fareRand, helperRand } = calcBookingFare({ vehicleType: b.vehicleType, weightCategory: b.weightCategory, assistantCount, distanceKm: trip.distanceKm });
    if (fareRand < MIN_FARE_RAND || fareRand > MAX_FARE_RAND) throw fail(422, 'This trip needs a custom quote. Please contact us on WhatsApp.');

    const ref = newBookingRef();
    await bookings.doc(ref).create({
      pickup, dropoff, zone: b.zone, vehicleType: b.vehicleType, weightCategory: b.weightCategory, assistantCount,
      phone: '0' + phone.slice(2),
      clientEmail: user.email,
      clientName: user.name || 'Client',
      clientUid: user.uid,
      clientRating: 5.0,
      estimatedDistanceKm: `${trip.distanceKm.toFixed(1)} km`,
      estimatedFare: `R ${fareRand}.00`,
      fareCents: fareRand * 100,
      helperRand,
      fuelBothWays: true,
      paymentReference: ref,
      status: 'Pending Payment',
      pickupLat: trip.start.lat, pickupLng: trip.start.lng,
      dropoffLat: trip.end.lat, dropoffLng: trip.end.lng,
      createdAt: Timestamp.now(),
    });

    const r = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: fareRand * 100,
        currency: 'ZAR',
        successUrl: `https://kplogistics.online/?payment=success&ref=${ref}`,
        cancelUrl: 'https://kplogistics.online/?payment=cancelled',
        failureUrl: 'https://kplogistics.online/?payment=failed',
        metadata: { bookingRef: ref },
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.redirectUrl) {
      console.error('Yoco checkout creation failed:', r.status, data);
      throw fail(502, 'We could not open the payment page. Please try again.');
    }
    res.json({ ref, fareRand, redirectUrl: data.redirectUrl });
  }));

  // Only wrong references count, so real customers are never slowed down.
  const trackMisses = createLimiter(30, 10 * 60 * 1000);
  app.get('/api/track/:ref', route(async (req, res) => {
    const ip = clientIp(req);
    if (trackMisses.blocked(ip)) throw fail(429, 'Too many wrong references. Please try again later.');
    const { ref } = req.params;
    const snap = isValidRef(ref) ? await bookings.doc(ref).get() : null;
    if (!snap || !snap.exists) {
      trackMisses.hit(ip);
      throw fail(404, 'Booking not found');
    }
    res.json({ booking: trackView(snap.data()) });
  }));

  // ── Admin dashboard ────────────────────────────────────────
  app.get('/api/admin/overview', route(async (req, res) => {
    await requireAdmin(req);
    const [b, d, t] = await Promise.all([
      bookings.orderBy('createdAt', 'desc').limit(200).get(),
      drivers.limit(500).get(), // no orderBy: that would leave out drivers without a join date
      tickets.orderBy('createdAt', 'desc').limit(200).get(),
    ]);
    res.json({
      bookings: b.docs.map((s) => ({ id: s.id, ...toPlain(s.data()) })),
      drivers: d.docs.sort((x, y) => millis(y.data().createdAt) - millis(x.data().createdAt)).map((s) => adminDriverView(s.id, s.data())),
      tickets: t.docs.map((s) => ({ id: s.id, ...toPlain(s.data()) })),
      oldPins: d.docs.filter((s) => s.data().pin !== undefined).length,
    });
  }));

  // Clears PINs saved the old way. Those drivers set a new one by SMS at their next login.
  app.post('/api/admin/clear-old-pins', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { count } = await securePins(db, { apply: true });
    console.log(`[Admin] ${by.email} cleared ${count} old PINs`);
    res.json({ count });
  }));

  const validDriverId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''));

  // ── Paying drivers ─────────────────────────────────────────
  // This only keeps the record. The money itself is sent from the bank.
  app.get('/api/admin/payouts', route(async (req, res) => {
    await requireAdmin(req);
    const [done, all, history] = await Promise.all([
      bookings.where('status', '==', 'Completed').get(),
      drivers.get(),
      payouts.orderBy('paidAt', 'desc').limit(50).get(),
    ]);
    const until = payableUntil();
    const people = new Map(all.docs.map((s) => [s.id, s.data()]));
    const byDriver = new Map();
    done.docs.forEach((s) => {
      const b = s.data();
      if (!isOwed(b)) return;
      if (!byDriver.has(b.driverId)) byDriver.set(b.driverId, { due: [], later: [] });
      const trip = { ref: s.id, day: finishedDay(b), dropoff: b.dropoff || '', amountCents: cents(b.earnings.driverCredit) };
      byDriver.get(b.driverId)[trip.day <= until ? 'due' : 'later'].push(trip);
    });
    const total = (list) => list.reduce((sum, t) => sum + t.amountCents, 0);
    const list = [...byDriver].map(([driverId, { due, later }]) => {
      const d = people.get(driverId) || {};
      const k = d.bankingDetails || {};
      return {
        driverId, name: d.name || null, phone: d.phone || null, bankVerified: !!d.bankVerified,
        bank: { bankName: k.bankName || d.bankName || '', accountHolder: k.accountHolder || '', accountNumber: String(k.accountNumber || d.bankAccount || ''), branchCode: k.branchCode || '', accountType: k.accountType || '' },
        due, later, dueCents: total(due), laterCents: total(later), walletCents: cents(d.walletBalance),
      };
    }).sort((x, y) => y.dueCents - x.dueCents);
    res.json(toPlain({ until, ...nextPayday(), drivers: list, history: history.docs.map((s) => ({ id: s.id, ...s.data() })) }));
  }));

  // Record that these exact trips were paid. Refuses anything that changed since the list was loaded.
  app.post('/api/admin/payouts/paid', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId, refs, amountCents } = req.body || {};
    if (!validDriverId(driverId) || !Array.isArray(refs) || !refs.length || refs.length > 200 || new Set(refs).size !== refs.length || !refs.every(isValidRef)) throw fail(400, 'Bad request');
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const id = 'P-' + Array.from(crypto.randomBytes(6), (n) => letters[n % 32]).join('');
    const driver = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      const trips = [];
      for (const ref of refs) trips.push(await tx.get(bookings.doc(ref)));
      if (!d.bankVerified) throw fail(409, 'Approve this driver\'s bank details first.');
      if (trips.some((t) => !t.exists || t.data().driverId !== driverId || !isOwed(t.data()))) throw fail(409, 'One of these trips was already paid or changed. Reload the page.');
      const sum = trips.reduce((n, t) => n + cents(t.data().earnings.driverCredit), 0);
      if (sum !== amountCents) throw fail(409, 'The amount has changed. Reload the page.');
      if (sum > cents(d.walletBalance)) throw fail(409, `This driver's wallet is only R${(cents(d.walletBalance) / 100).toFixed(2)}. Check the trips before you pay.`);
      const account = String(d.bankingDetails?.accountNumber || d.bankAccount || '');
      tx.set(payouts.doc(id), {
        driverId, driverName: d.name || null, refs, amountCents: sum, status: 'paid', paidAt: Timestamp.now(), paidBy: by.email,
        bankName: d.bankingDetails?.bankName || d.bankName || null, bankLast4: account.slice(-4),
      });
      trips.forEach((t) => tx.update(bookings.doc(t.id), { payoutId: id }));
      tx.update(drivers.doc(driverId), { walletBalance: (cents(d.walletBalance) - sum) / 100 });
      return { phone: d.phone, last4: account.slice(-4) };
    });
    if (driver.phone) {
      sendSms(driver.phone, `KP-Logistics: We paid R${(amountCents / 100).toFixed(2)} to your account ending ${driver.last4}, for ${refs.length} trip${refs.length === 1 ? '' : 's'}. Ref ${id}. See kplogistics.online/driver-wallet.html`, null, 'payout')
        .catch((e) => console.error('[Payout] SMS failed:', e.message));
    }
    res.json({ id });
  }));

  // Marked as paid by mistake: put the money back in the wallet.
  app.post('/api/admin/payouts/undo', route(async (req, res) => {
    const by = await requireAdmin(req);
    const id = String(req.body?.id || '');
    if (!/^P-[A-Z2-9]{6}$/.test(id)) throw fail(400, 'Bad request');
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(payouts.doc(id));
      if (!snap.exists || snap.data().status !== 'paid') throw fail(409, 'This payout was already undone.');
      const p = snap.data();
      const d = await tx.get(drivers.doc(p.driverId));
      if (!d.exists) throw fail(404, 'Driver not found.');
      tx.update(payouts.doc(id), { status: 'undone', undoneAt: Timestamp.now(), undoneBy: by.email });
      p.refs.forEach((ref) => tx.update(bookings.doc(ref), { payoutId: null }));
      tx.update(drivers.doc(p.driverId), { walletBalance: (cents(d.data().walletBalance) + p.amountCents) / 100 });
    });
    res.json({ ok: true });
  }));

  // A test or refunded trip: take it off what the driver is owed, and say why.
  app.post('/api/admin/payouts/not-owed', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { ref } = req.body || {};
    const reason = text(req.body?.reason, 200);
    if (!isValidRef(ref) || reason.length < 3) throw fail(400, 'Please give a reason. The driver will see it.');
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(bookings.doc(ref));
      if (!snap.exists || !isOwed(snap.data())) throw fail(409, 'This trip was already paid or removed.');
      const b = snap.data();
      const d = await tx.get(drivers.doc(b.driverId));
      if (!d.exists) throw fail(404, 'Driver not found.');
      const credit = cents(b.earnings.driverCredit);
      const today = dayKey();
      const patch = { walletBalance: (cents(d.data().walletBalance) - credit) / 100 };
      if (d.data().earnedDay === today && finishedDay(b) === today) patch.earnedToday = Math.max(0, cents(d.data().earnedToday) - credit) / 100;
      tx.update(bookings.doc(ref), { notOwed: { reason, by: by.email, at: Timestamp.now() } });
      tx.update(drivers.doc(b.driverId), patch);
    });
    res.json({ ok: true });
  }));

  // Reply to a driver's ticket, close it or open it again.
  app.post('/api/admin/ticket', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { id, status } = req.body || {};
    const reply = text(req.body?.reply, 1000);
    if (!/^T-[A-Z2-9]{6}$/.test(String(id || '')) || !['open', 'closed'].includes(status)) throw fail(400, 'Bad request');
    const snap = await tickets.doc(id).get();
    if (!snap.exists) throw fail(404, 'Ticket not found.');
    const t = snap.data();
    const patch = { status, updatedAt: Timestamp.now(), updatedBy: by.email };
    if (reply && reply !== t.reply) patch.reply = reply;
    await tickets.doc(id).update(patch);
    if (patch.reply && t.driverPhone) {
      sendSms(t.driverPhone, `KP-Logistics: We replied to your ticket ${id}. Read it at kplogistics.online/driver-wallet.html#help`, null, 'ticket')
        .catch((e) => console.error('[Ticket] SMS failed:', e.message));
    }
    res.json({ ticket: { id, ...toPlain({ ...t, ...patch }) } });
  }));

  // Check one item of a new driver's application. The driver can take trips once every item is approved.
  app.post('/api/admin/application', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId, task, decision } = req.body || {};
    const note = text(req.body?.note, 200);
    if (!validDriverId(driverId) || !has(TASKS, task) || !['ok', 'redo', 'unsuitable'].includes(decision) || (decision === 'unsuitable' && task !== 'vehicle')) throw fail(400, 'Bad request');
    if (decision !== 'ok' && note.length < 3) throw fail(400, 'Please tell the driver what to fix.');
    const counter = db.collection('counters').doc('drivers');
    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      const count = await tx.get(counter);
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      if (!d.application || d.application.rejectedAt) throw fail(400, 'This driver has no open application.');
      const was = taskStatus(d, task);
      if (was !== 'sent' && !(was === 'ok' && decision !== 'ok')) throw fail(409, 'The driver has not sent this yet, or changed it. Reload the page.');
      const entry = { ...d.application.tasks[task], status: decision === 'ok' ? 'ok' : 'redo', note: decision === 'ok' ? null : decision === 'redo' ? note : `This vehicle does not meet our standard. ${note} You can send us a different vehicle.`, checkedAt: Timestamp.now(), checkedBy: by.email };
      const next = { ...d, application: { ...d.application, tasks: { ...d.application.tasks, [task]: entry } } };
      const patch = { [`application.tasks.${task}`]: entry };
      if (task === 'vehicle' && decision === 'ok') {
        patch.vehicleCheckDue = next.vehicleCheckDue = addDays(dayKey(), RECHECK_DAYS);
        patch.vehicleComplaints = next.vehicleComplaints = [];
        patch['application.recheck'] = next.application.recheck = null;
      }
      if (task === 'roadworthy' && decision === 'ok') patch['application.retest'] = next.application.retest = null;
      if (decision === 'unsuitable') {
        // A different vehicle needs new pictures, so the old ones no longer count
        next.files = { ...d.files };
        for (const kind of Object.keys(TASK_OF_FILE).filter((k) => TASK_OF_FILE[k] === 'vehicle' && d.files?.[k])) {
          patch[`files.${kind}`] = FieldValue.delete();
          delete next.files[kind];
        }
        // The roadworthy report was for the old vehicle
        if (['sent', 'ok'].includes(taskStatus(d, 'roadworthy'))) {
          patch['application.tasks.roadworthy'] = next.application.tasks.roadworthy = { status: 'redo', note: 'Please send the report for your different vehicle.', checkedAt: Timestamp.now(), checkedBy: by.email };
        }
      }
      const approved = allApproved(next);
      const first = approved && !d.application.firstApprovedAt;
      if (first) {
        const number = ((count.exists && count.data().approved) || 0) + 1;
        patch['application.firstApprovedAt'] = next.application.firstApprovedAt = Timestamp.now();
        if (number <= FOUNDING_DRIVERS) patch['application.foundingNumber'] = next.application.foundingNumber = number;
        tx.set(counter, { approved: number });
      }
      if (!approved && d.status === 'online') next.status = patch.status = 'offline';
      tx.update(drivers.doc(driverId), patch);
      return { next, first };
    });
    const link = 'kplogistics.online/driver-checklist.html';
    const sms = decision === 'unsuitable' ? `KP-Logistics: Sorry, this vehicle does not meet our standard. ${note} You can send us a different one: ${link}`
      : decision === 'redo' ? `KP-Logistics: Please send your ${TASKS[task].label} again. ${note} ${link}`
      : out.first ? `KP-Logistics: You are approved! Add your bank details, then go online for your first trip. ${link}` : null;
    if (sms) sendSms(out.next.phone, sms, null, 'application').catch((e) => console.error('[Application] SMS failed:', e.message));
    res.json({ driver: adminDriverView(driverId, out.next) });
  }));

  // The 3-month vehicle check, and complaints from customers about a vehicle.
  app.post('/api/admin/roadworthy-check', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId, decision } = req.body || {};
    const note = text(req.body?.note, 200);
    if (!validDriverId(driverId) || !['ok', 'redo'].includes(decision)) throw fail(400, 'Bad request');
    if (decision === 'redo' && note.length < 3) throw fail(400, 'Please tell the driver what to fix.');
    const ref = drivers.doc(driverId);
    const next = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      if (testCheck(d)?.status !== 'sent') throw fail(409, 'The driver has not sent a new report yet. Reload the page.');
      const r = d.application.retest;
      const n = { ...d, application: { ...d.application } };
      const patch = {};
      if (decision === 'ok') {
        n.application.retest = null;
        Object.assign(patch, { roadworthyStation: r.station, roadworthyDate: r.date });
        Object.assign(n, patch, { files: { ...d.files, roadworthy: d.files.rroadworthy } });
        delete n.files.rroadworthy;
        patch['files.roadworthy'] = d.files.rroadworthy;
        patch['files.rroadworthy'] = FieldValue.delete();
      } else n.application.retest = { status: 'redo', note, checkedAt: Timestamp.now(), checkedBy: by.email };
      patch['application.retest'] = n.application.retest;
      if (d.status === 'online' && whyNotReady(n)) n.status = patch.status = 'offline';
      tx.update(ref, patch);
      return n;
    });
    if (decision === 'redo') sendSms(next.phone, `KP-Logistics: Please send your yearly roadworthy report again. ${note} kplogistics.online/driver-checklist.html`, null, 'application').catch((e) => console.error('[Roadworthy check] SMS failed:', e.message));
    res.json({ driver: adminDriverView(driverId, next) });
  }));

  // Lets one driver use one vehicle that is over the age limit, before or after they sign up.
  app.post('/api/admin/older-vehicle', route(async (req, res) => {
    const by = await requireAdmin(req);
    const driverId = cleanPhone(req.body?.phone);
    if (!driverId) throw fail(400, 'Please enter a valid South African cellphone number.');
    const name = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) {
        tx.set(olderVehicles.doc(driverId), { by: by.email, at: Timestamp.now() });
        return null;
      }
      if (!snap.data().application) throw fail(400, 'This driver joined before the age limit, so they do not need this.');
      tx.update(drivers.doc(driverId), { olderVehicleAllowed: true });
      return snap.data().name || 'This driver';
    });
    res.json({ name });
  }));

  app.post('/api/admin/vehicle-check', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId, decision } = req.body || {};
    const note = text(req.body?.note, 200);
    if (!validDriverId(driverId) || !['ok', 'redo', 'now', 'noted'].includes(decision)) throw fail(400, 'Bad request');
    if (decision === 'redo' && note.length < 3) throw fail(400, 'Please tell the driver what to fix.');
    const ref = drivers.doc(driverId);
    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      const now = Timestamp.now();
      if (decision === 'noted') {
        tx.update(ref, { vehicleComplaints: [] });
        return { next: { ...d, vehicleComplaints: [] } };
      }
      const check = vehicleCheck(d);
      if (!check) throw fail(409, "This driver's vehicle has not been approved yet.");
      const next = { ...d, application: { ...d.application } };
      const patch = {};
      let sms;
      if (decision === 'now') {
        const due = addDays(dayKey(), 3);
        patch.vehicleCheckDue = next.vehicleCheckDue = due < d.vehicleCheckDue ? due : d.vehicleCheckDue;
        next.application.recheck = null;
        sms = `Please send a new walk-around video of your vehicle by ${next.vehicleCheckDue}.`;
      } else {
        if (check.status !== 'sent') throw fail(409, 'The driver has not sent a new video yet. Reload the page.');
        next.application.recheck = { status: decision, note: decision === 'redo' ? note : null, checkedAt: now, checkedBy: by.email };
        if (decision === 'ok') {
          patch.vehicleCheckDue = next.vehicleCheckDue = addDays(dayKey(), RECHECK_DAYS);
          patch.vehicleComplaints = next.vehicleComplaints = [];
          patch['files.vvideo'] = d.files.rvideo;
          patch['files.rvideo'] = FieldValue.delete();
          next.files = { ...d.files, vvideo: d.files.rvideo };
          delete next.files.rvideo;
        } else sms = `Please fix this on your vehicle, then send a new video: ${note}`;
      }
      patch['application.recheck'] = next.application.recheck;
      if (d.status === 'online' && whyNotReady(next)) next.status = patch.status = 'offline';
      tx.update(ref, patch);
      return { next, sms };
    });
    if (out.sms) sendSms(out.next.phone, `KP-Logistics: ${out.sms} kplogistics.online/driver-checklist.html`, null, 'application').catch((e) => console.error('[Vehicle check] SMS failed:', e.message));
    res.json({ driver: adminDriverView(driverId, out.next) });
  }));

  // Say no to an application. Their documents are then due to be deleted.
  app.post('/api/admin/application/reject', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId } = req.body || {};
    const reason = text(req.body?.reason, 200);
    if (!validDriverId(driverId) || reason.length < 3) throw fail(400, 'Please give a reason. The driver will see it.');
    const next = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      if (!d.application || d.application.rejectedAt) throw fail(400, 'This driver has no open application.');
      if (d.status === 'busy') throw fail(409, 'This driver is on a trip.');
      const deleteBy = Timestamp.fromMillis(Date.now() + KEEP_REJECTED_DAYS * 864e5);
      const patch = { 'application.rejectedAt': Timestamp.now(), 'application.rejectedBy': by.email, 'application.rejectReason': reason, 'application.deleteBy': deleteBy, status: 'offline' };
      tx.update(drivers.doc(driverId), patch);
      return { ...d, status: 'offline', application: { ...d.application, rejectedAt: Timestamp.now(), rejectReason: reason, deleteBy } };
    });
    sendSms(next.phone, `KP-Logistics: We could not approve your driver application. Reason: ${reason}. Questions? support@kplogistics.online`, null, 'application').catch(() => {});
    res.json({ driver: adminDriverView(driverId, next) });
  }));

  // After 10 trips the driver gets their test costs back. This records that it is settled.
  app.post('/api/admin/application/refunded', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId } = req.body || {};
    const snap = validDriverId(driverId) ? await drivers.doc(driverId).get() : null;
    if (!snap?.exists || !snap.data().application) throw fail(404, 'Driver not found.');
    await snap.ref.update({ 'application.testRefundedAt': Timestamp.now(), 'application.testRefundedBy': by.email });
    res.json({ driver: adminDriverView(driverId, (await drivers.doc(driverId).get()).data()) });
  }));

  // Permanently delete the documents and personal details of a rejected applicant.
  app.post('/api/admin/application/delete-documents', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId } = req.body || {};
    if (!validDriverId(driverId) || !/^27\d{9}$/.test(driverId)) throw fail(400, 'Bad request');
    const snap = await drivers.doc(driverId).get();
    if (!snap.exists || !snap.data().application?.rejectedAt) throw fail(409, 'Only the documents of a rejected applicant can be deleted here.');
    await admin.storage().bucket(storageBucket).deleteFiles({ prefix: `drivers/${driverId}/` });
    const gone = ['files', 'photoUrl', 'vehiclePhotoUrl', 'saId', 'licenseExpiry', 'discExpiry', 'roadworthyStation', 'roadworthyDate', 'emergencyName', 'emergencyPhone', 'insurance', 'bankingDetails', 'vehiclePlate', 'vehicleModel'];
    await drivers.doc(driverId).update({
      ...Object.fromEntries(gone.map((k) => [k, FieldValue.delete()])),
      'application.tasks': {}, 'application.documentsDeletedAt': Timestamp.now(), 'application.documentsDeletedBy': by.email,
    });
    res.json({ driver: adminDriverView(driverId, (await drivers.doc(driverId).get()).data()) });
  }));

  // Approve one part of a driver's documents, or take the approval back.
  const CHECKS = { id: 'saIdVerified', license: 'licenseVerified', bank: 'bankVerified' };
  app.post('/api/admin/verify', route(async (req, res) => {
    const by = await requireAdmin(req);
    const { driverId, check, approved } = req.body || {};
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(driverId || '')) || !has(CHECKS, check) || typeof approved !== 'boolean') throw fail(400, 'Bad request');
    const updated = await db.runTransaction(async (tx) => {
      const snap = await tx.get(drivers.doc(driverId));
      if (!snap.exists) throw fail(404, 'Driver not found.');
      const d = snap.data();
      if (check === 'bank' && approved && !d.bankingDetails?.accountNumber && !d.bankAccount) throw fail(400, 'This driver has not added bank details yet.');
      if (d.application && check !== 'bank') throw fail(400, 'Please use the checklist for this driver.');
      const patch = { [CHECKS[check]]: approved, [`${CHECKS[check]}At`]: Timestamp.now(), [`${CHECKS[check]}By`]: by?.email || null };
      const next = { ...d, ...patch };
      if (d.status === 'online' && whyNotReady(next)) next.status = patch.status = 'offline';
      tx.update(drivers.doc(driverId), patch);
      return next;
    });
    res.json({ driver: adminDriverView(driverId, updated) });
  }));

  // A short-lived link to one private document.
  app.get('/api/admin/file', route(async (req, res) => {
    await requireAdmin(req);
    const path = String(req.query.path || '');
    if (!/^drivers\/27\d{9}\/[a-z0-9]+\/[A-Za-z0-9_.]+$/.test(path)) throw fail(400, 'Bad file');
    const [url] = await admin.storage().bucket(storageBucket).file(path).getSignedUrl({ action: 'read', expires: Date.now() + 5 * 60 * 1000 });
    res.json({ url });
  }));

  return { requireDriver };
};
