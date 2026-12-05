const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission } = require('../middlewares/rbac');
const feePaymentService = require('../services/fee.payment.service');

// Payment flow v2 (mounted at /api/fee/v2). The discount permission is checked inside the service.
router.post(
  '/challans/:id/payments',
  authMiddleware,
  checkPermission('Fee Management', 'challans', 'payFee'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await feePaymentService.payChallan({
        challanId: req.params.id,
        requestKey: body.requestKey,
        cash: body.cash,
        advanceToUse: body.advanceToUse,
        discountAmount: body.discountAmount,
        discountReason: body.discountReason,
        paidDate: body.paidDate,
        paymentMode: body.paymentMode,
        walletId: body.walletId,
        remarks: body.remarks,
      }, req.user);
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      // Planner / writer refusals carry a stable code the payment dialog can act on
      if (err instanceof feePaymentService.PaymentError) {
        return res.status(err.statusCode).json({ message: err.message, code: err.code, details: err.details });
      }
      next(err);
    }
  }
);

// Payments of one challan (for the reversal pane)
router.get(
  '/challans/:id/payments',
  authMiddleware,
  checkPermission('Fee Management', 'challans', 'read'),
  async (req, res, next) => {
    try {
      res.json({ payments: await feePaymentService.listChallanPayments(req.params.id) });
    } catch (err) {
      if (err instanceof feePaymentService.PaymentError) {
        return res.status(err.statusCode).json({ message: err.message, code: err.code });
      }
      next(err);
    }
  }
);

// Reverse a posted payment (never deletes; needs its own permission and a reason)
router.post(
  '/payments/:id/reverse',
  authMiddleware,
  checkPermission('Fee Management', 'challans', 'reversePayment'),
  async (req, res, next) => {
    try {
      const result = await feePaymentService.reversePayment(req.params.id, req.body?.reason, req.user);
      res.json(result);
    } catch (err) {
      if (err instanceof feePaymentService.PaymentError) {
        return res.status(err.statusCode).json({ message: err.message, code: err.code, details: err.details });
      }
      next(err);
    }
  }
);

// Edit an open challan: heads, due date, remarks (paid / settled / superseded / void challans are locked)
router.patch(
  '/challans/:id',
  authMiddleware,
  checkPermission('Fee Management', 'challans', 'update'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const challan = await feePaymentService.editChallan(req.params.id, {
        challanHeads: body.challanHeads,
        dueDate: body.dueDate,
        remarks: body.remarks,
        updatedAt: body.updatedAt,
        discountAmount: body.discountAmount,
        discountReason: body.discountReason,
      }, req.user);
      res.json(challan);
    } catch (err) {
      if (err instanceof feePaymentService.PaymentError) {
        return res.status(err.statusCode).json({ message: err.message, code: err.code, details: err.details });
      }
      next(err);
    }
  }
);

// ---------------------------------------------------------------- extra challans (same item-level flow, no tuition)
const extraPayment = require('../services/extra.payment.service');
const hostelPayment = require('../services/hostel.payment.service');
const sendPaymentError = (res, next) => (err) => {
  if (err instanceof feePaymentService.PaymentError) {
    return res.status(err.statusCode).json({ message: err.message, code: err.code, details: err.details });
  }
  return next(err);
};

router.post(
  '/extra-challans/:id/payments',
  authMiddleware,
  checkPermission('Fee Management', 'extra-challans', 'payFee'),
  (req, res, next) => {
    const body = req.body || {};
    extraPayment.payExtraChallan({
      challanId: req.params.id,
      requestKey: body.requestKey,
      cash: body.cash,
      paidDate: body.paidDate,
      paymentMode: body.paymentMode,
      walletId: body.walletId,
      remarks: body.remarks,
    }, req.user)
      .then(result => res.status(result.duplicate ? 200 : 201).json(result))
      .catch(sendPaymentError(res, next));
  }
);

router.get(
  '/extra-challans/:id/payments',
  authMiddleware,
  checkPermission('Fee Management', 'extra-challans', 'read'),
  (req, res, next) => {
    extraPayment.listExtraPayments(req.params.id)
      .then(payments => res.json({ payments }))
      .catch(sendPaymentError(res, next));
  }
);

router.post(
  '/extra-payments/:id/reverse',
  authMiddleware,
  checkPermission('Fee Management', 'challans', 'reversePayment'),
  (req, res, next) => {
    extraPayment.reverseExtraPayment(req.params.id, req.body?.reason, req.user)
      .then(result => res.json(result))
      .catch(sendPaymentError(res, next));
  }
);

// Hostel challans (Boarding module): same item-level flow, hostel fee in place of tuition
router.post(
  '/hostel-challans/:id/payments',
  authMiddleware,
  checkPermission('Boarding', 'fees', 'payFee'),
  (req, res, next) => {
    const body = req.body || {};
    hostelPayment.payHostelChallan({
      challanId: req.params.id,
      requestKey: body.requestKey,
      cash: body.cash,
      paidDate: body.paidDate,
      paymentMode: body.paymentMode,
      walletId: body.walletId,
      remarks: body.remarks,
    }, req.user)
      .then(result => res.status(result.duplicate ? 200 : 201).json(result))
      .catch(sendPaymentError(res, next));
  }
);

router.get(
  '/hostel-challans/:id/payments',
  authMiddleware,
  checkPermission('Boarding', 'fees', 'read'),
  (req, res, next) => {
    hostelPayment.listHostelPayments(req.params.id)
      .then(payments => res.json({ payments }))
      .catch(sendPaymentError(res, next));
  }
);

// Reversing a payment replaces the old "delete payment": needs the Boarding > Fees delete permission
router.post(
  '/hostel-payments/:id/reverse',
  authMiddleware,
  checkPermission('Boarding', 'fees', 'delete'),
  (req, res, next) => {
    hostelPayment.reverseHostelPayment(req.params.id, req.body?.reason, req.user)
      .then(result => res.json(result))
      .catch(sendPaymentError(res, next));
  }
);

module.exports = router;
