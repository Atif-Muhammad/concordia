const express = require('express');
const router = express.Router();
const financeController = require('../controllers/finance.controller');
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission, anyPermission } = require('../middlewares/rbac');

// Permission keys match NAV_MODULES Finance sub-modules and the role editor (StaffDirectoryTab):
// expense has an Approvals toggle, closing a Closing toggle (the UI also lets Add perform a closing)
const can = (subModule, action = 'read') => checkPermission('Finance', subModule, action);

// Income
router.get('/income', authMiddleware, can('income'), financeController.getIncomes);
router.post('/income', authMiddleware, can('income', 'create'), financeController.createIncome);
router.delete('/income/:id', authMiddleware, can('income', 'delete'), financeController.deleteIncome);

// Expense
router.get('/expense', authMiddleware, can('expense'), financeController.getExpenses);
router.post('/expense', authMiddleware, can('expense', 'create'), financeController.createExpense);
router.delete('/expense/:id', authMiddleware, can('expense', 'delete'), financeController.deleteExpense);
router.patch('/expense/:id/approve', authMiddleware, can('expense', 'approve'), financeController.approveExpense);
router.patch('/expense/:id/reject', authMiddleware, can('expense', 'approve'), financeController.rejectExpense);

// Closing
router.get('/closing/dashboard', authMiddleware, can('closing'), financeController.getClosingDashboard);
router.get('/closing', authMiddleware, can('closing'), financeController.getClosings);
router.post('/closing', authMiddleware, anyPermission([['Finance', 'closing', 'close'], ['Finance', 'closing', 'create']]), financeController.createClosing);
router.patch('/closing/:id', authMiddleware, anyPermission([['Finance', 'closing', 'close'], ['Finance', 'closing', 'update']]), financeController.updateClosing);
router.delete('/closing/:id', authMiddleware, can('closing', 'delete'), financeController.deleteClosing);

// Ledger & Analytics (Finance dashboard) and finance reports
router.get('/ledger', authMiddleware, can('dashboard'), financeController.getFinanceLedger);
router.get('/reports/analytics', authMiddleware, anyPermission([['Finance', 'dashboard'], ['Finance', 'reports']]), financeController.getAnalytics);
router.get('/reports/user-contribution', authMiddleware, can('reports'), financeController.getUserContributionReport);
router.get('/reports/profit-loss', authMiddleware, can('reports'), financeController.getProfitLossReport);
router.get('/reports/annual-profit-loss', authMiddleware, can('reports'), financeController.getAnnualProfitLossReport);

// Categories & Sub-categories: any signed-in user may read them (hostel expenses use them too); changes need Finance settings
router.get('/categories', authMiddleware, financeController.getCategories);
router.post('/categories', authMiddleware, can('settings', 'create'), financeController.createCategory);
router.put('/categories/:id', authMiddleware, can('settings', 'update'), financeController.updateCategory);
router.delete('/categories/:id', authMiddleware, can('settings', 'delete'), financeController.deleteCategory);
router.post('/categories/:id/subcategories', authMiddleware, can('settings', 'create'), financeController.addSubCategory);
router.put('/categories/:id/subcategories', authMiddleware, can('settings', 'update'), financeController.updateSubCategory);
router.delete('/categories/:id/subcategories/:subName', authMiddleware, can('settings', 'delete'), financeController.deleteSubCategory);

module.exports = router;
