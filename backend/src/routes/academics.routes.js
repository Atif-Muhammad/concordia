const express = require('express');
const router = express.Router();
const academicsController = require('../controllers/academics.controller');
const { authMiddleware } = require('../middlewares/auth');
const { checkPermission, anyPermission } = require('../middlewares/rbac');

// Every academics endpoint needs a login (server.js requireLogin also checks this; kept so the router is safe on
// its own). Reads stay open to any logged-in user because attendance, exams, fees, students and reports all load
// these lists; writes need the matching Academics right.
router.use(authMiddleware);
const can = (subModuleId, action) => checkPermission('Academics', subModuleId, action);

// Sessions
router.get('/session/get/all', academicsController.getSessions);
router.post('/session/create', can('sessions', 'create'), academicsController.createSession);
router.patch('/session/update', can('sessions', 'update'), academicsController.updateSession);
router.delete('/session/remove', can('sessions', 'delete'), academicsController.deleteSession);

// Programs
router.get('/program/get/all', academicsController.getPrograms);
router.get('/program/get/all/names', academicsController.getProgramNames);
router.post('/program/create', can('programs', 'create'), academicsController.createProgram);
router.patch('/program/update', can('programs', 'update'), academicsController.updateProgram);
router.delete('/program/remove', can('programs', 'delete'), academicsController.deleteProgram);

// Classes
router.get('/class/get/all', academicsController.getClasses);
router.get('/class/get/all/names', academicsController.getClassNames);
router.post('/class/create', can('classes', 'create'), academicsController.createClass);
router.patch('/class/update', can('classes', 'update'), academicsController.updateClass);
router.delete('/class/remove', can('classes', 'delete'), academicsController.deleteClass);

// Sections
router.get('/section/get/all', academicsController.getSections);
router.get('/section/get/all/names', academicsController.getSectionNames);
router.post('/section/create', can('sections', 'create'), academicsController.createSection);
router.patch('/section/update', can('sections', 'update'), academicsController.updateSection);
router.delete('/section/remove', can('sections', 'delete'), academicsController.deleteSection);

// Subjects
router.get('/subject/get/all', academicsController.getSubjects);
router.post('/subject/create', can('subjects', 'create'), academicsController.createSubject);
router.patch('/subject/update', can('subjects', 'update'), academicsController.updateSubject);
router.delete('/subject/remove', can('subjects', 'delete'), academicsController.deleteSubject);

// SCM
router.get('/scm/get/all', academicsController.getSCM);
router.get('/scm/subjects-for-class', academicsController.getSubjectsForClass);
router.post('/scm/create', can('scm', 'create'), academicsController.createSCM);
router.patch('/scm/update', can('scm', 'update'), academicsController.updateSCM);
router.delete('/scm/remove', can('scm', 'delete'), academicsController.deleteSCM);

// Teacher mappings (Staff Directory reads the lists; the Teacher Classes tab reads and saves class-wise)
router.get('/tcm/get/all', academicsController.getTCM);
// Class-wise setup: all subject teachers and the class teacher of one class / section / session
router.get('/tcm/class', academicsController.getClassTeachers);
router.put(
  '/tcm/class',
  anyPermission([['Academics', 'classMapping', 'create'], ['Academics', 'classMapping', 'update']]),
  academicsController.saveClassTeachers
);
router.get('/tsm/get/all', academicsController.getTSM);

// Timetable (upsert both creates and edits, so either right is enough)
router.get('/timetable/get/all', academicsController.getTimetables);
router.post(
  '/timetable/upsert',
  anyPermission([['Academics', 'timetable', 'create'], ['Academics', 'timetable', 'update']]),
  academicsController.upsertTimetable
);
router.delete('/timetable/remove', can('timetable', 'delete'), academicsController.deleteTimetable);

// Staff search
router.get('/staff/search', academicsController.searchStaff);

module.exports = router;
