const mongoose = require('mongoose');

// Follow Up Subdocument
const FollowUpSchema = new mongoose.Schema({
  date: { type: Date, required: true },
  slab: { type: String, default: '' },
  remarks: { type: String, default: '' },
  status: {
    type: String,
    enum: ['PENDING', 'COMPLETED', 'CANCELLED'],
    default: 'PENDING'
  }
}, { timestamps: true });

FollowUpSchema.virtual('id').get(function () {
  return this._id.toHexString();
});
FollowUpSchema.set('toJSON', { virtuals: true });
FollowUpSchema.set('toObject', { virtuals: true });

// Inquiry
const InquirySchema = new mongoose.Schema({
  studentName: { type: String, required: true },
  studentCnic: { type: String, default: '' },
  fatherName: { type: String, required: true },
  fatherCnic: { type: String, default: '' },
  contactNumber: { type: String, required: true },
  email: { type: String, default: '' },
  address: { type: String, default: '' },
  programInterest: { type: mongoose.Schema.Types.ObjectId, ref: 'Program' },
  previousInstitute: { type: String, default: '' },
  remarks: [{ text: String, date: { type: Date, default: Date.now } }],
  inquiryType: { type: String, default: '' },
  gender: { type: String, default: '' },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession' },
  prospectusSold: { type: Boolean, default: false },
  prospectusFee: { type: Number, default: 0 },
  prospectusReceipt: { type: String, default: '' },
  followUps: [FollowUpSchema],
  followUpDate: { type: Date },
  followUpSlab: { type: String, default: '' },
  referenceBody: { type: String, default: '' },
  // Reporting extensions — admissions workflow (P2-P6)
  assignedOfficerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff', default: null },
  assignedOfficerName: { type: String, default: '' },
  applicationId: { type: String, default: '' },
  applicationStatus: {
    type: String,
    enum: ['INQUIRY', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', ''],
    default: '',
  },
  appliedAt: { type: Date, default: null },
  missingDocuments: [{
    docKey: { type: String, default: '' },
    label: { type: String, default: '' },
    status: { type: String, enum: ['AWAITING_APPLICANT', 'AWAITING_VERIFICATION', 'COMPLETE'], default: 'AWAITING_APPLICANT' },
    assignedOfficerName: { type: String, default: '' },
    nextAction: { type: String, default: '' },
    flaggedAt: { type: Date, default: Date.now },
  }],
  duplicateOfInquiryId: { type: mongoose.Schema.Types.ObjectId, ref: 'FrontOfficeInquiry', default: null },
  status: {
    type: String,
    enum: ['NEW', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'],
    default: 'NEW'
  }
}, { timestamps: true });

InquirySchema.virtual('id').get(function () {
  return this._id.toHexString();
});
InquirySchema.set('toJSON', { virtuals: true });
InquirySchema.set('toObject', { virtuals: true });

// Visitor
const VisitorSchema = new mongoose.Schema({
  visitorName: { type: String, required: true },
  phoneNumber: { type: String, required: true },
  phone: { type: String },
  ID: { type: String, required: true }, // IDCard
  IDCard: { type: String },
  purpose: { type: String, default: '' },
  persons: { type: Number, default: 1 },
  visitDate: { type: String, default: () => new Date().toISOString().split('T')[0] },
  date: { type: String },
  inTime: { type: String, default: '' },
  outTime: { type: String, default: '' },
  remarks: { type: String, default: '' },
  assignedOfficerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff', default: null },
  assignedOfficerName: { type: String, default: '' },
  interestedProgramId: { type: mongoose.Schema.Types.ObjectId, ref: 'Program', default: null },
  outcome: { type: String, default: '' },
  followUpDate: { type: Date, default: null },
  linkedInquiryId: { type: mongoose.Schema.Types.ObjectId, ref: 'FrontOfficeInquiry', default: null },
}, { timestamps: true });

VisitorSchema.pre('save', function () {
  if (!this.phone && this.phoneNumber) this.phone = this.phoneNumber;
  if (!this.phoneNumber && this.phone) this.phoneNumber = this.phone;
  if (!this.IDCard && this.ID) this.IDCard = this.ID;
  if (!this.ID && this.IDCard) this.ID = this.IDCard;
  if (!this.date && this.visitDate) this.date = this.visitDate;
  if (!this.visitDate && this.date) this.visitDate = this.date;
});

VisitorSchema.virtual('id').get(function () {
  return this._id.toHexString();
});
VisitorSchema.set('toJSON', { virtuals: true });
VisitorSchema.set('toObject', { virtuals: true });

// Complaint
// Categories offered by the complaint forms and the report filters (value is stored, label is shown)
const COMPLAINT_CATEGORIES = [
  { value: 'General', label: 'General Issue' },
  { value: 'Academic', label: 'Academic / Curriculum' },
  { value: 'Maintenance', label: 'Maintenance & Facilities' },
  { value: 'Discipline', label: 'Student Discipline' },
  { value: 'Administrative', label: 'Administrative / HR' },
  { value: 'Technical', label: 'IT / Computer Lab / Equipment' },
  { value: 'Other', label: 'Other' },
];
const formatComplaintCaseId = (seq) => `CMP-${String(seq).padStart(5, '0')}`;
const COMPLAINT_STATUSES = ['Pending', 'In Progress', 'Resolved', 'Rejected', 'Dismissed'];
const COMPLAINT_CLOSED_STATUSES = ['Resolved', 'Rejected', 'Dismissed'];
/** 'In_Progress' / 'pending' / 'resolved' … → one display label */
const complaintStatusLabel = (status) => {
  const key = String(status || 'Pending').replace(/_/g, ' ').trim().toLowerCase();
  return COMPLAINT_STATUSES.find((st) => st.toLowerCase() === key) || String(status);
};

/**
 * A complaint's status over time, oldest first: [{ at, to, from, created, derived }].
 * Built from the recorded Created / Status steps. Complaints saved before step history existed are filled in only
 * with what their stored fields prove: every complaint is created as Pending (at createdAt), and a closed complaint
 * closed at resolvedAt. Returns null when the path cannot be known (an unrecorded status change with no date).
 */
const complaintStatusSteps = (c) => {
  const steps = (c.history || [])
    .filter((h) => h.action === 'Created' || h.action === 'Status')
    .map((h) => ({ at: new Date(h.at), to: complaintStatusLabel(h.to), from: h.from ? complaintStatusLabel(h.from) : '', created: h.action === 'Created', derived: false }))
    .sort((a, b) => a.at - b.at);
  if (!steps.some((st) => st.created)) {
    if (!c.createdAt) return null;
    if (steps[0] && steps[0].from !== 'Pending') return null; // it changed before history was recorded, date unknown
    steps.unshift({ at: new Date(c.createdAt), to: 'Pending', from: '', created: true, derived: true });
  }
  const last = steps[steps.length - 1];
  const current = complaintStatusLabel(c.status);
  if (last.to !== current) {
    // reached its current status without a recorded step: only a close with a resolved date is known
    if (!COMPLAINT_CLOSED_STATUSES.includes(current) || !c.resolvedAt || new Date(c.resolvedAt) < last.at) return null;
    steps.push({ at: new Date(c.resolvedAt), to: current, from: last.to, created: false, derived: true });
  }
  return steps;
};
const ComplaintSchema = new mongoose.Schema({
  caseId: { type: String }, // CMP-00001…, assigned on create from the 'complaintCase' counter
  type: { type: String, default: 'Student' },
  complainantName: { type: String, required: true },
  contact: { type: String, default: '' },
  details: { type: String, required: true },
  subject: { type: String, default: '' },
  category: { type: String, default: 'General' },
  staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' }, // complainant when type is Staff
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', default: null }, // complainant (or their child) when type is Student/Parent
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  status: {
    type: String,
    enum: ['Pending', 'In Progress', 'In_Progress', 'Resolved', 'Dismissed', 'Rejected', 'pending', 'resolved', 'rejected'],
    default: 'Pending'
  },
  assignedToIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Staff' }],
  priority: { type: String, enum: ['Low', 'Medium', 'High', 'Critical'], default: 'Medium' },
  slaDueDate: { type: Date, default: null },
  escalated: { type: Boolean, default: false },
  escalatedAt: { type: Date, default: null },
  actionTaken: { type: String, default: '' },
  complainantNotified: { type: Boolean, default: false },
  resolvedAt: { type: Date, default: null },
  // Every step the complaint went through (created, status / priority / escalation / target date / assignment changes)
  history: [{
    _id: false,
    at: { type: Date, default: Date.now },
    action: { type: String, required: true }, // Created | Status | Priority | Escalation | Target date | Assigned
    from: { type: String, default: '' },
    to: { type: String, default: '' },
    byName: { type: String, default: '' },
    byId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  }],
  remarks: [{
    text: { type: String, default: '' },
    remark: { type: String, default: '' },
    authorName: { type: String, default: 'Staff' },
    authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    date: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

// New complaints get the next case ID and land in the active session unless one is given
// (covers front-office and teacher submissions)
ComplaintSchema.pre('save', async function () {
  if (!this.isNew) return;
  if (!this.caseId) this.caseId = formatComplaintCaseId(await mongoose.model('Counter').next('complaintCase'));
  if (this.sessionId) return;
  const active = await mongoose.model('AcademicSession').findOne({ isActive: true }).select('_id').lean();
  if (active) this.sessionId = active._id;
});
ComplaintSchema.index({ sessionId: 1, createdAt: -1 });
ComplaintSchema.index({ caseId: 1 }, { unique: true, partialFilterExpression: { caseId: { $type: 'string' } } });

ComplaintSchema.virtual('id').get(function () {
  return this._id.toHexString();
});
ComplaintSchema.virtual('assignedTo').get(function () {
  return this.assignedToIds;
});
ComplaintSchema.virtual('description').get(function () {
  return this.details;
});
ComplaintSchema.virtual('title').get(function () {
  return this.subject;
});
ComplaintSchema.set('toJSON', { virtuals: true });
ComplaintSchema.set('toObject', { virtuals: true });

// Contact
const ContactSchema = new mongoose.Schema({
  name: { type: String, required: true },
  category: {
    type: String,
    enum: ['Emergency', 'Academic', 'Technical', 'Maintenance', 'Other'],
    default: 'Emergency'
  },
  phone: { type: String, required: true },
  email: { type: String, default: '' },
  details: { type: String, default: '' }
}, { timestamps: true });

ContactSchema.virtual('id').get(function () {
  return this._id.toHexString();
});
ContactSchema.set('toJSON', { virtuals: true });
ContactSchema.set('toObject', { virtuals: true });

const FrontOfficeInquiry = mongoose.model('FrontOfficeInquiry', InquirySchema);
const FrontOfficeVisitor = mongoose.model('FrontOfficeVisitor', VisitorSchema);
const FrontOfficeComplaint = mongoose.model('FrontOfficeComplaint', ComplaintSchema);
const FrontOfficeContact = mongoose.model('FrontOfficeContact', ContactSchema);

module.exports = {
  FrontOfficeInquiry,
  FrontOfficeVisitor,
  FrontOfficeComplaint,
  FrontOfficeContact,
  formatComplaintCaseId,
  COMPLAINT_CATEGORIES,
  COMPLAINT_STATUSES,
  COMPLAINT_CLOSED_STATUSES,
  complaintStatusLabel,
  complaintStatusSteps
};
