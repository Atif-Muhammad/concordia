const express = require('express');
const router = express.Router();
const hostelController = require('../controllers/hostel.controller');
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission } = require('../middlewares/rbac');

// Every hostel endpoint needs a signed-in user. Changes need the Boarding permission of their section.
// Look-ups that the Students module also shows (a student's boarding record, room, challans, payments)
// only need sign-in.
router.use(authMiddleware);
const can = (subModule, action) => checkPermission('Boarding', subModule, action);

// Rooms
router.get('/rooms', hostelController.getRooms);
router.post('/rooms', can('rooms', 'create'), hostelController.createRoom);
router.patch('/rooms/:id', can('rooms', 'update'), hostelController.updateRoom);
router.delete('/rooms/:id', can('rooms', 'delete'), hostelController.deleteRoom);

// Allocations
router.post('/allocations', can('registration', 'create'), hostelController.allocateRoom);
router.delete('/allocations/:id', can('registration', 'delete'), hostelController.deallocateStudent);

// Registrations
router.get('/registrations', hostelController.getRegistrations);
router.get('/registrations-search', hostelController.searchRegistrations);
router.get('/registrations/:id', hostelController.getRegistrationById);
router.get('/registrations/:id/history', hostelController.getRegistrationHistory);
router.get('/registrations/by-student/:studentId', hostelController.getRegistrationByStudent);
router.get('/room/by-student/:studentId', hostelController.getRoomByStudent);
router.post('/registrations', can('registration', 'create'), hostelController.createRegistration);
router.patch('/registrations/:id', can('registration', 'update'), hostelController.updateRegistration);
router.delete('/registrations/:id', can('registration', 'delete'), hostelController.deleteRegistration);
router.patch('/registrations/:id/terminate', can('registration', 'update'), hostelController.terminate);
router.patch('/registrations/:id/withdraw', can('registration', 'update'), hostelController.withdraw);
router.patch('/registrations/:id/readmit', can('registration', 'update'), hostelController.readmit);

// Registration Payments & Credits (payments are taken and reversed at /api/fee/v2/hostel-challans/...)
router.get('/registrations/:registrationId/credit', hostelController.getRegistrationCredit);
router.get('/registrations/:registrationId/payments', hostelController.getRegistrationPayments);
router.post('/registrations/:registrationId/payments', can('fees', 'payFee'), hostelController.createRegistrationPayment);
router.delete('/registrations/:registrationId/payments/:paymentId', can('fees', 'delete'), hostelController.deleteRegistrationPayment);

// Expenses
router.get('/expenses', can('expenses', 'read'), hostelController.getExpenses);
router.post('/expenses', can('expenses', 'create'), hostelController.createExpense);
router.patch('/expenses/:id', can('expenses', 'update'), hostelController.updateExpense);
router.delete('/expenses/:id', can('expenses', 'delete'), hostelController.deleteExpense);

// Inventory
router.get('/inventory', can('inventory', 'read'), hostelController.getInventory);
router.post('/inventory', can('inventory', 'create'), hostelController.createInventory);
router.patch('/inventory/:id', can('inventory', 'update'), hostelController.updateInventory);
router.delete('/inventory/:id', can('inventory', 'delete'), hostelController.deleteInventory);

// Challans
router.get('/challans', hostelController.getChallans);
router.get('/challans/:id/print', hostelController.printChallan);
router.get('/external-challans/by-registration/:registrationId', hostelController.getChallans);
router.post('/challans', can('fees', 'create'), hostelController.createChallan);
router.post('/external-challans', can('fees', 'create'), hostelController.createChallan);
router.patch('/challans/:id', can('fees', 'update'), hostelController.updateChallan);
router.patch('/external-challans/:id', can('fees', 'update'), hostelController.updateChallan);
router.delete('/challans/:id', can('fees', 'delete'), hostelController.deleteChallan);
router.delete('/external-challans/:id', can('fees', 'delete'), hostelController.deleteChallan);
router.post('/challans/:challanId/payment', can('fees', 'payFee'), hostelController.recordPayment);

// Revenue & Analytics
router.get('/revenue', can('revenue', 'read'), hostelController.getRevenue);
router.get('/reports/analytics', can('revenue', 'read'), hostelController.getReportsAnalytics);

module.exports = router;
