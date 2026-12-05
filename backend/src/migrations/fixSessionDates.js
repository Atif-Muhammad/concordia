/**
 * Fixes academic sessions whose dates overlap the next session.
 *
 * Sessions are taken in start-date order. When a session ends on or after the next session's start, its end date
 * is moved to the day before that start (e.g. 2026 - 2027 ending 2028-06-30 while 2027 - 2028 starts 2027-07-01
 * -> ends 2027-06-30). Start dates are never changed. Overlaps this rule cannot fix (two sessions starting the
 * same day) are reported and left alone.
 *
 * Dry run by default; --apply writes. --uri <mongo uri> overrides MONGO_URI.
 * Only endDate is written (raw driver, so the record's updatedAt keeps its original value).
 *
 *   node src/migrations/fixSessionDates.js            # show what would change
 *   node src/migrations/fixSessionDates.js --apply    # change it
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const day = (d) => new Date(d).toISOString().slice(0, 10);

/** Pure: the end-date changes needed so no two sessions share a day. */
function planSessionDateFixes(sessions) {
  const dated = sessions
    .filter(s => s.startDate && s.endDate)
    .sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
  const changes = [];
  const unfixable = [];
  for (let i = 0; i < dated.length - 1; i += 1) {
    const cur = dated[i];
    const next = dated[i + 1];
    if (day(cur.endDate) < day(next.startDate)) continue;
    if (day(cur.startDate) >= day(next.startDate)) {
      unfixable.push({ session: cur.name, other: next.name, reason: 'both start on the same day' });
      continue;
    }
    const nextStart = new Date(`${day(next.startDate)}T00:00:00.000Z`);
    const newEnd = new Date(nextStart.getTime() - 24 * 60 * 60 * 1000);
    changes.push({ _id: cur._id, name: cur.name, from: cur.endDate, to: newEnd, because: next.name });
    cur.endDate = newEnd;
  }
  return { changes, unfixable };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const col = mongoose.connection.db.collection('academicsessions');
  const sessions = await col.find({}).toArray();
  console.log(`Database: ${mongoose.connection.db.databaseName} — ${sessions.length} session(s)`);
  for (const s of [...sessions].sort((a, b) => new Date(a.startDate || 0) - new Date(b.startDate || 0))) {
    console.log(`  ${s.name.padEnd(20)} ${s.startDate ? day(s.startDate) : '—'} to ${s.endDate ? day(s.endDate) : '—'}${s.isActive ? '  (active)' : ''}`);
  }

  const { changes, unfixable } = planSessionDateFixes(sessions.map(s => ({ ...s })));
  if (changes.length === 0 && unfixable.length === 0) {
    console.log('No overlapping sessions. Nothing to do.');
  }
  for (const c of changes) console.log(`  FIX  ${c.name}: end ${day(c.from)} -> ${day(c.to)} (overlapped ${c.because})`);
  for (const u of unfixable) console.log(`  SKIP ${u.session} / ${u.other}: ${u.reason} — fix by hand`);

  if (apply && changes.length > 0) {
    for (const c of changes) {
      await col.updateOne({ _id: c._id }, { $set: { endDate: c.to } });
    }
    console.log(`Applied ${changes.length} change(s).`);
  } else if (changes.length > 0) {
    console.log('Dry run — nothing written. Run again with --apply to make these changes.');
  }
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { planSessionDateFixes };
