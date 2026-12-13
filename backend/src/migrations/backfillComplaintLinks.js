/**
 * Fills the links older complaints are missing, only where the answer is certain:
 *  - sessionId: the one academic session whose start..end contains the complaint's created date
 *    (services/workingDays.js loadSessions). No session or two sessions covering the date → listed, left as is.
 *  - staffId (type Staff): the Staff record behind the User who created it (User.refId → Staff). Teacher
 *    self-submissions already carry staffId; anything else is listed, never matched by name.
 *  - caseId: complaints from before case IDs get CMP-xxxxx numbers, oldest first.
 *  - history (step history used by the Complaint Resolution Rate report and the lifespan view): complaints with none
 *    get only the steps their stored dates prove — Created (as Pending) at createdAt, Escalated at escalatedAt, and
 *    the current closed status at resolvedAt. Steps in between were never recorded and are not invented; a closed
 *    complaint with no resolvedAt gets nothing (when it closed is unknown) and is listed.
 *  - studentId (type Student/Parent): never guessed. Listed with name/contact so the office can link each one
 *    through Front Office → Complaints → Edit.
 *
 * Dry run by default (prints what would change); --apply writes. --uri <mongo uri> overrides MONGO_URI.
 *   node src/migrations/backfillComplaintLinks.js
 *   node src/migrations/backfillComplaintLinks.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const mongoose = require('mongoose');

const missing = (key) => ({ $or: [{ [key]: null }, { [key]: { $exists: false } }] });

async function main() {
  const apply = process.argv.includes('--apply');
  const uriIdx = process.argv.indexOf('--uri');
  const uri = uriIdx > -1 ? process.argv[uriIdx + 1] : (process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
  await mongoose.connect(uri);
  const { FrontOfficeComplaint, User, Staff } = require('../models');
  const { loadSessions } = require('../services/workingDays');
  const col = FrontOfficeComplaint.collection;
  console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);
  console.log(`Complaints: ${await col.countDocuments()}`);

  // 1. Session by created date
  const { matching } = await loadSessions();
  const noSession = await col.find(missing('sessionId')).project({ createdAt: 1 }).toArray();
  const sessionOps = [];
  const sessionLeft = [];
  for (const c of noSession) {
    const day = c.createdAt instanceof Date ? c.createdAt.toISOString().slice(0, 10) : '';
    const found = day ? matching(day) : [];
    if (found.length === 1) sessionOps.push({ updateOne: { filter: { _id: c._id }, update: { $set: { sessionId: found[0].id } } } });
    else sessionLeft.push(`${c._id} ${day || 'no date'} (${found.length ? found.map(f => f.name).join(' / ') : 'no session covers it'})`);
  }
  console.log(`No session: ${noSession.length} — linkable ${sessionOps.length}, left ${sessionLeft.length}`);
  sessionLeft.forEach(l => console.log(`  left: ${l}`));

  // 2. Staff complainant via creator's User.refId
  const noStaff = await col.find({ type: 'Staff', ...missing('staffId') }).project({ complainantName: 1, createdBy: 1 }).toArray();
  const users = await User.find({ _id: { $in: noStaff.map(c => c.createdBy).filter(Boolean) } }).select('refId').lean();
  const staffIds = new Set((await Staff.find({ _id: { $in: users.map(u => u.refId).filter(Boolean) } }).select('_id').lean()).map(s => String(s._id)));
  const refOf = new Map(users.filter(u => u.refId && staffIds.has(String(u.refId))).map(u => [String(u._id), u.refId]));
  const staffOps = [];
  const staffLeft = [];
  for (const c of noStaff) {
    const ref = c.createdBy && refOf.get(String(c.createdBy));
    if (ref) staffOps.push({ updateOne: { filter: { _id: c._id }, update: { $set: { staffId: ref } } } });
    else staffLeft.push(`${c._id} "${c.complainantName}"`);
  }
  console.log(`Staff complaints with no staffId: ${noStaff.length} — linkable via creator ${staffOps.length}, manual ${staffLeft.length}`);
  staffLeft.forEach(l => console.log(`  manual: ${l}`));

  // 3. Student/Parent complainants: list only
  const noStudent = await col.find({ type: { $in: ['Student', 'Parent'] }, ...missing('studentId') })
    .project({ type: 1, complainantName: 1, contact: 1, createdAt: 1 }).toArray();
  console.log(`Student/Parent complaints with no studentId (link manually): ${noStudent.length}`);
  noStudent.forEach(c => console.log(`  ${c._id} ${c.type} "${c.complainantName}" ${c.contact || ''} ${c.createdAt ? c.createdAt.toISOString().slice(0, 10) : ''}`));

  // 4. Case IDs: complaints made before case IDs existed get the next numbers, oldest first
  const noCaseId = await col.find({ caseId: { $not: { $type: 'string' } } }).sort({ createdAt: 1, _id: 1 }).project({ _id: 1 }).toArray();
  console.log(`No case ID: ${noCaseId.length} (numbered oldest first from the 'complaintCase' counter)`);

  // 5. Step history seeded from stored dates
  const { complaintStatusLabel, complaintStatusSteps } = require('../models/FrontOffice');
  const noCreated = await col.find({ 'history.action': { $ne: 'Created' } })
    .project({ createdAt: 1, status: 1, resolvedAt: 1, escalatedAt: 1, history: 1 }).toArray();
  const by = { byName: 'Migration (from stored dates)', byId: null };
  const unknown = [];
  const historyOps = [];
  for (const c of noCreated) {
    const steps = complaintStatusSteps(c); // same rebuild the reports use; null = an unrecorded change with no date
    if (!steps) { unknown.push(c); continue; }
    const add = steps.filter(st => st.derived).map(st => (st.created
      ? { at: st.at, action: 'Created', from: '', to: 'Pending', ...by }
      : { at: st.at, action: 'Status', from: st.from, to: st.to, ...by }));
    if (c.escalatedAt && !(c.history || []).some(h => h.action === 'Escalation')) {
      add.push({ at: c.escalatedAt, action: 'Escalation', from: 'Normal handling', to: 'Escalated', ...by });
    }
    const history = [...(c.history || []), ...add].sort((a, b) => new Date(a.at) - new Date(b.at));
    historyOps.push({ updateOne: { filter: { _id: c._id }, update: { $set: { history } } } });
  }
  console.log(`No "Created" step: ${noCreated.length} — completed from stored dates ${historyOps.length}, left ${unknown.length} (status changed before history, date unknown)`);
  unknown.forEach(c => console.log(`  left: ${c._id} ${complaintStatusLabel(c.status)}`));

  if (apply) {
    if (historyOps.length) await col.bulkWrite(historyOps);
    if (sessionOps.length) await col.bulkWrite(sessionOps);
    if (staffOps.length) await col.bulkWrite(staffOps);
    const { Counter } = require('../models');
    const { formatComplaintCaseId } = require('../models/FrontOffice');
    for (const c of noCaseId) {
      await col.updateOne({ _id: c._id }, { $set: { caseId: formatComplaintCaseId(await Counter.next('complaintCase')) } });
    }
    console.log(`Applied: ${sessionOps.length} session link(s), ${staffOps.length} staff link(s), ${noCaseId.length} case ID(s), ${historyOps.length} history seed(s).`);
  } else {
    console.log('Dry run: nothing written. Re-run with --apply to write.');
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
