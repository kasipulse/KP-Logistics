// The one rule for who may take paid trips. Returns null when the driver is ready, or what is missing.
function whyNotReady(d) {
  if (d.application) {
    // Drivers who joined through the new sign-up. Bank details are only needed to be paid.
    const { allApproved, vehicleCheck, testCheck } = require('./application');
    if (d.application.rejectedAt) return 'Your application was not approved.';
    if (!allApproved(d)) return 'Please finish your checklist first. We check each item before you can take trips.';
    if ((d.licenseExpiry || '') < dayKey()) return "Your driver's licence has expired. Please send us the new one.";
    if ((d.discExpiry || '') < dayKey()) return 'Your licence disc has expired. Please send us the new one.';
    if (vehicleCheck(d)?.late) return 'Your 3-month vehicle check is due. Please send a new walk-around video.';
    if (testCheck(d)?.late) return 'Your yearly roadworthy report is due. Please send us the new one.';
    return null;
  }
  if (!d.licenseVerified || !d.bankVerified) return 'Your documents must be verified before you can take trips.';
  if (!d.photoUrl || !(d.vehiclePlate || d.plate)) return 'Please complete your profile first (photo and vehicle plate).';
  return null;
}

// South African calendar day, for "earned today".
const dayKey = (date = new Date()) => date.toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });

// Customers only see a driver's first name.
const firstName = (name) => String(name || '').trim().split(/\s+/)[0];

module.exports = { whyNotReady, dayKey, firstName };
