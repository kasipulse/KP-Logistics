// Decides which database fields each audience may see. Anything not listed stays on the server.
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

// Firestore timestamps -> { seconds, nanoseconds }, which the pages already understand.
function toPlain(v) {
  if (v === null || typeof v !== 'object') return v;
  if (typeof v.toMillis === 'function') return { seconds: v.seconds, nanoseconds: v.nanoseconds };
  if (v instanceof Date) return { seconds: Math.floor(v.getTime() / 1000), nanoseconds: 0 };
  if (Array.isArray(v)) return v.map(toPlain);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPlain(x)]));
}

const toMs = (ts) => (ts && typeof ts.toMillis === 'function' ? ts.toMillis() : ts instanceof Date ? ts.getTime() : null);

const FINISHED = ['Completed', 'Cancelled'];
const TRACK_PRIVACY_MS = 7 * 24 * 3600 * 1000;

function trackView(b) {
  const basic = pick(b, ['status', 'createdAt', 'enrouteAt', 'arrivedAt', 'departedPickupAt', 'arrivedDropoffAt', 'completedAt', 'vehicleType', 'estimatedFare']);
  const endedAt = toMs(b.completedAt) || toMs(b.createdAt) || 0;
  // Old links stop showing addresses and driver details a week after the trip.
  if (FINISHED.includes(b.status) && Date.now() - endedAt > TRACK_PRIVACY_MS) return toPlain(basic);
  return toPlain({
    ...basic,
    askVehicle: b.status === 'Completed' && !b.vehicleFeedback && !!b.driverId,
    ...pick(b, ['pickup', 'dropoff', 'pickupLat', 'pickupLng', 'dropoffLat', 'dropoffLng', 'driverName', 'driverPhotoUrl', 'driverPhone',
      'vehiclePlate', 'driverLocation', 'returnRequest', 'extras']),
    ...(b.driverName ? { driverName: firstName(b.driverName) } : {}), // customers see the first name only
  });
}

function tripView(b) {
  const keys = ['status', 'pickup', 'dropoff', 'pickupLat', 'pickupLng', 'dropoffLat', 'dropoffLng', 'vehicleType',
    'weightCategory', 'assistantCount', 'assistantsRequested', 'estimatedDistanceKm', 'estimatedFare', 'driverName',
    'vehiclePlate', 'waitRule', 'waiting', 'arrivedAt', 'arrivedPickupAt', 'arrivedDropoffAt', 'returnRequest', 'extras',
    'earnings', 'hasProof', 'driverLocation'];
  if (!FINISHED.includes(b.status)) keys.push('phone');
  return toPlain(pick(b, keys));
}

const { whyNotReady, dayKey, firstName } = require('./driver');
const { applicationView, vehicleCheck, testCheck } = require('./application');

function driverView(d) {
  return toPlain({
    ...pick(d, ['name', 'photoUrl', 'vehiclePhotoUrl', 'vehicleType', 'vehicleModel', 'vehiclePlate', 'plate', 'zone', 'status',
      'rating', 'totalTrips', 'walletBalance', 'saIdVerified', 'licenseVerified', 'bankVerified', 'lat', 'lng']),
    // Drivers who went online before being verified are not sent trips, so do not tell them they are online
    ...(d.status === 'online' && whyNotReady(d) ? { status: 'offline' } : {}),
    newFlow: !!d.application,
    whyNotReady: whyNotReady(d),
    vehicleCheck: vehicleCheck(d),
    testCheck: testCheck(d),
    foundingNumber: d.application?.foundingNumber || null,
    earnedToday: d.earnedDay === dayKey() ? d.earnedToday || 0 : 0,
    bankName: d.bankName || d.bankingDetails?.bankName || null,
    bankLast4: String(d.bankAccount || d.bankingDetails?.accountNumber || '').slice(-4),
  });
}

function adminDriverView(id, d) {
  const { pin, ...rest } = d;
  return { id, ...toPlain(rest), ready: !whyNotReady(d), whyNotReady: whyNotReady(d), review: d.application ? applicationView(d) : null };
}

module.exports = { trackView, tripView, driverView, adminDriverView, toPlain };
