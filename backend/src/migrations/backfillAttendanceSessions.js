/**
 * Links attendance records that have no sessionId to their academic session: the one session whose start..end
 * contains the record date (services/workingDays.js loadSessions). A record is never linked to a guessed session:
 * a date that no session covers, or that two sessions cover, is listed and left as it is.
 *
 * Why: the reports treat a record with no session as "any session", so once the next session starts those records
 * would be counted in both. New records get their session the same way when they are saved.
 *
 * Also lists student records with no classId (class reports cannot place them); they are not changed.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/backfillAttendanceSessions.js
 *   node src/migrations/backfillAttendanceSessions.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

/** Groups the records by the session their date falls in. */
function planSessions(records, { matching }) {
  const bySession = new Map(); // session id -> { name, ids, roles }
  const uncovered = [];
  const ambiguous = [];
  for (const r of records) {
    const found = matching(r.date);
    if (found.length === 0) { uncovered.push(r); continue; }
    if (found.length > 1) { ambiguous.push({ r, names: found.map(f => f.name) }); continue; }
    const key = String(found[0].id);
    if (!bySession.has(key)) bySession.set(key, { id: found[0].id, name: found[0].name, ids: [], roles: {} });
    const g = bySession.get(key);
    g.ids.push(r._id);
    g.roles[r.role] = (g.roles[r.role] || 0) + 1;
  }
  return { bySession, uncovered, ambiguous };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { Attendance } = require('../models');
  const { loadSessions } = require('../services/workingDays');
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

  const sessions = await loadSessions();
  console.log(`Sessions: ${sessions.ranges.map(r => `${r.name} (${r.from} – ${r.to})`).join(', ') || 'none with dates'}`);
  const records = await Attendance.collection.find({ $or: [{ sessionId: null }, { sessionId: { $exists: false } }] })
    .project({ date: 1, role: 1 }).toArray();
  const { bySession, uncovered, ambiguous } = planSessions(records, sessions);
  const noClass = await Attendance.collection.find({ studentId: { $ne: null }, $or: [{ classId: null }, { classId: { $exists: false } }] })
    .project({ date: 1, studentId: 1 }).toArray();

  console.log(`Records with no session: ${records.length}`);
  for (const g of bySession.values()) console.log(`  link to ${g.name}: ${g.ids.length} (${Object.entries(g.roles).map(([k, n]) => `${k} ${n}`).join(', ')})`);
  if (uncovered.length) console.log(`  no session covers the date (left as they are): ${uncovered.length} — dates ${[...new Set(uncovered.map(r => r.date))].sort().join(', ')}`);
  if (ambiguous.length) console.log(`  more than one session covers the date (left as they are): ${ambiguous.length} — e.g. ${ambiguous[0].r.date}: ${ambiguous[0].names.join(' / ')}`);
  if (noClass.length) {
    console.log(`Student records with no class (listed only): ${noClass.length}`);
    noClass.slice(0, 20).forEach(r => console.log(`  ${r._id} ${r.date} student ${r.studentId}`));
  }

  const total = [...bySession.values()].reduce((n, g) => n + g.ids.length, 0);
  if (!apply || total === 0) {
    console.log(total ? 'Dry run — nothing written. Run again with --apply to make these changes.' : 'Nothing to change.');
    await mongoose.disconnect();
    return;
  }
  for (const g of bySession.values()) {
    const { modifiedCount } = await Attendance.collection.updateMany({ _id: { $in: g.ids } }, { $set: { sessionId: g.id } });
    console.log(`Applied: ${modifiedCount} record(s) linked to ${g.name}.`);
  }
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { planSessions };
