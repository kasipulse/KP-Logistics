// Moves every readable PIN out of the driver records and makes each driver set a new one by SMS.
//   node scripts/secure-driver-pins.js            shows what would change
//   node scripts/secure-driver-pins.js --apply    makes the change
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');

async function securePins(db, { apply }) {
  const { FieldValue } = admin.firestore;
  const snap = await db.collection('drivers').get();
  let count = 0;
  for (const doc of snap.docs) {
    if (doc.data().pin === undefined) continue;
    count += 1;
    if (!apply) continue;
    // Block the old PIN first, so there is never a moment where neither record protects the account.
    await db.collection('driverSecrets').doc(doc.id).set({ resetRequired: true, pinHash: FieldValue.delete() }, { merge: true });
    await doc.ref.update({ pin: FieldValue.delete() });
  }
  return { total: snap.docs.length, count };
}

if (require.main === module) {
  const file = ['/etc/secrets/firebase-service-account.json', path.join(__dirname, '..', 'firebase-service-account.json')].find((f) => fs.existsSync(f));
  if (!file) { console.error('Service account file not found.'); process.exit(1); }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(fs.readFileSync(file, 'utf8'))) });
  const apply = process.argv.includes('--apply');
  securePins(admin.firestore(), { apply }).then(({ total, count }) => {
    console.log(`${total} drivers, ${count} with a readable PIN.`);
    console.log(apply ? 'Done. Those drivers will set a new PIN by SMS at their next login.' : 'Nothing changed. Run again with --apply to make the change.');
  }).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { securePins };
