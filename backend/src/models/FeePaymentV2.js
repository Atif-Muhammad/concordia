const mongoose = require('mongoose');

/**
 * Fee payment flow v2 models (see services/fee.payment.service.js).
 * All money fields are whole PKR (integers). Invariants are enforced on save so a bug in the
 * service can never persist an impossible state (over-paid line, negative pending, ...).
 */

const isWholeNonNegative = (v) => Number.isInteger(v) && v >= 0;
const money = (extra = {}) => ({
  type: Number,
  default: 0,
  validate: { validator: isWholeNonNegative, message: '{PATH} must be a whole, non-negative amount (got {VALUE})' },
  ...extra,
});

const withIdVirtual = (schema) => {
  schema.virtual('id').get(function () { return this._id.toHexString(); });
  schema.set('toJSON', { virtuals: true });
  schema.set('toObject', { virtuals: true });
};

// ---------------------------------------------------------------------------
// FeeChallanLine: one row per chargeable item on a fee challan
// (tuition, late fee, each fee head, ad-hoc head, attendance absentee fine).
// Gives head-wise billed / paid / pending per challan and per month.
// ---------------------------------------------------------------------------
const LINE_KINDS = ['TUITION', 'LATE_FEE', 'HEAD', 'CUSTOM_HEAD', 'ABSENTEE_FINE'];
const LINE_STATUSES = ['PENDING', 'PARTIAL', 'PAID'];

const FeeChallanLineSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeChallan', required: true, index: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession' },
  month: { type: String, default: '' },
  installmentNumber: { type: Number },

  // Stable identity of the item on its challan: TUITION | LATE_FEE | ABSENTEE_FINE | HEAD:<headId> | CUSTOM:<name>
  lineKey: { type: String, required: true },
  kind: { type: String, enum: LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  // Allocation order snapshot (lower is paid first). Copied when the line is created so later
  // FeeHead priority edits never change how an existing challan is paid.
  sequence: { type: Number, required: true },
  priority: { type: Number, default: null },

  billed: money({ required: true }),
  discount: money(),
  paid: money(),
  pending: money(),
  status: { type: String, enum: LINE_STATUSES, default: 'PENDING' },
}, { timestamps: true, optimisticConcurrency: true });

FeeChallanLineSchema.index({ challanId: 1, lineKey: 1 }, { unique: true });
FeeChallanLineSchema.index({ studentId: 1, kind: 1 });
FeeChallanLineSchema.index({ headId: 1, status: 1 });

FeeChallanLineSchema.pre('validate', function () {
  if (this.kind === 'HEAD' && !this.headId) {
    this.invalidate('headId', 'A HEAD line must reference a FeeHead');
  }
  if (this.discount > 0 && this.kind !== 'TUITION') {
    this.invalidate('discount', 'Discount is only allowed on the tuition line');
  }
  const due = this.billed - this.discount;
  if (due < 0) this.invalidate('discount', `Discount (${this.discount}) exceeds billed amount (${this.billed})`);
  if (this.paid > Math.max(0, due)) this.invalidate('paid', `Paid (${this.paid}) exceeds amount due (${due}) on ${this.lineKey}`);
  this.pending = Math.max(0, due - this.paid);
  this.status = this.pending === 0 ? 'PAID' : (this.paid > 0 ? 'PARTIAL' : 'PENDING');
});
withIdVirtual(FeeChallanLineSchema);

// ---------------------------------------------------------------------------
// FeePayment: one immutable record per payment (or discount-only clearance).
// Reversal never deletes: it flips status to REVERSED and links the reversing entry.
// ---------------------------------------------------------------------------
const AllocationSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeChallan', required: true },
  challanNo: { type: String, default: '' },
  lineId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeChallanLine', required: true },
  lineKey: { type: String, required: true },
  kind: { type: String, enum: LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  isArrears: { type: Boolean, default: false }, // line belongs to an older (carried-forward) challan
  amount: money({ required: true }),
}, { _id: false });

const AdvanceSourceSchema = new mongoose.Schema({
  ledgerId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentCreditLedger', required: true },
  amount: money({ required: true }),
}, { _id: false });

const FeePaymentSchema = new mongoose.Schema({
  paymentNo: { type: String, required: true, unique: true },
  // Idempotency: the client sends one key per payment attempt; a retry returns the first result.
  requestKey: { type: String, required: true, unique: true },
  flowVersion: { type: Number, default: 2 },
  // GENERATION_ADVANCE = advance credit applied automatically when the challan was generated.
  // It is not a cashier payment, so it does not freeze the late fee.
  source: { type: String, enum: ['PAYMENT', 'GENERATION_ADVANCE'], default: 'PAYMENT' },
  // Rebuilt from a payment recorded before the item-level flow (migrations/rebuildLegacyFees.js). Kept as
  // history: such payments cannot be reversed here.
  migratedFromLegacy: { type: Boolean, default: false },

  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeChallan', required: true, index: true },
  challanNo: { type: String, default: '' },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession' },

  cashAmount: money(),
  advanceUsed: money(),
  advanceSources: { type: [AdvanceSourceSchema], default: [] },
  discount: {
    amount: money(),
    reason: { type: String, default: '' },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedByName: { type: String, default: '' },
  },
  lateFeeAsOfPayment: money(),
  overpayment: money(),
  overpaymentLedgerId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentCreditLedger', default: null },
  allocations: { type: [AllocationSchema], default: [] },

  paidDate: { type: Date, required: true },
  paymentMode: { type: String, default: 'Cash' },
  walletId: { type: mongoose.Schema.Types.ObjectId, ref: 'Wallet', default: null },
  walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  legacyReceiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt', default: null },
  arrearsReceiptIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt' }],
  remarks: { type: String, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  recordedByName: { type: String, default: '' },

  status: { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED', index: true },
  reversal: {
    reversedAt: { type: Date, default: null },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reversedByName: { type: String, default: '' },
    reason: { type: String, default: '' },
    walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  },
}, { timestamps: true, optimisticConcurrency: true });

const REVERSAL_EDITABLE = new Set(['status', 'reversal', 'updatedAt']);

FeePaymentSchema.pre('validate', function () {
  const allocated = this.allocations.reduce((s, a) => s + a.amount, 0);
  // Money in = money placed on lines + money moved to advance credit
  if (allocated + this.overpayment !== this.cashAmount + this.advanceUsed) {
    this.invalidate('allocations', `Allocations (${allocated}) + overpayment (${this.overpayment}) must equal cash (${this.cashAmount}) + advance used (${this.advanceUsed})`);
  }
  const fromSources = this.advanceSources.reduce((s, a) => s + a.amount, 0);
  if (fromSources !== this.advanceUsed) {
    this.invalidate('advanceSources', `Advance sources (${fromSources}) must equal advance used (${this.advanceUsed})`);
  }
  if (this.cashAmount === 0 && this.advanceUsed === 0 && this.discount.amount === 0) {
    this.invalidate('cashAmount', 'A payment needs cash, advance credit or a discount');
  }
  if (this.discount.amount > 0 && !String(this.discount.reason || '').trim()) {
    this.invalidate('discount.reason', 'A discount requires a reason');
  }
  // Posted payments are immutable; only the reversal fields may change afterwards.
  if (!this.isNew) {
    const illegal = this.modifiedPaths().filter(p => !REVERSAL_EDITABLE.has(p.split('.')[0]));
    if (illegal.length > 0) this.invalidate(illegal[0], `Posted payments cannot be edited (${illegal.join(', ')})`);
  }
});
withIdVirtual(FeePaymentSchema);

// ---------------------------------------------------------------------------
// Counter: atomic sequences for payment / receipt numbers (no random collisions).
// ---------------------------------------------------------------------------
const CounterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
}, { versionKey: false });

CounterSchema.statics.next = async function next(name, session = null) {
  const doc = await this.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true, session }
  );
  return doc.seq;
};

const FeeChallanLine = mongoose.model('FeeChallanLine', FeeChallanLineSchema);
const FeePayment = mongoose.model('FeePayment', FeePaymentSchema);
const Counter = mongoose.model('Counter', CounterSchema);

// ---------------------------------------------------------------------------
// Extra challans (fines / one-off heads) use the same item-level flow, without tuition:
// ExtraChallanLine = one row per item (late fee, each head, ad-hoc head);
// ExtraFeePayment  = one immutable record per payment, reversed (never deleted) like FeePayment.
// ---------------------------------------------------------------------------
const EXTRA_LINE_KINDS = ['LATE_FEE', 'HEAD', 'CUSTOM_HEAD'];

const ExtraChallanLineSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExtraChallan', required: true, index: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
  lineKey: { type: String, required: true },
  kind: { type: String, enum: EXTRA_LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  sequence: { type: Number, required: true },
  priority: { type: Number, default: null },
  billed: money({ required: true }),
  discount: money(),
  paid: money(),
  pending: money(),
  status: { type: String, enum: LINE_STATUSES, default: 'PENDING' },
}, { timestamps: true, optimisticConcurrency: true });

ExtraChallanLineSchema.index({ challanId: 1, lineKey: 1 }, { unique: true });

ExtraChallanLineSchema.pre('validate', function () {
  if (this.kind === 'HEAD' && !this.headId) this.invalidate('headId', 'A HEAD line must reference a FeeHead');
  if (this.discount > 0 && this.kind === 'LATE_FEE') this.invalidate('discount', 'The late fee cannot be discounted');
  const due = this.billed - this.discount;
  if (due < 0) this.invalidate('discount', `Discount (${this.discount}) exceeds billed amount (${this.billed})`);
  if (this.paid > Math.max(0, due)) this.invalidate('paid', `Paid (${this.paid}) exceeds amount due (${due}) on ${this.lineKey}`);
  this.pending = Math.max(0, due - this.paid);
  this.status = this.pending === 0 ? 'PAID' : (this.paid > 0 ? 'PARTIAL' : 'PENDING');
});
withIdVirtual(ExtraChallanLineSchema);

const ExtraAllocationSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExtraChallan', required: true },
  challanNo: { type: String, default: '' },
  lineId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExtraChallanLine', required: true },
  lineKey: { type: String, required: true },
  kind: { type: String, enum: EXTRA_LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  isArrears: { type: Boolean, default: false },
  amount: money({ required: true }),
}, { _id: false });

const ExtraFeePaymentSchema = new mongoose.Schema({
  paymentNo: { type: String, required: true, unique: true },
  requestKey: { type: String, required: true, unique: true },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExtraChallan', required: true, index: true },
  challanNo: { type: String, default: '' },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
  cashAmount: money({ required: true }),
  lateFeeAsOfPayment: money(),
  allocations: { type: [ExtraAllocationSchema], default: [] },
  // Rebuilt from a payment recorded before the item-level flow (migrations/rebuildLegacyFees.js). Kept as
  // history: such payments cannot be reversed here.
  migratedFromLegacy: { type: Boolean, default: false },
  paidDate: { type: Date, required: true },
  paymentMode: { type: String, default: 'Cash' },
  walletId: { type: mongoose.Schema.Types.ObjectId, ref: 'Wallet', default: null },
  walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  legacyReceiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt', default: null },
  arrearsReceiptIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt' }],
  remarks: { type: String, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  recordedByName: { type: String, default: '' },
  status: { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED', index: true },
  reversal: {
    reversedAt: { type: Date, default: null },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reversedByName: { type: String, default: '' },
    reason: { type: String, default: '' },
    walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  },
}, { timestamps: true, optimisticConcurrency: true });

ExtraFeePaymentSchema.pre('validate', function () {
  const allocated = this.allocations.reduce((s, a) => s + a.amount, 0);
  if (allocated !== this.cashAmount) {
    this.invalidate('allocations', `Allocations (${allocated}) must equal the cash received (${this.cashAmount})`);
  }
  if (this.cashAmount === 0) this.invalidate('cashAmount', 'A payment needs an amount');
  if (!this.isNew) {
    const illegal = this.modifiedPaths().filter(p => !REVERSAL_EDITABLE.has(p.split('.')[0]));
    if (illegal.length > 0) this.invalidate(illegal[0], `Posted payments cannot be edited (${illegal.join(', ')})`);
  }
});
withIdVirtual(ExtraFeePaymentSchema);

const ExtraChallanLine = mongoose.model('ExtraChallanLine', ExtraChallanLineSchema);
const ExtraFeePayment = mongoose.model('ExtraFeePayment', ExtraFeePaymentSchema);

// ---------------------------------------------------------------------------
// Hostel challans use the same item-level flow. The hostel fee takes the place of tuition:
// HostelChallanLine = one row per item (hostel fee, late fee, fine, each head, ad-hoc head);
// HostelFeePayment  = one immutable record per payment, reversed (never deleted).
// Boarders can be external (no student record), so items and payments belong to the registration.
// ---------------------------------------------------------------------------
const HOSTEL_LINE_KINDS = ['HOSTEL_FEE', 'LATE_FEE', 'FINE', 'HEAD', 'CUSTOM_HEAD'];

const HostelChallanLineSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelChallan', required: true, index: true },
  registrationId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelRegistration', required: true, index: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', default: null },
  lineKey: { type: String, required: true },
  kind: { type: String, enum: HOSTEL_LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  sequence: { type: Number, required: true },
  priority: { type: Number, default: null },
  billed: money({ required: true }),
  discount: money(),
  paid: money(),
  pending: money(),
  status: { type: String, enum: LINE_STATUSES, default: 'PENDING' },
}, { timestamps: true, optimisticConcurrency: true });

HostelChallanLineSchema.index({ challanId: 1, lineKey: 1 }, { unique: true });

HostelChallanLineSchema.pre('validate', function () {
  if (this.kind === 'HEAD' && !this.headId) this.invalidate('headId', 'A HEAD line must reference a FeeHead');
  if (this.discount > 0 && (this.kind === 'LATE_FEE' || this.kind === 'FINE')) this.invalidate('discount', 'The late fee and fine cannot be discounted');
  const due = this.billed - this.discount;
  if (due < 0) this.invalidate('discount', `Discount (${this.discount}) exceeds billed amount (${this.billed})`);
  if (this.paid > Math.max(0, due)) this.invalidate('paid', `Paid (${this.paid}) exceeds amount due (${due}) on ${this.lineKey}`);
  this.pending = Math.max(0, due - this.paid);
  this.status = this.pending === 0 ? 'PAID' : (this.paid > 0 ? 'PARTIAL' : 'PENDING');
});
withIdVirtual(HostelChallanLineSchema);

const HostelAllocationSchema = new mongoose.Schema({
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelChallan', required: true },
  challanNo: { type: String, default: '' },
  lineId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelChallanLine', required: true },
  lineKey: { type: String, required: true },
  kind: { type: String, enum: HOSTEL_LINE_KINDS, required: true },
  headId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
  name: { type: String, required: true },
  isArrears: { type: Boolean, default: false },
  amount: money({ required: true }),
}, { _id: false });

const HostelFeePaymentSchema = new mongoose.Schema({
  paymentNo: { type: String, required: true, unique: true },
  requestKey: { type: String, required: true, unique: true },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelChallan', required: true, index: true },
  challanNo: { type: String, default: '' },
  registrationId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelRegistration', required: true, index: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', default: null },
  cashAmount: money({ required: true }),
  lateFeeAsOfPayment: money(),
  allocations: { type: [HostelAllocationSchema], default: [] },
  // cash left after everything due was paid; kept as the boarder's advance credit
  overpayment: money(),
  creditLedgerId: { type: mongoose.Schema.Types.ObjectId, ref: 'HostelCreditLedger', default: null },
  paidDate: { type: Date, required: true },
  paymentMode: { type: String, default: 'Cash' },
  walletId: { type: mongoose.Schema.Types.ObjectId, ref: 'Wallet', default: null },
  walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  legacyReceiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt', default: null },
  arrearsReceiptIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'FeePaymentReceipt' }],
  remarks: { type: String, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  recordedByName: { type: String, default: '' },
  status: { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED', index: true },
  reversal: {
    reversedAt: { type: Date, default: null },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reversedByName: { type: String, default: '' },
    reason: { type: String, default: '' },
    walletTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction', default: null },
  },
}, { timestamps: true, optimisticConcurrency: true });

HostelFeePaymentSchema.pre('validate', function () {
  const allocated = this.allocations.reduce((s, a) => s + a.amount, 0);
  if (allocated + this.overpayment !== this.cashAmount) {
    this.invalidate('allocations', `Allocations (${allocated}) + advance credit (${this.overpayment}) must equal the cash received (${this.cashAmount})`);
  }
  if (this.cashAmount === 0) this.invalidate('cashAmount', 'A payment needs an amount');
  if (!this.isNew) {
    const illegal = this.modifiedPaths().filter(p => !REVERSAL_EDITABLE.has(p.split('.')[0]));
    if (illegal.length > 0) this.invalidate(illegal[0], `Posted payments cannot be edited (${illegal.join(', ')})`);
  }
});
withIdVirtual(HostelFeePaymentSchema);

const HostelChallanLine = mongoose.model('HostelChallanLine', HostelChallanLineSchema);
const HostelFeePayment = mongoose.model('HostelFeePayment', HostelFeePaymentSchema);

module.exports = {
  FeeChallanLine, FeePayment, Counter, LINE_KINDS,
  ExtraChallanLine, ExtraFeePayment, EXTRA_LINE_KINDS,
  HostelChallanLine, HostelFeePayment, HOSTEL_LINE_KINDS,
};
