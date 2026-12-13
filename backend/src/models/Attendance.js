const mongoose = require('mongoose');
const { STAFF_STATUSES } = require('../utils/attendanceStatus');

const AttendanceSchema = new mongoose.Schema({
  role: { type: String, enum: ['STUDENT', 'STAFF'], required: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student' },
  staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  date: { type: String, required: true }, // YYYY-MM-DD
  // Upper case only; meanings in utils/attendanceStatus.js (students use PRESENT / ABSENT / LEAVE / SHORT_LEAVE)
  status: {
    type: String,
    enum: [...STAFF_STATUSES, null],
    default: null
  },
  leaveType: {
    type: String,
    enum: ['CASUAL', 'SICK', 'ANNUAL', null],
    default: null
  },
  checkInTime: { type: String, default: '' },
  checkOutTime: { type: String, default: '' },
  classId: { type: mongoose.Schema.Types.ObjectId, ref: 'Class' },
  sectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Section' },
  subjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject' },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession' },
  notes: { type: String, default: '' },
  markedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  markedByStaffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  markedAt: { type: Date, default: Date.now },
  // Set when an approved leave wrote this day; such a day changes only by cancelling the leave
  leaveId: { type: mongoose.Schema.Types.ObjectId, ref: 'Leave', default: null },
  correctionPending: { type: Boolean, default: false },
  correctionAudit: [{
    previousStatus: { type: String, default: '' },
    newStatus: { type: String, default: '' },
    reason: { type: String, default: '' },
    correctedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    correctedByName: { type: String, default: '' },
    correctedAt: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

AttendanceSchema.index({ studentId: 1, date: 1, role: 1 });
AttendanceSchema.index({ classId: 1, sectionId: 1, date: 1, role: 1 });
AttendanceSchema.index({ leaveId: 1 }, { sparse: true });
// One record per person per day, enforced by the DB so two saves at once cannot both insert.
// Run migrations/dedupeStudentAttendance.js before deploying, or the index build fails.
AttendanceSchema.index({ studentId: 1, date: 1 }, { unique: true, name: 'one_student_record_per_day', partialFilterExpression: { role: 'STUDENT', studentId: { $type: 'objectId' } } });
AttendanceSchema.index({ staffId: 1, date: 1 }, { unique: true, name: 'one_staff_record_per_day', partialFilterExpression: { staffId: { $type: 'objectId' } } });

AttendanceSchema.virtual('id').get(function () {
  return this._id.toHexString();
});
AttendanceSchema.set('toJSON', { virtuals: true });
AttendanceSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('Attendance', AttendanceSchema);
