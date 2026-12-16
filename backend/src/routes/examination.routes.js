const express = require('express');
const router = express.Router();
const examinationController = require('../controllers/examination.controller');
const { authMiddleware } = require('../middlewares/auth');
const { teacherScope } = require('../middlewares/teacherScope');

// Marks (MUST be defined before /:id so /marks is not matched as an exam :id)
// Staff with the permission reach every mark; a teacher only the subjects / classes assigned to them.
// Reading stays open to other signed-in staff (the student profile lists a student's exams from it).
const MARKS_READ = teacherScope([['Examination', 'marks', 'read']], { othersUnlimited: true });
const MARKS_WRITE = teacherScope([['Examination', 'marks', 'create'], ['Examination', 'marks', 'update']]);
const MARKS_DELETE = teacherScope([['Examination', 'marks', 'delete']]);
// Generating results: anyone with Examination > Results; a teacher only for a class they teach (the service checks
// it, and lets only the class teacher set custom remarks). Saving marks rebuilds results on its own.
const RESULTS_GENERATE = teacherScope([['Examination', 'results', 'create'], ['Examination', 'results', 'update']]);
router.get('/marks', authMiddleware, MARKS_READ, examinationController.getMarks);
router.get('/marks/all', authMiddleware, MARKS_READ, examinationController.getMarks);
router.post('/marks', authMiddleware, MARKS_WRITE, examinationController.createMarks);
router.post('/marks/bulk', authMiddleware, MARKS_WRITE, examinationController.bulkMarks);
router.patch('/marks/:id', authMiddleware, MARKS_WRITE, examinationController.updateMarks);
router.delete('/marks/delete', authMiddleware, MARKS_DELETE, examinationController.deleteMarks);
router.delete('/marks/:id', authMiddleware, MARKS_DELETE, examinationController.deleteMarks);

// Results & Positions (MUST be defined before /:id)
router.get('/result/all', examinationController.getResults);
router.get('/result/student', examinationController.getStudentResult);
router.post('/result/create', authMiddleware, examinationController.createResult);
router.post('/result/generate', authMiddleware, RESULTS_GENERATE, examinationController.generateResults);
router.patch('/result/update', authMiddleware, examinationController.updateResult);
router.delete('/result/delete', authMiddleware, examinationController.deleteResult);

router.get('/positions/all', examinationController.getPositions);
router.post('/positions/generate', authMiddleware, RESULTS_GENERATE, examinationController.generateResults);
router.put('/positions/update', authMiddleware, examinationController.updateResult);
router.delete('/positions/delete', authMiddleware, examinationController.deleteResult);

// Grade Schemes (MUST be defined before /:id)
router.get('/grade-schemes', examinationController.getGradeSchemes);
router.get('/grade-schemes/:id', examinationController.getGradeSchemeById);
router.post('/grade-schemes', authMiddleware, examinationController.createGradeScheme);
router.patch('/grade-schemes/:id', authMiddleware, examinationController.updateGradeScheme);
router.put('/grade-schemes/:id', authMiddleware, examinationController.updateGradeScheme);
router.delete('/grade-schemes/:id', authMiddleware, examinationController.deleteGradeScheme);

// Exams (General routes first, parameterized /:id routes last)
router.get('/', examinationController.getExams);
router.get('/all', examinationController.getExams);
router.post('/', authMiddleware, examinationController.createExam);
router.get('/:id/delete-impact', authMiddleware, examinationController.getExamDeleteImpact);
router.get('/:id', examinationController.getExamById);
router.patch('/:id', authMiddleware, examinationController.updateExam);
router.put('/:id', authMiddleware, examinationController.updateExam);
router.delete('/:id', authMiddleware, examinationController.deleteExam);

module.exports = router;
