const mongoose = require('mongoose');
const {
  Student,
  Attendance,
  Exam,
  ExamMarks,
  ExamResult,
  Subject,
  FeeChallan,
  FeeStructure,
  Class,
  Program,
  Section,
  AcademicSession,
  InstituteSettings,
  FrontOfficeInquiry,
  Staff,
  HostelRegistration,
  HostelAllocation,
  HostelRoom,
} = require('../models');
const {
  buildStudentStatusCondition,
  isStudentActive,
} = require('../utils/studentStatus');
const { validateSubjectSelection, setClassSubjects, subjectsForClass, enrolledSet, badRequest } = require('./studentSubjects');
const { studentFilter } = require('../utils/teacherScope');
const { billedInstallmentIds, mergeInstallmentPlan } = require('./studentInstallmentPlan');
const { syncStudentInstallments } = require('./fee.installments.sync');
const {
  buildFlexibleWhitespaceRegex,
  buildStudentSearchCondition,
} = require('../utils/studentSearch');

/**
 * What an instalment still owes: for one with a challan, what its own challan items still owe (kept by
 * fee.installments.sync.js); for one not yet generated, its planned amount less anything recorded on it.
 */
function installmentBalance(inst) {
  if (inst.challanGenerated && inst.pendingAmount != null) return Math.max(0, Number(inst.pendingAmount) || 0);
  if (inst.challanGenerated && inst.totalAmount != null) return Math.max(0, Number(inst.totalAmount) - Number(inst.paidAmount || 0));
  return Math.max(0, Number(inst.basePayable || inst.amount || 0) - Number(inst.paidAmount || 0));
}

function getPrefix(pPrefix, cPrefix) {
  const p = (pPrefix || '').trim();
  const c = (cPrefix || '').trim();
  if (p && c && c.startsWith(p)) return c;
  return `${p}${c}`;
}

class StudentService {
  async _deactivateStudentHostelRecords(studentId, reason) {
    if (!HostelRegistration || !HostelAllocation) return;
    const activeRegs = await HostelRegistration.find({
      studentId,
      status: { $in: ['active', 'ACTIVE'] }
    });
    const touchedRoomIds = new Set();

    for (const reg of activeRegs) {
      const prevStatus = reg.status || 'active';
      reg.status = 'terminated';
      if (reg.roomId) {
        touchedRoomIds.add(String(reg.roomId));
        reg.roomId = null;
      }
      if (!Array.isArray(reg.history)) reg.history = [];
      reg.history.push({
        action: 'terminated',
        previousStatus: prevStatus,
        reason,
        timestamp: new Date(),
      });
      await reg.save();
    }

    const activeAllocs = await HostelAllocation.find({ studentId, status: 'active' });
    for (const alloc of activeAllocs) {
      if (alloc.roomId) touchedRoomIds.add(String(alloc.roomId));
      alloc.status = 'inactive';
      await alloc.save();
    }

    if (HostelRoom) {
      for (const roomId of touchedRoomIds) {
        const count = await HostelAllocation.countDocuments({ roomId, status: 'active' });
        await HostelRoom.findByIdAndUpdate(roomId, { currentOccupancy: count });
      }
    }
  }

  // scope: req.teacherScope (null = no limit); a teacher only lists the students of their own classes / sections
  async getStudents(filters = {}, scope = null) {
    const andConditions = [];
    const scopeCondition = studentFilter(scope);
    if (scopeCondition) andConditions.push(scopeCondition);

    if (filters.status && filters.status !== 'all') {
      andConditions.push(buildStudentStatusCondition(filters.status));
    }

    if (filters.classId && filters.classId !== 'all') {
      const cIds = Array.isArray(filters.classId)
        ? filters.classId
        : String(filters.classId).split(',').map(s => s.trim()).filter(Boolean);
      if (cIds.length === 1) {
        andConditions.push({ classId: cIds[0] });
      } else if (cIds.length > 1) {
        andConditions.push({ classId: { $in: cIds } });
      }
    }
    if (filters.sectionId && filters.sectionId !== 'all') {
      const sIds = Array.isArray(filters.sectionId)
        ? filters.sectionId
        : String(filters.sectionId).split(',').map(s => s.trim()).filter(Boolean);
      if (sIds.length === 1) {
        andConditions.push({ sectionId: sIds[0] });
      } else if (sIds.length > 1) {
        andConditions.push({ sectionId: { $in: sIds } });
      }
    }
    if (filters.sessionId && filters.sessionId !== 'all') {
      if (mongoose.Types.ObjectId.isValid(filters.sessionId)) {
        const sId = new mongoose.Types.ObjectId(filters.sessionId);
        andConditions.push({
          $or: [
            { sessionId: sId },
            { 'academicRecords.sessionId': sId }
          ]
        });
      } else {
        andConditions.push({
          $or: [
            { sessionId: filters.sessionId },
            { session: filters.sessionId },
            { 'academicRecords.sessionId': filters.sessionId }
          ]
        });
      }
    } else if (filters.session && filters.session !== 'all') {
      andConditions.push({
        $or: [
          { session: filters.session },
          { 'academicRecords.session': filters.session }
        ]
      });
    } else if (filters.activeSessionOnly === 'true' || filters.activeSessionOnly === true) {
      const activeSession = await AcademicSession.findOne({
        $or: [{ isActive: true }, { isActive: 'true' }]
      }).lean();
      if (activeSession) {
        andConditions.push({
          $or: [
            { sessionId: activeSession._id },
            { 'academicRecords.sessionId': activeSession._id }
          ]
        });
      }
    }

    if (filters.programId && filters.programId !== 'all') {
      const pIds = Array.isArray(filters.programId)
        ? filters.programId
        : String(filters.programId).split(',').map(s => s.trim()).filter(Boolean);
      if (pIds.length === 1) {
        andConditions.push({ programId: pIds[0] });
      } else if (pIds.length > 1) {
        andConditions.push({ programId: { $in: pIds } });
      }
    }

    if (filters.gender && filters.gender !== 'all') {
      andConditions.push({ gender: { $regex: new RegExp(`^${filters.gender}$`, 'i') } });
    }

    const search = (filters.search || filters.searchQuery || filters.searchFor || '').trim();
    if (search) {
      const searchCondition = buildStudentSearchCondition(search, {
        extraFields: ['parentOrGuardianPhone'],
      });
      if (searchCondition) {
        andConditions.push(searchCondition);
      }
    }

    const query = andConditions.length > 0 ? { $and: andConditions } : {};

    let studentQuery = Student.find(query);

    if (filters.summary === 'true' || filters.summary === true) {
      studentQuery = studentQuery.select(
        '_id fName lName rollNumber admissionFormNumber fatherOrguardian photo_url admissionDate createdAt programId classId sectionId sessionId status passedOut'
      );
    } else if (filters.fields) {
      studentQuery = studentQuery.select(filters.fields);
    }

    studentQuery = studentQuery
      .populate('programId', '_id name code duration')
      .populate('classId', '_id name')
      .populate('sectionId', '_id name')
      .populate('sessionId', '_id name')
      .sort({ rollNumber: 1 })
      .lean();

    const page = parseInt(filters.page, 10);
    const limit = parseInt(filters.limit, 10);
    if (limit > 0 && page > 0) {
      studentQuery = studentQuery.skip((page - 1) * limit).limit(limit);
    }

    const [totalCount, rawStudents] = await Promise.all([
      Student.countDocuments(query),
      studentQuery,
    ]);
    const students = (Array.isArray(rawStudents) ? rawStudents : []).map(s => {
      const obj = { ...s };
      if (s._id) obj.id = s._id.toString();
      if (!obj.program && s.programId) obj.program = s.programId;
      if (!obj.class && s.classId) obj.class = s.classId;
      if (!obj.section && s.sectionId) obj.section = s.sectionId;
      if (!obj.feeInstallments && s.installments) obj.feeInstallments = s.installments;
      return obj;
    });

    return {
      students,
      count: totalCount,
      total: totalCount
    };
  }

  async getStudentById(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const student = await Student.findById(id)
      .populate('programId')
      .populate('classId')
      .populate('sectionId')
      .populate('sessionId')
      .populate('academicRecords.classId')
      .populate('academicRecords.sectionId')
      .populate('academicRecords.programId')
      .populate('academicRecords.sessionId');
    if (!student) return null;
    // hasChallan: the instalment is billed, so the fee form keeps its amount and dates fixed
    const obj = student.toObject();
    const challans = await FeeChallan.find({ studentId: student._id, status: { $ne: 'VOID' } })
      .select('installmentId installmentNumber sessionId status arrearAllocations').lean();
    const billed = billedInstallmentIds(obj.installments || [], challans);
    obj.installments = (obj.installments || []).map(i => ({ ...i, hasChallan: billed.has(String(i._id)) }));
    return obj;
  }

  async verifyStudent(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    const student = await Student.findById(id)
      .populate('programId', 'name code')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('sessionId', 'name')
      .lean();

    if (!student) return null;

    return {
      id: student._id.toString(),
      name: `${student.fName || ''} ${student.lName || ''}`.trim(),
      fatherName: student.fatherOrguardian || '',
      rollNumber: student.rollNumber || '',
      photo_url: student.photo_url || '',
      program: student.programId?.name || '',
      class: student.classId?.name || '',
      section: student.sectionId?.name || '',
      session: student.sessionId?.name || student.session || '',
      status: student.status || 'Active',
      admissionDate: student.admissionDate || null,
    };
  }

  async createStudent(data) {
    if (!data.scholarshipStaffId || data.scholarshipStaffId === '' || data.scholarshipStaffId === 'none') {
      data.scholarshipStaffId = null;
      data.scholarshipStaffName = '';
    }
    if (data.isScholarship100) {
      data.tuitionFee = 0;
      if (data.scholarshipStaffId && !data.scholarshipStaffName) {
        const staff = await Staff.findById(data.scholarshipStaffId).select('name staffId').lean().catch(() => null);
        if (staff) {
          data.scholarshipStaffName = staff.name ? `${staff.name} (${staff.staffId})` : staff.name;
        }
      }
      if (Array.isArray(data.installments)) {
        data.installments = data.installments.map(inst => {
          const amt = Number(inst.amount ?? inst.basePayable ?? 0);
          return {
            ...inst,
            discount: amt,
            discountAmount: amt,
            pendingAmount: 0,
            status: 'PAID',
          };
        });
      }
    }
    const pickedSubjects = await validateSubjectSelection(data.classId, data.sessionId, data.subjectIds);
    delete data.subjectIds;
    setClassSubjects(data, data.classId, pickedSubjects);
    const student = await Student.create(data);
    return student;
  }

  async updateStudent(id, data) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    if (!data.scholarshipStaffId || data.scholarshipStaffId === '' || data.scholarshipStaffId === 'none') {
      data.scholarshipStaffId = null;
      data.scholarshipStaffName = '';
    }
    if (data.isScholarship100) {
      data.tuitionFee = 0;
      if (data.scholarshipStaffId && !data.scholarshipStaffName) {
        const staff = await Staff.findById(data.scholarshipStaffId).select('name staffId').lean().catch(() => null);
        if (staff) {
          data.scholarshipStaffName = staff.name ? `${staff.name} (${staff.staffId})` : staff.name;
        }
      }
    }
    const current = await Student.findById(id).select('classId sessionId classSubjects installments isScholarship100').lean();
    if (!current) return null;
    // Fee plan: billed instalments (and their challans) stay as they are; only the not-yet-generated ones change
    if (Array.isArray(data.installments)) {
      const challans = await FeeChallan.find({ studentId: id, status: { $ne: 'VOID' } })
        .select('installmentId installmentNumber sessionId status arrearAllocations').lean();
      const isScholarship = data.isScholarship100 !== undefined ? Boolean(data.isScholarship100) : Boolean(current.isScholarship100);
      data.installments = mergeInstallmentPlan({
        stored: current.installments || [],
        incoming: data.installments,
        billedIds: billedInstallmentIds(current.installments || [], challans),
        isScholarship,
        classId: data.classId || current.classId,
      });
    }
    // Subjects: a class change needs the new class's subjects; a changed list re-grades that class's exams
    const classId = String(data.classId || current.classId);
    let subjectsChanged = false;
    if (data.subjectIds !== undefined || classId !== String(current.classId)) {
      if (data.subjectIds === undefined) throw badRequest("Select the student's subjects for the new class.");
      const picked = await validateSubjectSelection(classId, data.sessionId || current.sessionId, data.subjectIds);
      const before = subjectsForClass(current, classId);
      subjectsChanged = !before || before.size !== picked.length || picked.some(sid => !before.has(sid));
      data.classSubjects = setClassSubjects({ classSubjects: current.classSubjects || [] }, classId, picked).classSubjects;
    }
    delete data.subjectIds;
    let updated = await Student.findByIdAndUpdate(id, data, { new: true });
    if (Array.isArray(data.installments) && await syncStudentInstallments([id])) {
      updated = await Student.findById(id);
    }
    if (subjectsChanged) {
      const examinationService = require('./examination.service');
      for (const examId of await Exam.find({ classId }).distinct('_id')) {
        await examinationService.generateResults(examId, classId);
      }
    }
    return updated;
  }

  async deleteStudent(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
    return Student.findByIdAndDelete(id);
  }

  async updateStatus(id, status) {
    return Student.findByIdAndUpdate(id, { status }, { new: true });
  }

  async promote(
    id,
    forcePromote = false,
    targetClassId,
    targetSectionId,
    targetProgramId,
    targetSession,
    targetSessionId,
    subjectIds,
  ) {
    const student = await Student.findById(id)
      .populate('programId')
      .populate('classId')
      .populate('sectionId');

    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }
    if (!isStudentActive(student)) {
      const err = new Error(`Cannot promote inactive student (status: ${student.status || 'UNKNOWN'})`);
      err.status = 400;
      throw err;
    }

    // Check for arrears before promotion
    let outstandingAmount = 0;
    const studentClassIdStr = (student.classId?._id || student.classId || '').toString();

    // Each instalment holds its own charges only (see fee.installments.sync.js), so a carried-forward
    // (SUPERSEDED) instalment still counts: its unpaid items are the arrears on the newer challan
    const pendingInstallments = (student.installments || []).filter((inst) => {
      const instClassIdStr = (inst.classId?._id || inst.classId || '').toString();
      if (instClassIdStr && instClassIdStr !== studentClassIdStr) return false;
      const st = String(inst.status || '').toUpperCase();
      if (['SETTLED', 'VOID', 'PAID'].includes(st)) return false;
      return installmentBalance(inst) > 0;
    });

    const pendingChallans = await FeeChallan.find({
      studentId: student._id,
      status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
    }).lean();

    outstandingAmount = pendingInstallments.reduce((sum, inst) => sum + installmentBalance(inst), 0);

    if (outstandingAmount === 0 && pendingChallans.length > 0) {
      outstandingAmount = pendingChallans.reduce((sum, ch) => {
        return sum + Math.max(0, Number(ch.amount || 0) - Number(ch.paidAmount || 0));
      }, 0);
    }

    if (outstandingAmount > 0 && !forcePromote) {
      return {
        requiresConfirmation: true,
        studentInfo: {
          id: student._id.toString(),
          rollNumber: student.rollNumber,
          name: `${student.fName} ${student.lName || ''}`.trim(),
        },
        arrears: {
          outstandingAmount,
          className: student.classId?.name || 'Unknown Class',
          programName: student.programId?.name || 'Unknown Program',
          unpaidInstallments: pendingInstallments.length > 0
            ? pendingInstallments.map((inst) => ({
                installmentNumber: inst.installmentNumber,
                month: inst.month,
                balance: installmentBalance(inst),
                status: inst.status,
              }))
            : pendingChallans.map((ch) => ({
                installmentNumber: ch.installmentNumber || 1,
                month: ch.month,
                balance: Math.max(0, Number(ch.amount || 0) - Number(ch.paidAmount || 0)),
                status: ch.status,
              })),
        },
        targetClassId,
        targetSectionId,
        targetProgramId,
        targetSession,
        targetSessionId,
      };
    }

    // Proceed with promotion
    let program = student.programId;
    let nextClass;
    let matchingSection;

    if (targetProgramId) {
      const newProgram = await Program.findById(targetProgramId);
      if (!newProgram) {
        const err = new Error('Target program not found');
        err.status = 400;
        throw err;
      }
      program = newProgram;
    }

    const programClasses = await Class.find({ programId: program._id }).lean();

    if (targetClassId) {
      const targetClass = programClasses.find((c) => c._id.toString() === targetClassId.toString());
      if (!targetClass) {
        const err = new Error('Target class does not belong to the selected program');
        err.status = 400;
        throw err;
      }
      nextClass = targetClass;

      if (targetSectionId) {
        const targetSec = await Section.findById(targetSectionId).lean();
        if (targetSec) matchingSection = targetSec;
      }
    } else {
      const sortedClasses = programClasses.sort((a, b) => {
        if (a.isSemester && b.isSemester) return (a.semester ?? 0) - (b.semester ?? 0);
        if (!a.isSemester && !b.isSemester) return (a.year ?? 0) - (b.year ?? 0);
        if (a.isSemester && !b.isSemester) return 1;
        if (!a.isSemester && b.isSemester) return -1;
        return 0;
      });

      const curIdx = sortedClasses.findIndex((c) => c._id.toString() === studentClassIdStr);
      if (curIdx === -1 || curIdx >= sortedClasses.length - 1) {
        nextClass = sortedClasses[0];
      } else {
        nextClass = sortedClasses[curIdx + 1];
        if (student.sectionId?.name) {
          const sec = await Section.findOne({ classId: nextClass._id, name: student.sectionId.name }).lean();
          if (sec) matchingSection = sec;
        }
      }
    }

    if (!nextClass) {
      const err = new Error('Could not determine next class for promotion');
      err.status = 400;
      throw err;
    }

    const effectiveProgramId = targetProgramId || student.programId?._id || student.programId;
    const effectiveSessionId = targetSessionId || student.sessionId?._id || student.sessionId;
    const currentSessionIdStr = (student.sessionId?._id || student.sessionId || '').toString();
    const effectiveSessionIdStr = (effectiveSessionId?._id || effectiveSessionId || '').toString();

    if (
      studentClassIdStr === nextClass._id.toString() &&
      (!effectiveSessionIdStr || effectiveSessionIdStr === currentSessionIdStr)
    ) {
      const err = new Error(`Student ${student.rollNumber || ''} is already enrolled in ${nextClass.name}`.trim());
      err.status = 400;
      throw err;
    }

    // Roll number prefix calculation
    const oldPrefix = getPrefix(student.programId?.rollPrefix, student.classId?.rollPrefix);
    const newPrefix = getPrefix(program?.rollPrefix, nextClass?.rollPrefix);

    let updatedRollNumber = student.rollNumber;
    if (oldPrefix && updatedRollNumber && updatedRollNumber.startsWith(oldPrefix)) {
      updatedRollNumber = newPrefix + updatedRollNumber.slice(oldPrefix.length);
    }

    let effectiveSession = targetSession || student.session;

    if (effectiveSessionId && (!targetSession || targetSession === student.session)) {
      const sessionRecord = await AcademicSession.findById(effectiveSessionId).select('name').lean();
      if (sessionRecord) effectiveSession = sessionRecord.name;
    }

    // New Fees from FeeStructure
    const newFeeStructure = await FeeStructure.findOne({
      programId: effectiveProgramId,
      classId: nextClass._id
    }).lean();

    const instituteSettings = await InstituteSettings.findOne().lean();
    const globalLateFeeRate = Number(instituteSettings?.lateFeeRatePerDay ?? 0);

    const totalAmount = newFeeStructure ? newFeeStructure.totalAmount : (student.tuitionFee || 0);
    const installmentCount = newFeeStructure?.installments || student.numberOfInstallments || 1;

    let newInstallments = [];
    if (totalAmount > 0) {
      const defaultInstallmentAmount = Math.floor(totalAmount / installmentCount);
      newInstallments = Array.from({ length: installmentCount }).map((_, idx) => {
        const d = new Date();
        d.setMonth(d.getMonth() + idx + 1);
        d.setDate(10);
        const basePayable = idx === installmentCount - 1
          ? totalAmount - (defaultInstallmentAmount * (installmentCount - 1))
          : defaultInstallmentAmount;
        return {
          installmentNumber: idx + 1,
          amount: basePayable,
          basePayable,
          pendingAmount: basePayable,
          totalAmount: basePayable,
          dueDate: d,
          month: d.toLocaleString('default', { month: 'long' }),
          sessionId: effectiveSessionId,
          classId: nextClass._id,
          programId: effectiveProgramId,
          lateFeeRatePerDay: globalLateFeeRate,
          status: 'PENDING',
          paidAmount: 0
        };
      });
    }

    // The subjects the student takes in the new class (picked in the promote dialog; no carry-over)
    const pickedSubjects = await validateSubjectSelection(nextClass._id, effectiveSessionId, subjectIds);
    setClassSubjects(student, nextClass._id, pickedSubjects);

    // Academic Record Management
    if (!student.academicRecords) student.academicRecords = [];
    student.academicRecords.forEach((ar) => { ar.isCurrent = false; });
    student.academicRecords.push({
      sessionId: effectiveSessionId,
      classId: nextClass._id,
      sectionId: matchingSection ? matchingSection._id : null,
      programId: effectiveProgramId,
      rollNumber: updatedRollNumber,
      session: effectiveSession,
      isCurrent: true,
      startDate: new Date(),
      status: 'PROMOTED'
    });

    // Status History
    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'ACTIVE',
      action: 'PROMOTE',
      reason: 'Promoted to ' + nextClass.name,
      date: new Date(),
      details: {
        fromClassId: student.classId?._id || student.classId,
        toClassId: nextClass._id,
        targetProgramId: effectiveProgramId,
        targetSessionId: effectiveSessionId
      }
    });

    // Update Student Document
    student.classId = nextClass._id;
    student.sectionId = matchingSection ? matchingSection._id : null;
    student.programId = effectiveProgramId;
    student.rollNumber = updatedRollNumber;
    student.session = effectiveSession;
    student.sessionId = effectiveSessionId;
    student.tuitionFee = totalAmount;
    student.numberOfInstallments = installmentCount;
    student.status = 'ACTIVE';
    student.passedOut = false;
    student.statusDate = new Date();

    if (newInstallments.length > 0) {
      student.installments.push(...newInstallments);
    }

    await student.save();

    return {
      requiresConfirmation: false,
      promoted: true,
      student
    };
  }

  async demote(id) {
    const student = await Student.findById(id)
      .populate('programId')
      .populate('classId')
      .populate('sectionId');

    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }
    if (!isStudentActive(student)) {
      const err = new Error(`Cannot demote inactive student (status: ${student.status || 'UNKNOWN'})`);
      err.status = 400;
      throw err;
    }

    const program = student.programId;
    const programClasses = await Class.find({ programId: program._id }).lean();
    const sortedClasses = programClasses.sort((a, b) => {
      if (a.isSemester && b.isSemester) return (a.semester ?? 0) - (b.semester ?? 0);
      if (!a.isSemester && !b.isSemester) return (a.year ?? 0) - (b.year ?? 0);
      if (a.isSemester && !b.isSemester) return 1;
      if (!a.isSemester && b.isSemester) return -1;
      return 0;
    });

    const studentClassIdStr = (student.classId?._id || student.classId || '').toString();
    const curIdx = sortedClasses.findIndex((c) => c._id.toString() === studentClassIdStr);
    if (curIdx <= 0) {
      const err = new Error('Cannot demote below entry level');
      err.status = 400;
      throw err;
    }

    const prevClass = sortedClasses[curIdx - 1];
    // Back to a class the student was in: that class's subject list must already exist (never invented)
    if (!subjectsForClass(student, prevClass._id)) {
      throw badRequest(`Subjects are not set for ${prevClass.name || 'the previous class'}. Set them before demoting.`);
    }
    let matchingSection = null;
    if (student.sectionId?.name) {
      const sec = await Section.findOne({ classId: prevClass._id, name: student.sectionId.name }).lean();
      if (sec) matchingSection = sec;
    }

    // Restore previous fee structure
    const previousInstallments = (student.installments || []).filter((inst) => {
      const cIdStr = (inst.classId?._id || inst.classId || '').toString();
      return cIdStr === prevClass._id.toString();
    });

    let restoredTuitionFee = 0;
    let restoredInstallmentsCount = 0;

    if (previousInstallments.length > 0) {
      restoredTuitionFee = previousInstallments.reduce((sum, inst) => sum + Number(inst.amount || inst.basePayable || 0), 0);
      restoredInstallmentsCount = previousInstallments.length;
    } else {
      const targetFeeStructure = await FeeStructure.findOne({
        programId: program._id,
        classId: prevClass._id
      }).lean();
      restoredTuitionFee = targetFeeStructure ? targetFeeStructure.totalAmount : 0;
      restoredInstallmentsCount = targetFeeStructure ? targetFeeStructure.installments : 1;
    }

    // Roll number update
    const oldPrefix = getPrefix(student.programId?.rollPrefix, student.classId?.rollPrefix);
    const newPrefix = getPrefix(program?.rollPrefix, prevClass?.rollPrefix);

    let updatedRollNumber = student.rollNumber;
    if (oldPrefix && updatedRollNumber && updatedRollNumber.startsWith(oldPrefix)) {
      updatedRollNumber = newPrefix + updatedRollNumber.slice(oldPrefix.length);
    }

    // Academic Record Rollback
    if (student.academicRecords && student.academicRecords.length > 0) {
      student.academicRecords.sort((a, b) => new Date(b.createdAt || b.startDate) - new Date(a.createdAt || a.startDate));
      student.academicRecords[0].isCurrent = false;
      student.academicRecords[0].endDate = new Date();
      student.academicRecords[0].status = 'DEMOTED';
      if (student.academicRecords.length > 1) {
        student.academicRecords[1].isCurrent = true;
        if (student.academicRecords[1].session) {
          student.session = student.academicRecords[1].session;
        }
        if (student.academicRecords[1].sessionId) {
          student.sessionId = student.academicRecords[1].sessionId;
        }
      } else {
        student.academicRecords.push({
          sessionId: student.sessionId,
          classId: prevClass._id,
          sectionId: matchingSection ? matchingSection._id : null,
          programId: program._id,
          rollNumber: updatedRollNumber,
          session: student.session,
          isCurrent: true,
          startDate: new Date(),
          status: 'ACTIVE'
        });
      }
    }

    // Delete fee challans for the class we are LEAVING (strictly unpaid for this specific class)
    const leavingClassId = student.classId?._id || student.classId;
    const unpaidLeavingFilter = {
      studentId: student._id,
      classId: leavingClassId,
      status: { $in: ['PENDING', 'OVERDUE'] },
      $or: [{ paidAmount: 0 }, { paidAmount: { $exists: false } }, { paidAmount: null }]
    };
    // Payment flow v2 challans carry item rows: remove those with the challan (never paid, so no payments exist)
    const unpaidV2 = await FeeChallan.find({ ...unpaidLeavingFilter, paymentFlowVersion: 2 }).select('_id').lean();
    if (unpaidV2.length > 0) {
      await require('../models').FeeChallanLine.deleteMany({ challanId: { $in: unpaidV2.map(c => c._id) } });
    }
    await FeeChallan.deleteMany(unpaidLeavingFilter);

    // Remove installments for the current class from student document
    student.installments = (student.installments || []).filter((inst) => {
      const cIdStr = (inst.classId?._id || inst.classId || '').toString();
      if (cIdStr === studentClassIdStr && inst.status !== 'PAID') return false;
      return true;
    });

    // Status history
    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'ACTIVE',
      action: 'DEMOTE',
      reason: 'Demoted to ' + prevClass.name,
      date: new Date(),
      details: {
        fromClassId: studentClassIdStr,
        toClassId: prevClass._id
      }
    });

    // Update student fields
    student.classId = prevClass._id;
    student.sectionId = matchingSection ? matchingSection._id : null;
    student.rollNumber = updatedRollNumber;
    student.tuitionFee = restoredTuitionFee;
    student.numberOfInstallments = restoredInstallmentsCount;
    student.passedOut = false;
    student.status = 'ACTIVE';
    student.statusDate = new Date();

    await student.save();
    return student;
  }

  async passout(id) {
    const student = await Student.findById(id);
    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }
    if (!isStudentActive(student)) {
      const err = new Error(`Cannot pass out inactive student (status: ${student.status || 'UNKNOWN'})`);
      err.status = 400;
      throw err;
    }
    // Check for remaining arrears before allowing passout
    const unpaidInstallments = (student.installments || []).filter((inst) => {
      const st = String(inst.status || '').toUpperCase();
      if (['SETTLED', 'VOID', 'PAID'].includes(st)) return false;
      return installmentBalance(inst) > 0;
    });

    const pendingChallans = await FeeChallan.find({
      studentId: student._id,
      status: { $in: ['PENDING', 'PARTIAL', 'OVERDUE'] }
    }).lean();

    let totalOutstanding = unpaidInstallments.reduce((sum, inst) => sum + installmentBalance(inst), 0);

    if (totalOutstanding === 0 && pendingChallans.length > 0) {
      totalOutstanding = pendingChallans.reduce((sum, ch) => {
        return sum + Math.max(0, Number(ch.amount || 0) - Number(ch.paidAmount || 0));
      }, 0);
    }

    if (totalOutstanding > 0) {
      const err = new Error(`Cannot pass out student. Total outstanding: PKR ${totalOutstanding}. Please clear all dues first.`);
      err.status = 400;
      throw err;
    }

    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'GRADUATED',
      action: 'PASSOUT',
      reason: 'Passed out / Graduated',
      date: new Date(),
    });

    if (student.academicRecords && student.academicRecords.length > 0) {
      student.academicRecords.forEach((ar) => {
        if (ar.isCurrent) {
          ar.isCurrent = false;
          ar.endDate = new Date();
          ar.status = 'GRADUATED';
        }
      });
    }

    student.passedOut = true;
    student.status = 'GRADUATED';
    student.statusDate = new Date();
    student.graduationDate = new Date();

    await student.save();
    await this._deactivateStudentHostelRecords(student._id, 'Student passed out / graduated');
    return student;
  }

  async expel(id, reason) {
    const student = await Student.findById(id);
    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }
    if (!isStudentActive(student)) {
      const err = new Error(`Cannot expel inactive student (status: ${student.status || 'UNKNOWN'})`);
      err.status = 400;
      throw err;
    }

    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'EXPELLED',
      action: 'EXPEL',
      reason: reason || 'Expelled from institute',
      date: new Date(),
    });

    if (student.academicRecords && student.academicRecords.length > 0) {
      student.academicRecords.forEach((ar) => {
        if (ar.isCurrent) {
          ar.isCurrent = false;
          ar.endDate = new Date();
          ar.status = 'EXPELLED';
        }
      });
    }

    student.passedOut = true;
    student.status = 'EXPELLED';
    student.statusReason = reason || '';
    student.statusDate = new Date();

    await student.save();
    await this._deactivateStudentHostelRecords(student._id, reason || 'Student expelled');
    return student;
  }

  async struckOff(id, reason) {
    const student = await Student.findById(id);
    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }
    if (!isStudentActive(student)) {
      const err = new Error(`Cannot strike off inactive student (status: ${student.status || 'UNKNOWN'})`);
      err.status = 400;
      throw err;
    }

    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'STRUCK_OFF',
      action: 'STRUCK_OFF',
      reason: reason || 'Struck off',
      date: new Date(),
    });

    if (student.academicRecords && student.academicRecords.length > 0) {
      student.academicRecords.forEach((ar) => {
        if (ar.isCurrent) {
          ar.isCurrent = false;
          ar.endDate = new Date();
          ar.status = 'STRUCK_OFF';
        }
      });
    }

    student.passedOut = true;
    student.status = 'STRUCK_OFF';
    student.statusReason = reason || '';
    student.statusDate = new Date();

    await student.save();
    await this._deactivateStudentHostelRecords(student._id, reason || 'Student struck off');
    return student;
  }

  async rejoin(id, reason, details = {}) {
    if (typeof reason === 'object' && reason !== null) {
      const combined = { ...reason, ...(typeof details === 'object' ? details : {}) };
      reason = combined.reason || combined.remarks || 'Student rejoined';
      details = combined;
    }
    const student = await Student.findById(id)
      .populate('programId')
      .populate('classId')
      .populate('sectionId');

    if (!student) {
      const err = new Error('Student not found');
      err.status = 404;
      throw err;
    }

    const currentStatusUpper = String(student.status || '').toUpperCase();
    if (currentStatusUpper !== 'STRUCK_OFF' && currentStatusUpper !== 'EXPELLED') {
      const err = new Error('Only struck off or expelled students can re-join');
      err.status = 400;
      throw err;
    }

    const isSameClass = details.sameClass === true || details.sameClass === 'true';

    // Subjects: the same class keeps its list (it must exist); a new class needs the picked subjects
    let rejoinSubjects = null;
    if (isSameClass) {
      if (!subjectsForClass(student, student.classId)) {
        throw badRequest(`Subjects are not set for ${student.classId?.name || 'the current class'}. Set them before re-joining.`);
      }
    } else if (details.programId && details.classId) {
      rejoinSubjects = await validateSubjectSelection(details.classId, details.sessionId || student.sessionId, details.subjectIds);
    }

    if (!student.statusHistory) student.statusHistory = [];
    student.statusHistory.push({
      previousStatus: student.status,
      newStatus: 'ACTIVE',
      action: 'REJOIN',
      reason: reason || 'Re-joined institute',
      date: new Date(),
      details: {
        sameClass: isSameClass,
        newClassId: details.classId,
        newProgramId: details.programId,
        newSessionId: details.sessionId
      }
    });

    let effectiveSession = details.session || student.session;
    const effectiveSessionId = details.sessionId ? details.sessionId : null;

    if (effectiveSessionId && (!details.session || details.session === student.session)) {
      const sessionRecord = await AcademicSession.findById(effectiveSessionId).select('name').lean();
      if (sessionRecord) effectiveSession = sessionRecord.name;
    }

    student.passedOut = false;
    student.status = 'ACTIVE';
    student.statusDate = new Date();
    student.statusReason = '';
    student.session = effectiveSession;
    if (effectiveSessionId) student.sessionId = effectiveSessionId;

    if (isSameClass) {
      if (student.academicRecords && student.academicRecords.length > 0) {
        student.academicRecords.sort((a, b) => new Date(b.createdAt || b.startDate) - new Date(a.createdAt || a.startDate));
        student.academicRecords[0].isCurrent = true;
        student.academicRecords[0].endDate = null;
        student.academicRecords[0].status = 'ACTIVE';
        if (effectiveSessionId) student.academicRecords[0].sessionId = effectiveSessionId;
        if (effectiveSession) student.academicRecords[0].session = effectiveSession;
      }
    } else if (details.programId && details.classId) {
      const newProgId = details.programId;
      const newClassId = details.classId;

      const newProg = await Program.findById(newProgId).lean();
      const newCls = await Class.findById(newClassId).lean();

      // Roll number prefix calculation
      const oldPrefix = getPrefix(student.programId?.rollPrefix, student.classId?.rollPrefix);
      const newPrefix = getPrefix(newProg?.rollPrefix, newCls?.rollPrefix);

      let updatedRollNumber = student.rollNumber;
      if (oldPrefix && updatedRollNumber && updatedRollNumber.startsWith(oldPrefix)) {
        updatedRollNumber = newPrefix + updatedRollNumber.slice(oldPrefix.length);
      }

      student.programId = newProgId;
      student.classId = newClassId;
      student.sectionId = (details.sectionId && details.sectionId !== 'none') ? details.sectionId : null;
      setClassSubjects(student, newClassId, rejoinSubjects);
      student.rollNumber = updatedRollNumber;

      // Update academic records
      if (!student.academicRecords) student.academicRecords = [];
      student.academicRecords.forEach((ar) => { ar.isCurrent = false; });
      student.academicRecords.push({
        sessionId: effectiveSessionId || student.sessionId,
        classId: newClassId,
        sectionId: student.sectionId,
        programId: newProgId,
        rollNumber: updatedRollNumber,
        session: effectiveSession,
        isCurrent: true,
        startDate: new Date(),
        status: 'REJOINED'
      });
    }

    // Scholarship details update
    if (details.isScholarship100 !== undefined) {
      student.isScholarship100 = Boolean(details.isScholarship100);
      student.scholarshipStaffId = details.scholarshipStaffId || null;
      student.scholarshipStaffName = details.scholarshipStaffName || '';
      student.scholarshipAuthority = details.scholarshipAuthority || '';
      student.scholarshipAuthorityOther = details.scholarshipAuthorityOther || '';

      if (student.isScholarship100 && student.scholarshipStaffId && !student.scholarshipStaffName) {
        const staff = await Staff.findById(student.scholarshipStaffId).select('name staffId').lean().catch(() => null);
        if (staff) {
          student.scholarshipStaffName = staff.name ? `${staff.name} (${staff.staffId})` : staff.name;
        }
      }
    }

    // Fee recalculation: Lock paid/settled items, update only pending/unpaid challans & ungenerated installments
    const allStudentChallans = await FeeChallan.find({
      studentId: student._id,
      status: { $ne: 'VOID' }
    });

    const paidChallans = allStudentChallans.filter(c => c.status === 'PAID' || c.status === 'SETTLED');
    const totalAlreadyPaid = paidChallans.reduce((sum, c) => {
      const direct = Number(c.directPaidAmount ?? c.paidAmount ?? 0);
      const adv = Number(c.advanceApplied || 0);
      const settled = Number(c.settledViaArrearsAmount ?? c.settledAmount ?? 0);
      return sum + Math.max(direct + adv, settled);
    }, 0);

    const hasNewTuitionFee = details.tuitionFee !== undefined && details.tuitionFee !== null && details.tuitionFee !== '';
    const newTuitionFee = hasNewTuitionFee ? Number(details.tuitionFee) : (student.tuitionFee || 0);
    student.tuitionFee = newTuitionFee;

    const unpaidChallans = allStudentChallans.filter(c => !['PAID', 'SETTLED', 'VOID'].includes(c.status));

    if (student.isScholarship100) {
      // 100% Scholarship: set discount = basePayable for all unsettled challans and mark PAID
      for (const ch of unpaidChallans) {
        const base = Number(ch.basePayable || ch.amount || 0);
        ch.discount = base;
        ch.discountAmount = base;
        ch.grossAmount = base + Number(ch.arrearsAmount || 0) + Number(ch.headsAmount || 0);
        ch.netPayable = 0;
        ch.totalAmount = 0;
        ch.status = 'PAID';
        ch.paidAmount = 0;
        ch.paidDate = new Date();
        ch.paidBy = '100% Scholarship';
        ch.paymentMode = 'Scholarship';
        ch.isScholarship100 = true;
        await ch.save();
      }

      if (Array.isArray(student.installments)) {
        student.installments.forEach(inst => {
          if (!['PAID', 'SETTLED'].includes(inst.status)) {
            const base = Number(inst.basePayable || inst.amount || 0);
            inst.discount = base;
            inst.discountAmount = base;
            inst.pendingAmount = 0;
            inst.paidAmount = 0;
            inst.status = 'PAID';
          }
        });
      }
    } else if (hasNewTuitionFee || (!isSameClass && details.classId)) {
      const remainingBalance = Math.max(0, newTuitionFee - totalAlreadyPaid);

      const unsettledInstallments = (student.installments || []).filter(inst => {
        if (['PAID', 'SETTLED'].includes(inst.status)) return false;
        const matchingPaidChallan = paidChallans.find(c =>
          (c.installmentId && inst._id && String(c.installmentId) === String(inst._id)) ||
          (c.installmentNumber && inst.installmentNumber && Number(c.installmentNumber) === Number(inst.installmentNumber)) ||
          (c.month && inst.month && c.month.trim().toLowerCase() === inst.month.trim().toLowerCase())
        );
        return !matchingPaidChallan;
      });

      const totalUnsettledCount = unsettledInstallments.length;

      if (totalUnsettledCount > 0) {
        const perInst = Math.floor(remainingBalance / totalUnsettledCount);
        const rem = remainingBalance - (perInst * totalUnsettledCount);

        for (let idx = 0; idx < unsettledInstallments.length; idx++) {
          const inst = unsettledInstallments[idx];
          const instAmt = idx === unsettledInstallments.length - 1 ? perInst + rem : perInst;
          inst.amount = instAmt;
          inst.basePayable = instAmt;
          inst.pendingAmount = instAmt;
          inst.totalAmount = instAmt;
          inst.discount = 0;
          inst.discountAmount = 0;

          const matchingUnpaid = unpaidChallans.find(c =>
            (c.installmentId && inst._id && String(c.installmentId) === String(inst._id)) ||
            (c.installmentNumber && inst.installmentNumber && Number(c.installmentNumber) === Number(inst.installmentNumber)) ||
            (c.month && inst.month && c.month.trim().toLowerCase() === inst.month.trim().toLowerCase())
          );

          if (matchingUnpaid) {
            matchingUnpaid.basePayable = instAmt;
            matchingUnpaid.amount = instAmt;
            const arr = Number(matchingUnpaid.arrearsAmount || 0);
            const hds = Number(matchingUnpaid.headsAmount || 0);
            matchingUnpaid.grossAmount = instAmt + arr + hds;
            const disc = Number(matchingUnpaid.discountAmount || matchingUnpaid.discount || 0);
            const adv = Number(matchingUnpaid.advanceApplied || 0);
            const net = Math.max(0, matchingUnpaid.grossAmount - disc - adv);
            matchingUnpaid.netPayable = net;
            matchingUnpaid.totalAmount = net;
            await matchingUnpaid.save();
          }
        }
      }
    }

    await student.save();
    return student;
  }


  async getLatestRollNumber(prefix) {
    if (!prefix) return null;
    const cleanPrefix = prefix.trim();
    const regex = new RegExp(`^${cleanPrefix}`);
    const students = await Student.find({ rollNumber: regex }, { rollNumber: 1 }).lean();
    if (!students || students.length === 0) return null;

    let maxSeq = 0;
    let latestRollNumber = null;

    for (const s of students) {
      if (!s.rollNumber) continue;
      const match = s.rollNumber.match(/(\d{2})-(\d+)$/);
      if (match) {
        const seq = parseInt(match[2], 10);
        if (seq > maxSeq) {
          maxSeq = seq;
          latestRollNumber = s.rollNumber;
        }
      } else {
        const numMatch = s.rollNumber.match(/(\d+)$/);
        if (numMatch) {
          const seq = parseInt(numMatch[1], 10);
          if (seq > maxSeq) {
            maxSeq = seq;
            latestRollNumber = s.rollNumber;
          }
        }
      }
    }

    return latestRollNumber || students[0].rollNumber;
  }

  async getLatestRollNumbersBatch(sessionId) {
    const query = {};
    if (sessionId && sessionId !== 'all') {
      query.sessionId = sessionId;
    }
    let students = await Student.find(query, { rollNumber: 1, sessionId: 1 }).lean();
    if ((!students || students.length === 0) && query.sessionId) {
      students = await Student.find({}, { rollNumber: 1, sessionId: 1 }).lean();
    }

    const batchMap = {};

    for (const s of students) {
      if (!s.rollNumber) continue;
      const m = s.rollNumber.match(/^(.*?)(\d{2})-(\d+)$/);
      if (m) {
        const rawPrefix = m[1];
        const cleanPrefix = rawPrefix.replace(/-+$/, '');
        const yearSub = m[2];
        const seq = parseInt(m[3], 10);

        const keysToSet = [
          rawPrefix,
          cleanPrefix,
          cleanPrefix ? `${cleanPrefix}-` : '',
          `${cleanPrefix}${yearSub}-`,
          `${rawPrefix}${yearSub}-`
        ].filter(Boolean);

        for (const key of keysToSet) {
          if (!batchMap[key] || seq > (batchMap[key].maxSeq || 0)) {
            const nextSeq = seq + 1;
            const nextSuffix = `${yearSub}-${String(nextSeq).padStart(3, '0')}`;
            batchMap[key] = {
              latestRollNumber: s.rollNumber,
              yearSub,
              maxSeq: seq,
              nextSuffix,
              nextRollNumber: `${key}${nextSuffix}`,
            };
          }
        }
      }
    }

    return batchMap;
  }

  async getAttendance(studentId) {
    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) return [];
    // One record per student per day (unique index on Attendance)
    const records = await Attendance.find({ studentId, role: 'STUDENT' })
      .populate('classId')
      .populate('sectionId')
      .populate('subjectId')
      .populate('sessionId')
      .sort({ date: 1 });
    return records.map(r => ({
      ...r.toObject(),
      id: r._id.toString(),
      class: r.classId,
      section: r.sectionId,
      subject: r.subjectId,
      session: r.sessionId,
    }));
  }

  async getResults(studentId) {
    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) return [];

    // 1. Fetch generated ExamResults with populated exam and hierarchy
    const examResults = await ExamResult.find({ studentId })
      .populate({
        path: 'examId',
        populate: [
          { path: 'classId' },
          { path: 'programId' },
          { path: 'sessionId' },
          { path: 'schedule.subjectId' }
        ]
      })
      .sort({ createdAt: -1 });

    // 2. Fetch all ExamMarks for this student (only subjects they take in each exam's class)
    const studentDoc = await Student.findById(studentId).select('fName lName rollNumber classSubjects').lean();
    const allMarksRaw = await ExamMarks.find({ studentId })
      .populate('subjectId')
      .populate({
        path: 'examId',
        populate: [
          { path: 'classId' },
          { path: 'programId' },
          { path: 'sessionId' },
          { path: 'schedule.subjectId' }
        ]
      });
    const allMarks = allMarksRaw.filter(m => !m.examId?.classId || enrolledSet(studentDoc, m.examId.classId).has(String(m.subjectId?._id || m.subjectId)));

    // Group marks by examId
    const marksByExamId = new Map();
    for (const m of allMarks) {
      const eId = (m.examId?._id || m.examId)?.toString();
      if (!eId) continue;
      if (!marksByExamId.has(eId)) {
        marksByExamId.set(eId, []);
      }
      const sId = (m.subjectId?._id || m.subjectId)?.toString();
      const sName = m.subjectId?.name || (typeof m.subjectId === 'string' ? m.subjectId : 'Subject');
      marksByExamId.get(eId).push({
        id: (m._id || m.id)?.toString(),
        subjectId: sId,
        subjectName: sName,
        subject: sName,
        totalMarks: Number(m.totalMarks) || 100,
        obtainedMarks: m.isAbsent ? 0 : Number(m.obtainedMarks || 0),
        isAbsent: !!m.isAbsent,
        percentage: (Number(m.totalMarks) || 100) > 0
          ? Math.round(((m.isAbsent ? 0 : Number(m.obtainedMarks || 0)) / (Number(m.totalMarks) || 100)) * 100)
          : 0,
      });
    }

    const processedExamIds = new Set();
    const formattedResults = [];

    // Process existing ExamResults
    for (const res of examResults) {
      const eId = (res.examId?._id || res.examId)?.toString();
      if (eId) processedExamIds.add(eId);

      const examObj = res.examId && typeof res.examId === 'object' ? res.examId : null;
      const attachedMarks = eId ? (marksByExamId.get(eId) || []) : [];

      formattedResults.push({
        id: (res._id || res.id)?.toString(),
        _id: res._id,
        studentId: (res.studentId?._id || res.studentId)?.toString(),
        examId: eId,
        exam: examObj ? {
          id: (examObj._id || examObj.id)?.toString(),
          _id: examObj._id,
          examName: examObj.examName,
          session: examObj.session || examObj.sessionId?.name || '',
          sessionId: examObj.sessionId,
          class: examObj.classId,
          classId: examObj.classId,
          program: examObj.programId,
          programId: examObj.programId,
          type: examObj.type,
          startDate: examObj.startDate,
          endDate: examObj.endDate,
        } : null,
        totalMarks: Number(res.totalMarks || 0),
        obtainedMarks: Number(res.obtainedMarks || 0),
        percentage: Number(res.percentage || 0),
        gpa: res.gpa,
        grade: res.grade,
        position: res.position,
        remarks: res.remarks || '',
        marks: attachedMarks,
        createdAt: res.createdAt,
      });
    }

    // Process exams that have marks but no generated ExamResult yet
    for (const [eId, marksList] of marksByExamId.entries()) {
      if (processedExamIds.has(eId)) continue;

      const firstMark = allMarks.find(m => (m.examId?._id || m.examId)?.toString() === eId);
      const examObj = firstMark?.examId && typeof firstMark.examId === 'object' ? firstMark.examId : null;

      // Same rules as official results (no built-in grade bands)
      const examinationService = require('./examination.service');
      const examMarks = allMarks.filter(m => (m.examId?._id || m.examId)?.toString() === eId);
      const scheme = examObj ? await examinationService.resolveGradeSchemeForExam(examObj) : null;
      const { totalMarks, obtainedMarks, percentage, grade, gpa } =
        examinationService.evaluateStudentMarks(examMarks, examObj, scheme, examObj?.programId?.level || null);

      formattedResults.push({
        id: `synthetic-${eId}`,
        studentId: studentId.toString(),
        examId: eId,
        exam: examObj ? {
          id: (examObj._id || examObj.id)?.toString(),
          _id: examObj._id,
          examName: examObj.examName,
          session: examObj.session || examObj.sessionId?.name || '',
          sessionId: examObj.sessionId,
          class: examObj.classId,
          classId: examObj.classId,
          program: examObj.programId,
          programId: examObj.programId,
          type: examObj.type,
          startDate: examObj.startDate,
          endDate: examObj.endDate,
        } : null,
        totalMarks,
        obtainedMarks,
        percentage,
        grade,
        gpa,
        remarks: 'Preliminary marks',
        marks: marksList,
        createdAt: firstMark?.createdAt || new Date(),
      });
    }

    return formattedResults.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  }

  // Admission Conversion Report (Inquiries -> Admitted Students Audit)
  async getAdmissionConversionReport(filters = {}) {
    const inquiryQuery = {};

    // 1. Session Filter (defaults to active session if not provided, or 'all')
    const rawSession = filters.sessionId || filters.session;
    let selectedSessionIds = [];

    if (rawSession && rawSession !== 'all') {
      if (Array.isArray(rawSession)) {
        selectedSessionIds = rawSession;
      } else if (typeof rawSession === 'string') {
        selectedSessionIds = rawSession.split(',').map(s => s.trim()).filter(Boolean);
      }
    } else if (!rawSession || rawSession === 'active') {
      // Default to active session
      const activeSession = await AcademicSession.findOne({ isActive: true }).lean();
      if (activeSession) {
        selectedSessionIds = [activeSession._id.toString()];
      }
    }

    if (selectedSessionIds.length > 0 && !selectedSessionIds.includes('all')) {
      const validSessionIds = selectedSessionIds
        .filter(id => mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id));
      if (validSessionIds.length > 0) {
        inquiryQuery.sessionId = { $in: validSessionIds };
      }
    }

    // 2. Date Range Filters (From - To dates on inquiry creation date)
    const startDate = filters.from || filters.startDate;
    const endDate = filters.to || filters.endDate;
    if (startDate || endDate) {
      inquiryQuery.createdAt = {};
      if (startDate) {
        const s = new Date(startDate);
        s.setHours(0, 0, 0, 0);
        inquiryQuery.createdAt.$gte = s;
      }
      if (endDate) {
        const e = new Date(endDate);
        e.setHours(23, 59, 59, 999);
        inquiryQuery.createdAt.$lte = e;
      }
    }

    // 3. Inquiry Type Filter (multiple selection support)
    const rawType = filters.inquiryType || filters.type;
    if (rawType && rawType !== 'all') {
      const types = (Array.isArray(rawType) ? rawType : String(rawType).split(','))
        .map(t => t.trim())
        .filter(Boolean);
      if (types.length > 0 && !types.includes('all')) {
        inquiryQuery.inquiryType = {
          $in: types.map(t => new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'))
        };
      }
    }

    // 4. Gender Filter (multiple selection support)
    const rawGender = filters.gender;
    if (rawGender && rawGender !== 'all') {
      const genders = (Array.isArray(rawGender) ? rawGender : String(rawGender).split(','))
        .map(g => g.trim())
        .filter(Boolean);
      if (genders.length > 0 && !genders.includes('all')) {
        inquiryQuery.gender = {
          $in: genders.map(g => new RegExp(`^${g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'))
        };
      }
    }

    // 5. Prospectus Sold Filter (optional)
    const rawProspectus = filters.prospectusSold;
    if (rawProspectus !== undefined && rawProspectus !== null && rawProspectus !== '' && rawProspectus !== 'all') {
      const pVals = (Array.isArray(rawProspectus) ? rawProspectus : String(rawProspectus).split(','))
        .map(v => String(v).trim().toLowerCase())
        .filter(Boolean);

      const hasSold = pVals.includes('true') || pVals.includes('sold') || pVals.includes('yes');
      const hasUnsold = pVals.includes('false') || pVals.includes('not_sold') || pVals.includes('unsold') || pVals.includes('no');

      if (hasSold && !hasUnsold) {
        inquiryQuery.prospectusSold = true;
      } else if (hasUnsold && !hasSold) {
        inquiryQuery.$or = [
          { prospectusSold: false },
          { prospectusSold: { $exists: false } },
          { prospectusSold: null }
        ];
      }
    }

    // 6. Program Filter (optional)
    const rawProgram = filters.programId || filters.programInterest || filters.program;
    if (rawProgram && rawProgram !== 'all') {
      const programIds = (Array.isArray(rawProgram) ? rawProgram : String(rawProgram).split(','))
        .map(p => p.trim())
        .filter(p => mongoose.Types.ObjectId.isValid(p))
        .map(p => new mongoose.Types.ObjectId(p));
      if (programIds.length > 0) {
        inquiryQuery.programInterest = { $in: programIds };
      }
    }

    // 7. Staff / Officer Filter (assigned to inquiry, converted, or student officer)
    const rawOfficer = filters.officerId || filters.staffId || filters.assignedOfficerId;
    if (rawOfficer && rawOfficer !== 'all') {
      const officerIds = (Array.isArray(rawOfficer) ? rawOfficer : String(rawOfficer).split(','))
        .map(o => o.trim())
        .filter(o => mongoose.Types.ObjectId.isValid(o))
        .map(o => new mongoose.Types.ObjectId(o));
      if (officerIds.length > 0) {
        const matchedStudents = await Student.find({ assignedOfficerId: { $in: officerIds } })
          .select('inquiryId parentOrGuardianPhone studentCnic')
          .lean();
        const studentInqIds = matchedStudents.map(s => s.inquiryId).filter(Boolean);
        const studentPhones = matchedStudents.map(s => s.parentOrGuardianPhone).filter(Boolean);
        const studentCnics = matchedStudents.map(s => s.studentCnic).filter(Boolean);

        inquiryQuery.$and = inquiryQuery.$and || [];
        inquiryQuery.$and.push({
          $or: [
            { assignedOfficerId: { $in: officerIds } },
            ...(studentInqIds.length > 0 ? [{ _id: { $in: studentInqIds } }] : []),
            ...(studentPhones.length > 0 ? [{ contactNumber: { $in: studentPhones } }] : []),
            ...(studentCnics.length > 0 ? [{ studentCnic: { $in: studentCnics } }] : []),
          ],
        });
      }
    }

    // 8. Search Filter (studentName, fatherName, contact, CNIC, email)
    const search = (filters.search || filters.searchQuery || '').trim();
    if (search) {
      const qRegex = buildFlexibleWhitespaceRegex(search);
      const searchOrBranches = [
        { studentName: qRegex },
        { fatherName: qRegex },
        { contactNumber: qRegex },
        { studentCnic: qRegex },
        { fatherCnic: qRegex },
        { email: qRegex },
        { referenceBody: qRegex },
      ];

      const studentSearchCond = buildStudentSearchCondition(search);
      if (studentSearchCond) {
        const matchedStudents = await Student.find(studentSearchCond)
          .select('inquiryId parentOrGuardianPhone studentCnic')
          .lean();
        const matchedInquiryIds = matchedStudents.map((s) => s.inquiryId).filter(Boolean);
        const matchedPhones = matchedStudents.map((s) => s.parentOrGuardianPhone).filter(Boolean);
        const matchedCnics = matchedStudents.map((s) => s.studentCnic).filter(Boolean);

        if (matchedInquiryIds.length > 0) {
          searchOrBranches.push({ _id: { $in: matchedInquiryIds } });
        }
        if (matchedPhones.length > 0) {
          searchOrBranches.push({ contactNumber: { $in: matchedPhones } });
        }
        if (matchedCnics.length > 0) {
          searchOrBranches.push({ studentCnic: { $in: matchedCnics } });
        }
      }

      inquiryQuery.$and = inquiryQuery.$and || [];
      inquiryQuery.$and.push({ $or: searchOrBranches });
    }

    // Query matching inquiries
    const inquiries = await FrontOfficeInquiry.find(inquiryQuery)
      .populate('programInterest', 'name')
      .populate('sessionId', 'name isActive')
      .populate('assignedOfficerId', 'name staffId')
      .sort({ createdAt: -1 })
      .lean();

    // Query linked students by inquiryId
    const inquiryIds = inquiries.map(i => i._id);
    const linkedStudents = await Student.find({ inquiryId: { $in: inquiryIds } })
      .populate('programId', 'name')
      .populate('classId', 'name')
      .populate('sectionId', 'name')
      .populate('sessionId', 'name')
      .populate('assignedOfficerId', 'name staffId')
      .lean();

    const studentMap = new Map();
    for (const s of linkedStudents) {
      if (s.inquiryId) {
        studentMap.set(s.inquiryId.toString(), s);
      }
    }

    // Secondary match: for inquiries marked APPROVED or having phone/CNIC match where inquiryId was unlinked
    const unlinkedApproved = inquiries.filter(i => !studentMap.has(i._id.toString()) && i.status === 'APPROVED');
    if (unlinkedApproved.length > 0) {
      const phones = unlinkedApproved.map(i => i.contactNumber).filter(Boolean);
      const cnics = unlinkedApproved.map(i => i.studentCnic).filter(Boolean);
      if (phones.length > 0 || cnics.length > 0) {
        const fallbackStudents = await Student.find({
          $or: [
            { parentOrGuardianPhone: { $in: phones } },
            { studentCnic: { $in: cnics } },
          ],
        })
          .populate('programId', 'name')
          .populate('classId', 'name')
          .populate('sectionId', 'name')
          .populate('sessionId', 'name')
          .lean();

        for (const fs of fallbackStudents) {
          const match = unlinkedApproved.find(
            i =>
              (i.studentCnic && fs.studentCnic && i.studentCnic === fs.studentCnic) ||
              (i.contactNumber && fs.parentOrGuardianPhone && i.contactNumber === fs.parentOrGuardianPhone)
          );
          if (match && !studentMap.has(match._id.toString())) {
            studentMap.set(match._id.toString(), fs);
          }
        }
      }
    }

    // Aggregate statistics and format records
    let convertedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;
    let prospectusSoldCount = 0;
    let totalProspectusRevenue = 0;

    let allRecords = [];

    for (const inq of inquiries) {
      const inqIdStr = inq._id.toString();
      const student = studentMap.get(inqIdStr);
      const isConverted = Boolean(student);

      let conversionStatus = 'PENDING';
      if (isConverted) {
        conversionStatus = 'CONVERTED';
        convertedCount++;
      } else if (inq.status === 'REJECTED') {
        conversionStatus = 'REJECTED';
        rejectedCount++;
      } else {
        conversionStatus = 'PENDING';
        pendingCount++;
      }

      const isProspectusSold = Boolean(inq.prospectusSold);
      const prospectusFee = Number(inq.prospectusFee || 0);

      if (isProspectusSold) {
        prospectusSoldCount++;
        totalProspectusRevenue += prospectusFee;
      }

      // Compute turnaround duration in days between initial inquiry and student admission
      let daysToConversion = null;
      if (isConverted && (student.admissionDate || student.createdAt)) {
        const inqDate = new Date(inq.createdAt);
        const admDate = new Date(student.admissionDate || student.createdAt);
        const diffMs = admDate.getTime() - inqDate.getTime();
        daysToConversion = Math.max(0, Math.round(diffMs / (1000 * 60 * 60 * 24)));
      }

      const rawInqType = (inq.inquiryType || 'General').trim();
      const inqTypeFormatted = rawInqType.length > 1
        ? rawInqType.charAt(0).toUpperCase() + rawInqType.slice(1).toLowerCase()
        : rawInqType;

      allRecords.push({
        inquiryId: inqIdStr,
        inquiryDate: inq.createdAt,
        studentName: inq.studentName || '—',
        fatherName: inq.fatherName || '—',
        contactNumber: inq.contactNumber || '—',
        studentCnic: inq.studentCnic || '—',
        fatherCnic: inq.fatherCnic || '—',
        email: inq.email || '—',
        address: inq.address || '—',
        gender: inq.gender || '—',
        inquiryType: inqTypeFormatted,
        programInterest: inq.programInterest?.name || '—',
        programInterestId: inq.programInterest?._id?.toString() || null,
        sessionName: inq.sessionId?.name || '—',
        sessionId: inq.sessionId?._id?.toString() || null,
        prospectusSold: isProspectusSold,
        prospectusFee,
        prospectusReceipt: inq.prospectusReceipt || '—',
        inquiryStatus: inq.status || 'NEW',
        assignedOfficerId: inq.assignedOfficerId?._id?.toString() || inq.assignedOfficerId?.toString() || student?.assignedOfficerId?._id?.toString() || student?.assignedOfficerId?.toString() || null,
        assignedOfficerName: inq.assignedOfficerId?.name || inq.assignedOfficerName || student?.assignedOfficerId?.name || student?.assignedOfficerName || '—',
        isConverted,
        conversionStatus,
        daysToConversion,
        studentDetails: student ? {
          studentId: student._id.toString(),
          rollNumber: student.rollNumber || '—',
          fullName: [student.fName, student.lName].map(p => String(p || '').trim()).filter(Boolean).join(' ') || student.rollNumber,
          admissionDate: student.admissionDate || student.createdAt,
          programName: student.programId?.name || '—',
          className: student.classId?.name || '—',
          sectionName: student.sectionId?.name || '—',
          sessionName: student.sessionId?.name || student.session || '—',
          tuitionFee: Number(student.tuitionFee || 0),
          assignedOfficerId: student.assignedOfficerId?._id?.toString() || student.assignedOfficerId?.toString() || null,
          assignedOfficerName: student.assignedOfficerName || inq.assignedOfficerId?.name || inq.assignedOfficerName || '—',
        } : null,
      });
    }

    // Optional status post-filtering (if user filtered by conversionStatus dropdown: CONVERTED, PENDING, REJECTED)
    let filteredRecords = allRecords;
    const rawConvStatus = filters.conversionStatus || filters.status;
    if (rawConvStatus && rawConvStatus !== 'all') {
      const targetStatuses = (Array.isArray(rawConvStatus) ? rawConvStatus : String(rawConvStatus).split(','))
        .map(s => s.trim().toUpperCase())
        .filter(Boolean);
      if (targetStatuses.length > 0 && !targetStatuses.includes('ALL')) {
        filteredRecords = allRecords.filter(r => targetStatuses.includes(r.conversionStatus));
      }
    }

    // Distinct inquiry types in database for dynamic dropdown options (deduplicated case-insensitively)
    const distinctTypes = await FrontOfficeInquiry.distinct('inquiryType');
    const typeMap = new Map();
    const defaultTypes = [
      'Physical',
      'Walk-in',
      'Phone Call',
      'Social Media',
      'Online',
      'Website',
      'Referral',
    ];
    for (const t of [...defaultTypes, ...(distinctTypes || [])]) {
      if (!t || typeof t !== 'string') continue;
      const clean = t.trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (!typeMap.has(lower)) {
        const formatted = clean.length > 1
          ? clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase()
          : clean;
        typeMap.set(lower, formatted);
      }
    }
    const availableInquiryTypes = Array.from(typeMap.values()).sort();

    // Available officers from records
    const officerMap = new Map();
    for (const r of allRecords) {
      if (r.assignedOfficerId && r.assignedOfficerName && r.assignedOfficerName !== '—') {
        if (!officerMap.has(r.assignedOfficerId)) {
          officerMap.set(r.assignedOfficerId, {
            value: r.assignedOfficerId,
            label: r.assignedOfficerName,
          });
        }
      }
    }
    const availableOfficers = Array.from(officerMap.values());

    const totalInquiries = allRecords.length;
    const conversionRate = totalInquiries > 0 ? Number(((convertedCount / totalInquiries) * 100).toFixed(1)) : 0;

    const summary = {
      totalInquiries,
      convertedCount,
      pendingCount,
      rejectedCount,
      conversionRate,
      prospectusSoldCount,
      totalProspectusRevenue,
      availableInquiryTypes,
      availableOfficers,
      displayCount: filteredRecords.length,
    };

    return { records: filteredRecords, summary };
  }
}

module.exports = new StudentService();
