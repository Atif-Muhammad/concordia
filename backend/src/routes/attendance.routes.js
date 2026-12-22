const express = require('express');
const router = express.Router();
const attendanceController = require('../controllers/attendance.controller');
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission, anyPermission } = require('../middlewares/rbac');
const { teacherScope } = require('../middlewares/teacherScope');

// Dual-role / non-teaching staff with the permission reach every class; a teaching-only staff member and anyone
// without the permission only their class-teacher classes / sections
const MARK_READ = teacherScope([['Attendance', 'mark', 'read']], { teachersByMapping: true });
const MARK_SAVE = teacherScope([['Attendance', 'mark', 'create'], ['Attendance', 'mark', 'update']], { teachersByMapping: true });
const MARK_UNDO = teacherScope([['Attendance', 'mark', 'delete']], { teachersByMapping: true });
// Same report permissions the Attendance Reports page checks for its cards
const REPORT_READ = anyPermission(['reports', 'class-reports', 'individual-reports', 'most-absent', 'regular-students'].map(sub => ['Attendance', sub, 'read']));
const MISSING_READ = anyPermission(['reports', 'missing-attendance'].map(sub => ['Attendance', sub, 'read']));

// Student attendance
router.get('/student/fetch', authMiddleware, MARK_READ, attendanceController.fetchStudentAttendance);
router.get('/report', authMiddleware, REPORT_READ, attendanceController.getAttendanceReport);
router.patch('/student/update', authMiddleware, MARK_SAVE, attendanceController.updateStudentAttendance);
router.delete('/student/record', authMiddleware, MARK_UNDO, attendanceController.deleteStudentRecord);
router.post('/generate', authMiddleware, MARK_SAVE, attendanceController.updateStudentAttendance);
// Class holidays are added / removed in HR & Payroll > Holidays, with the same permission as holidays
router.post('/skip', authMiddleware, checkPermission('HR & Payroll', 'holidays', 'create'), attendanceController.createSkip);
router.get('/skip', authMiddleware, attendanceController.getSkips);
router.delete('/skip', authMiddleware, checkPermission('HR & Payroll', 'holidays', 'delete'), attendanceController.deleteSkip);

// Leaves
router.get('/leaves/get', authMiddleware, checkPermission('Attendance', 'leave', 'read'), attendanceController.getLeaves);
router.post('/leaves/create', authMiddleware, checkPermission('Attendance', 'leave', 'create'), attendanceController.createLeave);
router.patch('/leaves/update', authMiddleware, checkPermission('Attendance', 'leave', 'update'), attendanceController.updateLeave);

// Missing Attendance Audits
router.get('/missing/classes-summary', authMiddleware, MISSING_READ, attendanceController.getMissingAttendanceClassesSummary);
router.get('/missing/subjects-summary', authMiddleware, MISSING_READ, attendanceController.getMissingAttendanceSubjectsSummary);
router.get('/missing/students-summary', authMiddleware, MISSING_READ, attendanceController.getMissingAttendanceStudentsSummary);
router.get('/missing/export-report', authMiddleware, MISSING_READ, attendanceController.getMissingAttendanceExportReport);

module.exports = router;
