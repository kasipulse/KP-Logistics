// The one rule for who may take paid trips. Returns null when the driver is ready, or what is missing.
function whyNotReady(d) {
  if (!d.licenseVerified || !d.bankVerified) return 'Your documents must be verified before you can take trips.';
  if (!d.photoUrl || !(d.vehiclePlate || d.plate)) return 'Please complete your profile first (photo and vehicle plate).';
  return null;
}

// South African calendar day, for "earned today".
const dayKey = (date = new Date()) => date.toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });

module.exports = { whyNotReady, dayKey };
