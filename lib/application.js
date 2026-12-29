// The driver application: what we ask for, and what counts as complete.
const { dayKey } = require('./driver');

const PILOT_VEHICLES = ['bakkie', 'closedbakkie', 'panelvan'];
const PRIVACY_VERSION = '2026-12-29b';
const ROADWORTHY_MAX_DAYS = 60;
const KEEP_REJECTED_DAYS = 90;
const FOUNDING_DRIVERS = 50;

// Vehicle condition: a new walk-around video every 90 days. The driver can send it from 14 days
// before, and keeps driving for up to 7 days after the due date while we are still checking it.
const RECHECK_DAYS = 90;
const RECHECK_OPENS = 14;
const RECHECK_GRACE = 7;
const VEHICLE_SHOTS = ['vvideo', 'vleft', 'vright', 'regcert']; // added on 28 and 29 December 2026

// Vehicle age, counted in calendar years. To change the limit, change MAX_VEHICLE_AGE here and the
// answer to "Is my bakkie good enough?" in driver.html (it is there twice).
const MAX_VEHICLE_AGE = 15;
const YEARLY_TEST_AGE = 11; // from this age we need a new roadworthy report every year
const RETEST_OPENS = 30;
const RETEST_GRACE = 7;

// Files each task needs. 'profile' is the driver's photo; the rest are private documents.
const TASKS = {
  photo: { label: 'profile photo', files: () => ['profile'] },
  id: { label: 'SA ID', files: () => ['id'] },
  license: { label: "driver's licence", files: () => ['license'] },
  vehicle: { label: 'vehicle photos', files: (f) => ['vvideo', 'vfront', 'vback', 'vleft', 'vright', 'vload', 'disc', 'regcert', ...(f.ownsVehicle === false ? ['owner'] : [])] },
  roadworthy: { label: 'roadworthy report', files: () => ['roadworthy'] },
  criminal: { label: 'criminal record check', files: () => [] },
  contact: { label: 'emergency contact and insurance', files: () => [] },
};
const TASK_OF_FILE = { profile: 'photo', id: 'id', license: 'license', vvideo: 'vehicle', vfront: 'vehicle', vback: 'vehicle', vleft: 'vehicle', vright: 'vehicle', vload: 'vehicle', disc: 'vehicle', regcert: 'vehicle', owner: 'vehicle', roadworthy: 'roadworthy' };

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function realDay(v) {
  const s = str(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);

function futureDay(v, what) {
  const day = realDay(v);
  if (!day) throw bad(`Please add the ${what} expiry date.`);
  if (day < dayKey()) throw bad(`That ${what} has expired. Please renew it first.`);
  return day;
}

const thisYear = () => Number(dayKey().slice(0, 4));
const vehicleAge = (d) => (d.vehicleYear ? thisYear() - d.vehicleYear : null);
function readYear(v) {
  const year = /^\d{4}$/.test(String(v ?? '').trim()) ? Number(v) : 0;
  if (year < 1950 || year > thisYear() + 1) throw bad('Please enter the year of the vehicle, for example 2018.');
  return year;
}
const tooOld = (year) => thisYear() - year > MAX_VEHICLE_AGE;
const tooOldError = () => bad(`Sorry, we only accept vehicles from ${thisYear() - MAX_VEHICLE_AGE} or newer. You are welcome to join with a newer vehicle.`);
const samePlate = (a, b) => !!a && !!b && a.replace(/\W/g, '').toUpperCase() === b.replace(/\W/g, '').toUpperCase();
// An older vehicle is fine if an admin allowed it, or if we approved this driver with it before.
function checkVehicleAge(d, { vehicleYear, vehiclePlate }) {
  if (!tooOld(vehicleYear)) return;
  if (d.olderVehicleAllowed === true || samePlate(d.olderVehicleAllowed, vehiclePlate)) return;
  if (d.application?.firstApprovedAt && samePlate(d.vehiclePlate, vehiclePlate)) return;
  throw tooOldError();
}

// Checks the number itself and that the person is 18 or older.
function checkSaId(value) {
  const id = str(value, 20).replace(/\s/g, '');
  if (!/^\d{13}$/.test(id)) throw bad('An SA ID number has 13 digits.');
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    let n = Number(id[12 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  const today = dayKey();
  const yy = Number(id.slice(0, 2));
  const year = yy + (yy > Number(today.slice(2, 4)) ? 1900 : 2000);
  const born = realDay(`${year}-${id.slice(2, 4)}-${id.slice(4, 6)}`);
  if (sum % 10 || !born) throw bad('That ID number is not valid. Please check it.');
  if (`${year + 18}${born.slice(4)}` > today) throw bad('Drivers must be 18 or older.');
  return id;
}

const saMobile = (v) => {
  const p = str(v, 20).replace(/\s/g, '');
  return /^0\d{9}$/.test(p) ? p : null;
};

// Returns the driver fields to save for one task, or throws with what is wrong.
function readTask(task, body) {
  const b = body || {};
  switch (task) {
    case 'photo': return {};
    case 'id': return { saId: checkSaId(b.saId) };
    case 'license': return { licenseExpiry: futureDay(b.licenseExpiry, 'licence') };
    case 'vehicle': {
      const vehiclePlate = str(b.vehiclePlate, 15).toUpperCase();
      const vehicleModel = str(b.vehicleModel, 80);
      if (vehiclePlate.length < 4) throw bad('Please enter your number plate.');
      if (!vehicleModel) throw bad('Please enter the make and model.');
      if (typeof b.ownsVehicle !== 'boolean') throw bad('Please tell us whose vehicle it is.');
      if (b.meetsStandard !== true) throw bad('Please confirm that your vehicle meets the list at the top.');
      return { vehiclePlate, vehicleModel, vehicleYear: readYear(b.vehicleYear), ownsVehicle: b.ownsVehicle, discExpiry: futureDay(b.discExpiry, 'disc') };
    }
    case 'roadworthy': {
      const roadworthyStation = str(b.roadworthyStation, 100);
      const roadworthyDate = realDay(b.roadworthyDate);
      if (b.testedBy !== 'station') throw bad('Sorry, we can only accept a registered testing station.');
      if (!roadworthyStation) throw bad('Please enter the name of the testing station.');
      if (!roadworthyDate) throw bad('Please add the test date.');
      const age = daysBetween(roadworthyDate, dayKey());
      if (age < 0) throw bad('That test date is in the future.');
      if (age > ROADWORTHY_MAX_DAYS) throw bad(`That test is ${age} days old. We need one from the last ${ROADWORTHY_MAX_DAYS} days.`);
      return { roadworthyStation, roadworthyDate };
    }
    case 'criminal':
      if (b.agree !== true) throw bad('We need your permission for this check.');
      return {};
    case 'contact': {
      const emergencyName = str(b.emergencyName, 80);
      const emergencyPhone = saMobile(b.emergencyPhone);
      if (!emergencyName) throw bad('Please add the name of your emergency contact.');
      if (!emergencyPhone) throw bad('Please add a 10-digit phone number for your emergency contact.');
      if (!['business', 'private', 'none'].includes(b.insurance)) throw bad('Please choose an insurance answer.');
      return { emergencyName, emergencyPhone, insurance: b.insurance };
    }
    default: throw bad('Unknown task.');
  }
}

const hasFile = (d, kind) => (kind === 'profile' ? !!d.photoUrl : !!d.files?.[kind]);
const missingFiles = (task, d) => TASKS[task].files(d).filter((kind) => !hasFile(d, kind));
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Drivers who sent their vehicle before we asked for these must add them.
const needsNewShots = (d) => ['sent', 'ok'].includes(d.application?.tasks?.vehicle?.status) && (!d.vehicleYear || VEHICLE_SHOTS.some((k) => !hasFile(d, k)));
const newShotsNote = (d) => (VEHICLE_SHOTS.slice(0, 3).some((k) => !hasFile(d, k)) ? 'We now also need a walk-around video, a photo of each side, the year and the registration certificate.' : 'We now also need the year of your vehicle and its registration certificate.');
const taskStatus = (d, task) => (task === 'vehicle' && needsNewShots(d) ? 'redo' : d.application?.tasks?.[task]?.status || 'todo');

// The 3-month vehicle check. Null until the vehicle has been approved once.
function vehicleCheck(d) {
  const due = d.vehicleCheckDue;
  if (!d.application || !due || taskStatus(d, 'vehicle') !== 'ok') return null;
  const today = dayKey();
  const r = d.application.recheck || {};
  const sent = r.status === 'sent';
  return {
    due, status: sent ? 'sent' : r.status === 'redo' ? 'redo' : 'todo', note: r.status === 'redo' ? r.note : null,
    open: sent || today >= addDays(due, -RECHECK_OPENS), late: today > (sent ? addDays(due, RECHECK_GRACE) : due),
  };
}

// The yearly roadworthy report for older vehicles. Null when it does not apply.
function testCheck(d) {
  if (!d.application || !d.roadworthyDate || vehicleAge(d) === null || vehicleAge(d) < YEARLY_TEST_AGE || taskStatus(d, 'roadworthy') !== 'ok') return null;
  // A vehicle that has just reached this age gets until the end of January
  const due = [addDays(d.roadworthyDate, 365), `${d.vehicleYear + YEARLY_TEST_AGE}-01-31`].sort()[1];
  const today = dayKey();
  const r = d.application.retest || {};
  const sent = r.status === 'sent';
  return {
    due, status: sent ? 'sent' : r.status === 'redo' ? 'redo' : 'todo', note: r.status === 'redo' ? r.note : null,
    ...(sent ? { station: r.station, date: r.date } : {}),
    open: sent || today >= addDays(due, -RETEST_OPENS), late: today > (sent ? addDays(due, RETEST_GRACE) : due),
  };
}
const allApproved = (d) => !!d.application && !d.application.rejectedAt && Object.keys(TASKS).every((t) => taskStatus(d, t) === 'ok');

// What the driver's own checklist page may see.
function applicationView(d) {
  const a = d.application || null;
  const f = d.files || {};
  return {
    name: d.name || '', vehicleType: d.vehicleType || '', newFlow: !!a, approved: allApproved(d), rejected: !!a?.rejectedAt,
    foundingNumber: a?.foundingNumber || null, photoUrl: d.photoUrl || null, bankVerified: !!d.bankVerified,
    bankSent: !!d.bankingDetails?.accountNumber && !!f.bank, bankName: d.bankingDetails?.bankName || '', bankLast4: String(d.bankingDetails?.accountNumber || '').slice(-4),
    tasks: Object.fromEntries(Object.keys(TASKS).map((t) => [t, { status: taskStatus(d, t), note: t === 'vehicle' && needsNewShots(d) ? newShotsNote(d) : a?.tasks?.[t]?.note || null }])),
    vehicleCheck: vehicleCheck(d), testCheck: testCheck(d), vehicleAge: vehicleAge(d), maxVehicleAge: MAX_VEHICLE_AGE, tooOld: !!d.vehicleYear && tooOld(d.vehicleYear),
    files: Object.keys(TASK_OF_FILE).filter((k) => hasFile(d, k)).concat(f.bank ? ['bank'] : [], f.rvideo ? ['rvideo'] : [], f.rroadworthy ? ['rroadworthy'] : []),
    saved: {
      saIdLast4: String(d.saId || '').slice(-4), licenseExpiry: d.licenseExpiry || '', vehiclePlate: d.vehiclePlate || '', vehicleModel: d.vehicleModel || '', vehicleYear: d.vehicleYear || '',
      ownsVehicle: d.ownsVehicle ?? null, discExpiry: d.discExpiry || '', roadworthyStation: d.roadworthyStation || '', roadworthyDate: d.roadworthyDate || '',
      emergencyName: d.emergencyName || '', emergencyPhone: d.emergencyPhone || '', insurance: d.insurance || '',
    },
  };
}

module.exports = { TASKS, TASK_OF_FILE, RECHECK_DAYS, addDays, vehicleCheck, testCheck, readYear, tooOld, tooOldError, checkVehicleAge, PILOT_VEHICLES, PRIVACY_VERSION, KEEP_REJECTED_DAYS, FOUNDING_DRIVERS, readTask, missingFiles, taskStatus, allApproved, applicationView };
