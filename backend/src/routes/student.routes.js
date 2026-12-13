const express = require('express');
const router = express.Router();
const studentController = require('../controllers/student.controller');
const upload = require('../middlewares/upload');
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission } = require('../middlewares/rbac');
const { teacherScope } = require('../middlewares/teacherScope');

// A teacher without these permissions only lists the students of their own classes / sections
const LIST_SCOPE = teacherScope(
  [['Students', 'records', 'read'], ['Examination', 'marks', 'read'], ['Attendance', 'mark', 'read']],
  { othersUnlimited: true }
);

// Every read needs a signed-in user (student records hold CNIC, phone and address)
router.get('/get/all', authMiddleware, LIST_SCOPE, studentController.getStudents);
router.get('/get/all/passout', authMiddleware, LIST_SCOPE, studentController.getStudents);
router.get('/search', authMiddleware, studentController.search);
router.get('/roll-number/latest', authMiddleware, studentController.getLatestRollNumber);
router.get('/roll-number/latest/batch', authMiddleware, studentController.getLatestRollNumbersBatch);
router.get('/admission-conversion-report', authMiddleware, studentController.getAdmissionConversionReport);

router.get('/attendance/:studentId', authMiddleware, studentController.getAttendance);
router.get('/attendance-report/:studentId', authMiddleware, studentController.getAttendance);
router.get('/results/:studentId', authMiddleware, studentController.getResults);
router.get('/result-report/:studentId', authMiddleware, studentController.getResults);
// Public on purpose: the ID card QR code opens this. It returns only what is printed on the card
// (name, father name, roll number, program / class / session, photo, status).
router.get('/verify/:studentId', studentController.verifyStudent);
router.get('/:studentId', authMiddleware, studentController.getStudentById);

router.post('/create', authMiddleware, checkPermission('Students', 'records', 'create'), upload.single('photo'), studentController.createStudent);
router.patch('/update', authMiddleware, checkPermission('Students', 'records', 'update'), upload.single('photo'), studentController.updateStudent);
router.delete('/remove', authMiddleware, checkPermission('Students', 'records', 'delete'), studentController.deleteStudent);

// Lifecycle actions. Permissions live on Student Records: promote / demote have their own "Promote / Demote"
// permission; pass out, expel, struck off and re-join need Edit (update).
router.patch('/promote', authMiddleware, checkPermission('Students', 'records', 'promote'), studentController.promoteStudents);
router.patch('/demote', authMiddleware, checkPermission('Students', 'records', 'promote'), studentController.demoteStudents);
router.patch('/expel', authMiddleware, checkPermission('Students', 'records', 'update'), studentController.expelStudents);
router.patch('/passout', authMiddleware, checkPermission('Students', 'records', 'update'), studentController.passoutStudents);
router.patch('/rejoin', authMiddleware, checkPermission('Students', 'records', 'update'), studentController.rejoinStudent);
router.patch('/struck-off', authMiddleware, checkPermission('Students', 'records', 'update'), studentController.struckOffStudents);

module.exports = router;
