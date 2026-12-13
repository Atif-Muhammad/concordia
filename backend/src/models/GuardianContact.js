const mongoose = require('mongoose');

// One call / message to a student's parent or guardian about low attendance (Low Attendance & Shortage List).
const GUARDIAN_CONTACT_STATUSES = ['CONTACTED', 'NO_RESPONSE', 'RESOLVED'];

const GuardianContactSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
  status: { type: String, enum: GUARDIAN_CONTACT_STATUSES, required: true },
  note: { type: String, default: '' },
  attendancePct: { type: Number, default: null }, // the student's % when the contact was logged
  contactedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  contactedByName: { type: String, default: '' },
}, { timestamps: true });

GuardianContactSchema.index({ studentId: 1, createdAt: -1 });

module.exports = mongoose.model('GuardianContact', GuardianContactSchema);
module.exports.GUARDIAN_CONTACT_STATUSES = GUARDIAN_CONTACT_STATUSES;
