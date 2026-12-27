const { dayKey } = require('./driver');

// Drivers are paid on Fridays for trips finished by the end of Wednesday, South African time.
const noon = (day) => new Date(`${day}T12:00:00Z`);
const addDays = (day, n) => new Date(noon(day).getTime() + n * 864e5).toISOString().slice(0, 10);

// The next payday, which is today when today is Friday, and the last day whose trips it covers.
function nextPayday(today = dayKey()) {
  const friday = addDays(today, (5 - noon(today).getUTCDay() + 7) % 7);
  return { friday, cutoff: addDays(friday, -2) };
}

// The last Wednesday that is completely over: trips up to then can be paid now.
function payableUntil(today = dayKey()) {
  const back = (noon(today).getUTCDay() - 3 + 7) % 7 || 7;
  return addDays(today, -back);
}

const cents = (n) => Math.round((Number(n) || 0) * 100);
const finishedDay = (b) => dayKey(new Date(b.completedAt.toMillis()));
// Finished, added to the wallet, not paid out yet and not cancelled.
const isOwed = (b) => b.status === 'Completed' && !!b.walletCredited && !!b.driverId && !!b.earnings && !!b.completedAt && !b.payoutId && !b.notOwed;

module.exports = { nextPayday, payableUntil, cents, finishedDay, isOwed };
