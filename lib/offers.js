// Offers a paid trip to one driver at a time. The driver accepts or declines before the time is up,
// and then it goes to the next one. When nobody takes it, the office gets an SMS.
const { whyNotReady, firstName } = require('./driver');

const APP_SECONDS = 60;      // the phone rings
const SMS_SECONDS = 180;     // the driver has to see an SMS first
const MISSED_LIMIT = 2;      // offers missed in a row before we put a driver offline

module.exports = function createOffers({ admin, db, sendSms, alertDriver, driverOnBooking, createDriverToken, distanceKm, officePhone }) {
  const { FieldValue, Timestamp } = admin.firestore;
  const bookings = db.collection('bookings');
  const drivers = db.collection('drivers');
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const isLive = (offer) => !!offer && offer.until.toMillis() > Date.now();
  const helpersOf = (b) => b.assistantCount || b.assistantsRequested || 0;

  const timers = new Map();
  function checkLater(ref, until) {
    clearTimeout(timers.get(ref));
    timers.set(ref, setTimeout(() => {
      timers.delete(ref);
      expire(ref).catch((e) => console.error('[Offers] Could not move on:', ref, e.message));
    }, Math.max(0, until - Date.now()) + 1500));
  }

  async function candidates(b) {
    const snap = await drivers
      .where('status', '==', 'online').where('zone', '==', b.zone).where('vehicleType', '==', b.vehicleType).get();
    const far = (d) => (Number.isFinite(d.lat) && Number.isFinite(b.pickupLat) ? distanceKm(d.lat, d.lng, b.pickupLat, b.pickupLng) : 9999);
    return snap.docs
      .filter((s) => !(b.offeredTo || []).includes(s.id) && !isLive(s.data().offer) && !whyNotReady(s.data()))
      .sort((x, y) => far(x.data()) - far(y.data()))
      .map((s) => s.id);
  }

  // Finds the nearest free driver who was not asked yet.
  async function offerNext(ref) {
    const b = (await bookings.doc(ref).get()).data();
    if (!b || b.status !== 'Paid' || isLive(b.offer)) return;
    for (const driverId of await candidates(b)) {
      const hasApp = !!(await db.collection('driverSecrets').doc(driverId).get()).data()?.pushToken;
      const until = Timestamp.fromMillis(Date.now() + (hasApp ? APP_SECONDS : SMS_SECONDS) * 1000);
      const driver = await db.runTransaction(async (tx) => {
        const now = (await tx.get(bookings.doc(ref))).data();
        const d = (await tx.get(drivers.doc(driverId))).data();
        if (now.status !== 'Paid' || isLive(now.offer)) return 'taken';
        if (!d || d.status !== 'online' || isLive(d.offer)) return null;
        tx.update(bookings.doc(ref), { offer: { driverId, until }, offeredTo: FieldValue.arrayUnion(driverId) });
        tx.update(drivers.doc(driverId), { offer: { ref, until } });
        return d;
      });
      if (driver === 'taken') return;
      if (!driver) continue;
      checkLater(ref, until.toMillis());
      console.log(`[Offers] ${ref} offered to ${driverId}`);
      const rang = hasApp && await alertDriver(driverId, {
        type: 'offer', ref, pickup: String(b.pickup || ''), dropoff: String(b.dropoff || ''), seconds: String(APP_SECONDS),
      });
      if (!rang) {
        await sendSms(driver.phone, `KP-Logistics: NEW TRIP. From:${b.pickup} To:${b.dropoff}. Accept or decline within ${hasApp ? 1 : 3} min: kplogistics.online/driver-portal.html`, ref, 'offer');
      }
      return;
    }
    await callOffice(ref);
  }

  async function callOffice(ref) {
    const b = await db.runTransaction(async (tx) => {
      const now = (await tx.get(bookings.doc(ref))).data();
      if (now.status !== 'Paid' || !now.dispatching || isLive(now.offer)) return null;
      tx.update(bookings.doc(ref), { dispatching: false, needsDriver: true, offer: FieldValue.delete() });
      return now;
    });
    if (!b) return;
    const token = await createDriverToken(ref);
    await sendSms(officePhone,
      `${(b.offeredTo || []).length ? 'NO DRIVER ACCEPTED.' : 'NO DRIVER ONLINE.'} Forward this to a driver, who must log in to accept. Ref:${ref}. ` +
      `From:${b.pickup} To:${b.dropoff} (${b.vehicleType}, Helpers:${helpersOf(b)}). Client:${b.phone}. Fare:${b.estimatedFare}. ` +
      `Open: kplogistics.online/driver-update.html?ref=${ref}&t=${token}`, ref, 'driver');
  }

  // The time is up, or this server started again while an offer was open.
  async function expire(ref) {
    const missed = await db.runTransaction(async (tx) => {
      const b = (await tx.get(bookings.doc(ref))).data();
      if (!b || b.status !== 'Paid' || !b.offer || isLive(b.offer)) return null;
      const driverRef = drivers.doc(b.offer.driverId);
      const d = (await tx.get(driverRef)).data();
      tx.update(bookings.doc(ref), { offer: FieldValue.delete() });
      if (!d || d.offer?.ref !== ref) return null;
      const count = (d.missedOffers || 0) + 1;
      const off = count >= MISSED_LIMIT && d.status === 'online';
      tx.update(driverRef, { offer: FieldValue.delete(), missedOffers: off ? 0 : count, ...(off ? { status: 'offline' } : {}) });
      return off ? d : null;
    });
    if (missed) {
      sendSms(missed.phone, `KP-Logistics: You missed ${MISSED_LIMIT} trips, so we put you offline. Go online again when you are ready: kplogistics.online/driver-portal.html`, ref, 'notice').catch(() => {});
    }
    await offerNext(ref);
  }

  async function answer(driverId, ref, accept) {
    const gone = () => fail(409, 'This trip is no longer available.');
    const { b, d } = await db.runTransaction(async (tx) => {
      const booking = (await tx.get(bookings.doc(ref))).data();
      const driver = (await tx.get(drivers.doc(driverId))).data();
      if (!booking || !driver || booking.status !== 'Paid' || booking.offer?.driverId !== driverId || !isLive(booking.offer)) throw gone();
      if (accept && whyNotReady(driver)) throw fail(403, whyNotReady(driver));
      if (accept && driver.status === 'busy') throw fail(409, 'Please finish your current trip first.');
      tx.update(bookings.doc(ref), {
        offer: FieldValue.delete(),
        ...(accept ? { status: 'Assigned', dispatching: false, acceptedAt: Timestamp.now(), ...driverOnBooking(driverId, driver) } : {}),
      });
      tx.update(drivers.doc(driverId), { offer: FieldValue.delete(), missedOffers: 0, ...(accept ? { status: 'busy' } : {}) });
      return { b: booking, d: driver };
    });
    clearTimeout(timers.get(ref));
    timers.delete(ref);
    if (!accept) {
      offerNext(ref).catch((e) => console.error('[Offers] Could not move on:', ref, e.message));
      return;
    }
    (async () => {
      const token = await createDriverToken(ref);
      await sendSms(b.phone, `KP-Logistics: ${firstName(d.name) || 'Your driver'} is assigned to your trip. Track: kplogistics.online/track.html?ref=${ref}`, ref, 'notice');
      await sendSms(d.phone,
        `KP-Logistics: Your trip. From:${b.pickup} To:${b.dropoff} (Helpers:${helpersOf(b)}). Client:${b.phone}. Fare:${b.estimatedFare}. ` +
        `Open: kplogistics.online/driver-update.html?ref=${ref}&t=${token}`, ref, 'driver');
    })().catch((e) => console.error('[Offers] SMS failed:', ref, e.message));
  }

  // Picks up offers that were open when the server stopped, and anything a timer missed.
  async function sweep() {
    const snap = await bookings.where('status', '==', 'Paid').where('dispatching', '==', true).get();
    for (const s of snap.docs) {
      const { offer } = s.data();
      if (isLive(offer)) { if (!timers.has(s.id)) checkLater(s.id, offer.until.toMillis()); } else if (offer) await expire(s.id);
      else await offerNext(s.id);
    }
  }
  function start() {
    const run = () => sweep().catch((e) => console.error('[Offers] Sweep failed:', e.message));
    run();
    setInterval(run, 60 * 1000).unref();
  }

  return { offerNext, answer, expire, sweep, start, isLive };
};
