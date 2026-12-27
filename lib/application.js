// The driver application: what we ask for, and what counts as complete.
const { dayKey } = require('./driver');

const PILOT_VEHICLES = ['bakkie', 'closedbakkie', 'panelvan'];
const PRIVACY_VERSION = '2026-12-27';
const ROADWORTHY_MAX_DAYS = 60;
const KEEP_REJECTED_DAYS = 90;
const FOUNDING_DRIVERS = 50;

// Files each task needs. 'profile' is the driver's photo; the rest are private documents.
const TASKS = {
  photo: { label: 'profile photo', files: () => ['profile'] },
  id: { label: 'SA ID', files: () => ['id'] },
  license: { label: "driver's licence", files: () => ['license'] },
  vehicle: { label: 'vehicle photos', files: (f) => ['vfront', 'vback', 'vload', 'disc', ...(f.ownsVehicle === false ? ['owner'] : [])] },
  roadworthy: { label: 'roadworthy report', files: () => ['roadworthy'] },
  criminal: { label: 'criminal record check', files: () => [] },
  contact: { label: 'emergency contact and insurance', files: () => [] },
};
const TASK_OF_FILE = { profile: 'photo', id: 'id', license: 'license', vfront: 'vehicle', vback: 'vehicle', vload: 'vehicle', disc: 'vehicle', owner: 'vehicle', roadworthy: 'roadworthy' };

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
      return { vehiclePlate, vehicleModel, ownsVehicle: b.ownsVehicle, discExpiry: futureDay(b.discExpiry, 'disc') };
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
const taskStatus = (d, task) => d.application?.tasks?.[task]?.status || 'todo';
const allApproved = (d) => !!d.application && !d.application.rejectedAt && Object.keys(TASKS).every((t) => taskStatus(d, t) === 'ok');

// What the driver's own checklist page may see.
function applicationView(d) {
  const a = d.application || null;
  const f = d.files || {};
  return {
    name: d.name || '', vehicleType: d.vehicleType || '', newFlow: !!a, approved: allApproved(d), rejected: !!a?.rejectedAt,
    foundingNumber: a?.foundingNumber || null, photoUrl: d.photoUrl || null, bankVerified: !!d.bankVerified,
    bankSent: !!d.bankingDetails?.accountNumber && !!f.bank, bankName: d.bankingDetails?.bankName || '', bankLast4: String(d.bankingDetails?.accountNumber || '').slice(-4),
    tasks: Object.fromEntries(Object.keys(TASKS).map((t) => [t, { status: taskStatus(d, t), note: a?.tasks?.[t]?.note || null }])),
    files: Object.keys(TASK_OF_FILE).filter((k) => hasFile(d, k)).concat(f.bank ? ['bank'] : []),
    saved: {
      saIdLast4: String(d.saId || '').slice(-4), licenseExpiry: d.licenseExpiry || '', vehiclePlate: d.vehiclePlate || '', vehicleModel: d.vehicleModel || '',
      ownsVehicle: d.ownsVehicle ?? null, discExpiry: d.discExpiry || '', roadworthyStation: d.roadworthyStation || '', roadworthyDate: d.roadworthyDate || '',
      emergencyName: d.emergencyName || '', emergencyPhone: d.emergencyPhone || '', insurance: d.insurance || '',
    },
  };
}

module.exports = { TASKS, TASK_OF_FILE, PILOT_VEHICLES, PRIVACY_VERSION, KEEP_REJECTED_DAYS, FOUNDING_DRIVERS, readTask, missingFiles, taskStatus, allApproved, applicationView };
