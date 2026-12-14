const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const models = require('../src/models');
const studentService = require('../src/services/student.service');
const admissionsReports = require('../src/services/reports/admissions.reports');
const studentsReports = require('../src/services/reports/students.reports');

function makeChain(resolvedValue) {
  const chain = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: () => Promise.resolve(resolvedValue),
    distinct: () => Promise.resolve(resolvedValue),
    exec: () => Promise.resolve(resolvedValue),
    then: (resolve, reject) => Promise.resolve(resolvedValue).then(resolve, reject),
  };
  return chain;
}

describe('Admissions & Students Report Builders (Pages 2–10)', () => {
  const restorations = [];

  function stubMethod(target, method, replacement) {
    const hadOwn = Object.prototype.hasOwnProperty.call(target, method);
    const original = target[method];
    target[method] = replacement;
    restorations.push(() => {
      if (hadOwn) target[method] = original;
      else delete target[method];
    });
  }

  afterEach(() => {
    while (restorations.length > 0) {
      restorations.pop()();
    }
  });

  const superUser = { id: new mongoose.Types.ObjectId().toString(), role: 'SUPER_ADMIN', name: 'Admin' };
  const restrictedUser = { id: new mongoose.Types.ObjectId().toString(), role: 'STAFF', name: 'Staff' };

  function stubCommonRefs({ sessions = [], programs = [], classes = [], sections = [], userDoc = null } = {}) {
    stubMethod(models.AcademicSession, 'findOne', () => makeChain(sessions[0] || null));
    stubMethod(models.AcademicSession, 'findById', () => makeChain(sessions[0] || null));
    stubMethod(models.AcademicSession, 'find', () => makeChain(sessions));
    stubMethod(models.Program, 'find', () => makeChain(programs));
    stubMethod(models.Class, 'find', () => makeChain(classes));
    stubMethod(models.Section, 'find', () => makeChain(sections));
    stubMethod(models.User, 'findById', () => makeChain(userDoc || { _id: restrictedUser.id, role: 'STAFF', permissions: {} }));
    stubMethod(models.ActivityLog, 'create', () => Promise.resolve({}));
    // Challan items (the 360 profile reads fee money from them); tests that need items stub FeeChallanLine again
    stubMethod(models.FeeChallanLine, 'find', () => makeChain([]));
    stubMethod(models.ExtraChallanLine, 'find', () => makeChain([]));
    stubMethod(models.HostelChallanLine, 'find', () => makeChain([]));
    stubMethod(models.FeeHead, 'find', () => makeChain([]));
  }

  const line = (challanId, kind, billed, discount, paid) => ({ challanId, kind, billed, discount, paid });

  it('registers active admissions report keys without any campus field', () => {
    const expectedAdmissions = [
      'admissions-inquiry-register',
      'admissions-enrollment-summary',
      'admissions-source-conversion',
      'admissions-missing-documents',
    ];
    const expectedStudents = [
      'students-master-register',
      'students-class-strength',
      'students-profile-360',
      'students-status-movement',
      'students-performance',
    ];

    assert.deepStrictEqual(admissionsReports.CATALOG.map((d) => d.key), expectedAdmissions);
    assert.deepStrictEqual(studentsReports.CATALOG.map((d) => d.key), expectedStudents);

    expectedAdmissions.forEach((k, idx) => {
      assert.strictEqual(typeof admissionsReports.HANDLERS[k], 'function');
      assert(!JSON.stringify(admissionsReports.CATALOG[idx]).toLowerCase().includes('campus'));
    });
    expectedStudents.forEach((k, idx) => {
      assert.strictEqual(typeof studentsReports.HANDLERS[k], 'function');
      assert.strictEqual(studentsReports.CATALOG[idx].pageNumber, k === 'students-performance' ? 57 : idx + 7);
      assert(!JSON.stringify(studentsReports.CATALOG[idx]).toLowerCase().includes('campus'));
    });

    assert.strictEqual(typeof admissionsReports.ACTIONS['admissions-update-inquiry-stage'], 'function');
    assert.strictEqual(typeof admissionsReports.ACTIONS['admissions-verify-missing-doc'], 'function');
  });

  it('Admissions inline actions reject invalid 400/404 payloads cleanly', async () => {
    stubCommonRefs();
    await assert.rejects(
      () => admissionsReports.ACTIONS['admissions-update-inquiry-stage']({ inquiryId: 'bad-id' }, { reqUser: superUser }),
      (err) => err.statusCode === 400
    );
    stubMethod(models.FrontOfficeInquiry, 'findById', () => Promise.resolve(null));
    stubMethod(models.Student, 'findById', () => makeChain(null));
    stubMethod(models.Student, 'findOne', () => makeChain(null));
    await assert.rejects(
      () => admissionsReports.ACTIONS['admissions-update-inquiry-stage']({ inquiryId: new mongoose.Types.ObjectId().toString() }, { reqUser: superUser }),
      (err) => err.statusCode === 404
    );
    await assert.rejects(
      () => admissionsReports.ACTIONS['admissions-verify-missing-doc']({ inquiryId: new mongoose.Types.ObjectId().toString(), docKey: 'cnic' }, { reqUser: superUser }),
      (err) => err.statusCode === 404
    );
  });

  it('Page 2: admissions-inquiry-register computes KPIs, overdue followUps, and filters', async () => {
    const progId = new mongoose.Types.ObjectId();
    const inq1 = new mongoose.Types.ObjectId();
    const inq2 = new mongoose.Types.ObjectId();
    const inq3 = new mongoose.Types.ObjectId();
    const stu1 = new mongoose.Types.ObjectId();

    const sampleInqs = [
      {
        _id: inq1,
        studentName: 'Ali Khan',
        programInterest: { _id: progId, name: 'FSc Pre-Medical' },
        inquiryType: 'Website',
        assignedOfficerName: 'Sara',
        status: 'APPROVED',
        applicationStatus: 'APPROVED',
        followUps: [{ date: new Date(), status: 'COMPLETED' }],
        createdAt: new Date(),
      },
      {
        _id: inq2,
        studentName: 'Zainab Bibi',
        programInterest: { _id: progId, name: 'FSc Pre-Medical' },
        inquiryType: 'walk-in',
        status: 'NEW',
        applicationStatus: 'SUBMITTED',
        followUps: [],
        followUpDate: new Date(Date.now() - 3 * 86400000),
        createdAt: new Date(),
      },
      {
        _id: inq3,
        studentName: 'Hamza Tariq',
        programInterest: { _id: progId, name: 'FSc Pre-Medical' },
        inquiryType: '',
        status: 'NEW',
        followUps: [],
        createdAt: new Date(),
      },
    ];

    stubCommonRefs({ programs: [{ _id: progId, name: 'FSc Pre-Medical' }] });
    stubMethod(models.FrontOfficeInquiry, 'find', (q = {}) => {
      let filtered = sampleInqs;
      if (q.inquiryType) {
        filtered = filtered.filter((i) => String(i.inquiryType || '').toLowerCase() === String(q.inquiryType).toLowerCase());
      }
      return makeChain(filtered);
    });
    stubMethod(models.Student, 'find', () =>
      makeChain([{ _id: stu1, inquiryId: inq1, status: 'ACTIVE', rollNumber: 'FSC-01' }])
    );

    const res = await admissionsReports.HANDLERS['admissions-inquiry-register']({}, superUser);
    assert.strictEqual(res.kpis.length, 4);
    assert.strictEqual(res.kpis[0].label, 'Total Inquiries');
    assert.strictEqual(res.kpis[0].value, '3'); // Total
    assert.strictEqual(res.kpis[1].label, 'Contacted');
    assert.strictEqual(res.kpis[1].value, '1'); // Contacted
    assert.strictEqual(res.kpis[2].label, 'Follow-up Due');
    assert.strictEqual(res.kpis[3].label, 'Enrolled');
    assert.strictEqual(res.kpis[3].value, '1'); // Enrolled
    assert.strictEqual(res.rows.length, 3);
    assert.strictEqual(res.rows[0].statusLabel, 'Enrolled');
    assert.strictEqual(res.rows[1].followUpOverdueDays >= 3, true);

    const webOnly = await admissionsReports.HANDLERS['admissions-inquiry-register']({ source: 'Website' }, superUser);
    assert.strictEqual(webOnly.rows.length, 1);
    assert.strictEqual(webOnly.rows[0].studentName, 'Ali Khan');
  });

  it('Page 3: admissions-enrollment-summary deduplicates _id and excludes CANCELLED/non-active from KPI', async () => {
    const p1 = new mongoose.Types.ObjectId();
    const p2 = new mongoose.Types.ObjectId();
    const p3 = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const s3 = new mongoose.Types.ObjectId();

    stubCommonRefs({
      programs: [
        { _id: p1, name: 'FSc Pre-Engineering' },
        { _id: p2, name: 'ICS' },
        { _id: p3, name: 'FA Humanities' },
      ],
    });
    stubMethod(models.Student, 'find', () =>
      makeChain([
        { _id: s1, fName: 'A', lName: '1', rollNumber: 'R1', status: 'ACTIVE', passedOut: false, programId: { _id: p1, name: 'FSc Pre-Engineering' }, classId: { name: '1st Year' }, gender: 'Male' },
        { _id: s1, fName: 'A', lName: '1', rollNumber: 'R1', status: 'ACTIVE', passedOut: false, programId: { _id: p1, name: 'FSc Pre-Engineering' }, classId: { name: '1st Year' }, gender: 'Male' }, // duplicate
        { _id: s2, fName: 'B', lName: '2', rollNumber: 'R2', status: 'CANCELLED', passedOut: false, programId: { _id: p2, name: 'ICS' }, classId: { name: '1st Year' }, gender: 'Female' },
        { _id: s3, fName: 'C', lName: '3', rollNumber: 'R3', status: 'GRADUATED', passedOut: true, programId: { _id: p2, name: 'ICS' }, classId: { name: '2nd Year' }, gender: 'Male' },
      ])
    );

    const res = await admissionsReports.HANDLERS['admissions-enrollment-summary']({}, superUser);
    assert.strictEqual(res.rows.length, 3); // deduplicated from 4 to 3
    assert.strictEqual(res.kpis[0].label, 'Total Enrolled');
    assert.strictEqual(res.kpis[0].value, '1'); // strictly 1 active; CANCELLED & GRADUATED excluded
    assert.strictEqual(res.kpis[1].label, 'FSc Pre-Engineering');
    assert.strictEqual(res.kpis[1].value, '1');
  });

  it('Page 4: admissions-source-conversion groups channels and emits chart + rows', async () => {
    stubCommonRefs({});
    stubMethod(studentService, 'getAdmissionConversionReport', async () => ({
      records: [
        { inquiryId: '1', inquiryDate: new Date(), studentName: 'A', programInterest: 'ICS', inquiryType: 'Facebook', isConverted: true, prospectusSold: true, prospectusFee: 500, conversionStatus: 'CONVERTED' },
        { inquiryId: '2', inquiryDate: new Date(), studentName: 'B', programInterest: 'ICS', inquiryType: 'Physical', isConverted: false, prospectusSold: false, conversionStatus: 'PENDING' },
      ],
      summary: {
        totalInquiries: 2,
        convertedCount: 1,
        prospectusSoldCount: 1,
        conversionRate: 50,
      },
    }));

    const res = await admissionsReports.HANDLERS['admissions-source-conversion']({}, superUser);
    assert.strictEqual(res.kpis[0].label, 'Total Inquiries');
    assert.strictEqual(res.kpis[0].value, '2'); // Inquiries
    assert.strictEqual(res.kpis[1].label, 'Prospectus Sold');
    assert.strictEqual(res.kpis[1].value, '1');
    assert.strictEqual(res.kpis[2].label, 'Converted (Admissions)');
    assert.strictEqual(res.kpis[2].value, '1'); // Enrolled
    assert.strictEqual(res.kpis[3].label, 'Conversion Rate');
    assert.strictEqual(res.kpis[3].value, '50%');
    assert.strictEqual(res.charts.length, 1);
    assert.strictEqual(res.charts[0].type, 'bar');
    assert.strictEqual(res.rows.length, 2);
  });

  it('Page 5: admissions-missing-documents evaluates student required documents by level', async () => {
    const inq1 = new mongoose.Types.ObjectId();
    const stu1 = new mongoose.Types.ObjectId();
    const stu2 = new mongoose.Types.ObjectId();
    const progId = new mongoose.Types.ObjectId();

    stubCommonRefs({});
    stubMethod(models.Student, 'find', () =>
      makeChain([
        {
          _id: stu1,
          fName: 'Empty',
          lName: 'Docs',
          programId: { _id: progId, name: 'FSc Pre-Medical', level: 'INTERMEDIATE' },
          documents: {}, // missing 4 mandatory docs
          status: 'ACTIVE',
          admissionDate: new Date(),
        },
        {
          _id: stu2,
          fName: 'Complete',
          lName: 'Docs',
          programId: { _id: progId, name: 'FSc Pre-Medical', level: 'INTERMEDIATE' },
          documents: { formB: true, fatherCnic: true, dmcMatric: true, pictures: true },
          status: 'ACTIVE',
          admissionDate: new Date(),
        },
      ])
    );

    const res = await admissionsReports.HANDLERS['admissions-missing-documents']({}, superUser);
    assert.strictEqual(res.kpis[0].label, 'Total Students');
    assert.strictEqual(res.kpis[0].value, '2'); // Total Students
    assert.strictEqual(res.kpis[1].label, 'Complete Files');
    assert.strictEqual(res.kpis[1].value, '1'); // Complete files (stu2)
    assert.strictEqual(res.kpis[2].label, 'Incomplete Files');
    assert.strictEqual(res.kpis[2].value, '1'); // Incomplete files (stu1)
    assert.strictEqual(res.kpis[3].label, 'Missing Documents');
    assert.strictEqual(res.kpis[3].value, '4'); // 4 mandatory docs missing for stu1
    assert.strictEqual(res.rows.length, 2);

    // Verify action seeds empty Student.documents map so other 4 remain false
    const fakeStuDoc = {
      _id: stu1,
      documents: new Map(),
      saved: false,
      async save() { this.saved = true; },
    };
    stubMethod(models.Student, 'findById', () => Promise.resolve(fakeStuDoc));
    const actionRes = await admissionsReports.ACTIONS['admissions-verify-missing-doc'](
      { studentId: String(stu1), docKey: 'photograph', status: 'COMPLETE' },
      { reqUser: superUser }
    );
    assert.strictEqual(actionRes.ok, true);
    assert.strictEqual(fakeStuDoc.saved, true);
    assert.strictEqual(fakeStuDoc.documents.get('photograph'), true);
    assert.strictEqual(fakeStuDoc.documents.get('cnicCopy'), false);
    assert.strictEqual(fakeStuDoc.documents.size, 5);

    // Verify inquiry stage update action
    const fakeInqDoc = {
      _id: inq1,
      studentName: 'Inquiry Applicant',
      status: 'NEW',
      applicationStatus: 'INQUIRY',
      followUps: [],
      async save() { this.saved = true; },
    };
    stubMethod(models.FrontOfficeInquiry, 'findById', () => Promise.resolve(fakeInqDoc));
    const stageRes = await admissionsReports.ACTIONS['admissions-update-inquiry-stage'](
      { inquiryId: String(inq1), applicationStatus: 'APPROVED', followUpRemarks: 'Docs checked' },
      { reqUser: superUser }
    );
    assert.strictEqual(stageRes.ok, true);
    assert.strictEqual(fakeInqDoc.status, 'APPROVED');
    assert.strictEqual(fakeInqDoc.followUps.length, 1);
  });

  it('Page 7: students-master-register defaults to all statuses, includes referral column, and masks phone when unauthorized', async () => {
    const p1 = new mongoose.Types.ObjectId();
    let capturedQuery = null;

    stubCommonRefs({ programs: [{ _id: p1, name: 'ICS' }] });
    stubMethod(models.Student, 'find', (q) => {
      capturedQuery = q;
      return makeChain([
        {
          _id: new mongoose.Types.ObjectId(),
          rollNumber: 'ICS-01',
          fName: 'Ayesha',
          lName: 'Noor',
          gender: 'Female',
          parentOrGuardianPhone: '03001234567',
          programId: { _id: p1, name: 'ICS' },
          classId: { name: '1st Year' },
          sectionId: { name: 'A' },
          scholarshipStaffName: 'Prof. Tariq (ST-101)',
          scholarshipAuthority: 'WWF',
          status: 'ACTIVE',
        },
      ]);
    });

    const restricted = await studentsReports.HANDLERS['students-master-register']({ programId: String(p1) }, restrictedUser);
    // Defaults to all statuses: captured query does not force passedOut constraint
    assert.strictEqual(JSON.stringify(capturedQuery).includes('passedOut'), false);
    assert.strictEqual(restricted.rows[0].guardianPhone, '••••4567');
    assert.strictEqual(restricted.columns.some((c) => c.key === 'referral'), true);
    assert(restricted.rows[0].referral.includes('Staff: Prof. Tariq'));
    assert(restricted.rows[0].referral.includes('Auth: WWF'));

    // When status='ACTIVE' is requested explicitly, active filter is applied
    await studentsReports.HANDLERS['students-master-register']({ programId: String(p1), status: 'ACTIVE' }, restrictedUser);
    assert(JSON.stringify(capturedQuery).includes('passedOut'));

    const adminRes = await studentsReports.HANDLERS['students-master-register']({ programId: String(p1) }, superUser);
    assert.strictEqual(adminRes.rows[0].guardianPhone, '03001234567');
    assert.strictEqual(adminRes.kpis[1].value, '1'); // Female
  });

  it('Page 8: students-class-strength groups unique students with Section capacity & occupancyPct', async () => {
    const p1 = new mongoose.Types.ObjectId();
    const c1 = new mongoose.Types.ObjectId();
    const sec1 = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();

    stubCommonRefs({
      programs: [{ _id: p1, name: 'FSc' }],
      classes: [{ _id: c1, name: 'Part 1', programId: p1 }],
      sections: [{ _id: sec1, name: 'Blue', classId: c1, capacity: 40 }],
    });
    stubMethod(models.Student, 'find', () =>
      makeChain([
        { _id: s1, programId: p1, classId: c1, sectionId: sec1, gender: 'Male' },
        { _id: s1, programId: p1, classId: c1, sectionId: sec1, gender: 'Male' }, // dup
        { _id: s2, programId: p1, classId: c1, sectionId: sec1, gender: 'Female' },
      ])
    );

    const res = await studentsReports.HANDLERS['students-class-strength']({}, superUser);
    assert.strictEqual(res.rows.length, 1);
    assert.strictEqual(res.rows[0].total, 2);
    assert.strictEqual(res.rows[0].capacity, 40);
    assert.strictEqual(res.rows[0].occupancyPct, '5.0%');
    assert.strictEqual(res.kpis[0].value, '2');
  });

  it('Page 9: students-profile-360 compiles 7 Page-9 rows & masks private fields for restricted users', async () => {
    const stuId = new mongoose.Types.ObjectId();
    const studentDoc = {
      _id: stuId,
      rollNumber: 'FSC-09',
      fName: 'Umar',
      lName: 'Farooq',
      fatherOrguardian: 'Farooq Shah',
      parentOrGuardianPhone: '03119998877',
      studentCnic: '17301-1234567-1',
      address: 'Peshawar',
      gender: 'Male',
      dob: new Date('2007-05-01'),
      admissionDate: new Date('2026-09-01'),
      programId: { name: 'FSc Pre-Medical' },
      classId: { name: '1st Year' },
      sectionId: { name: 'A' },
      sessionId: { name: '2026-27' },
      documents: { photograph: true, cnicCopy: false },
      status: 'ACTIVE',
    };

    stubCommonRefs({});
    stubMethod(models.Student, 'findById', () => makeChain(studentDoc));
    stubMethod(models.Holiday, 'find', () => makeChain([]));
    stubMethod(models.AttendanceSkip, 'find', () => makeChain([]));
    stubMethod(models.Attendance, 'find', () =>
      makeChain([
        { status: 'PRESENT', date: '2026-10-01' },
        { status: 'PRESENT', date: '2026-10-02' },
        { status: 'ABSENT', date: '2026-10-03' },
        { status: 'HOLIDAY', date: '2026-10-04' }, // excluded from denominator
      ])
    );
    const ch1 = new mongoose.Types.ObjectId();
    stubMethod(models.FeeChallan, 'find', () =>
      makeChain([
        { _id: ch1, challanNo: 'CH-1', totalAmount: 10000, paidAmount: 6000, status: 'PARTIAL', dueDate: new Date() },
      ])
    );
    stubMethod(models.FeeChallanLine, 'find', () => makeChain([line(ch1, 'TUITION', 10000, 0, 6000)]));
    stubMethod(models.ExtraChallan, 'find', () => makeChain([]));
    stubMethod(models.ExamResult, 'find', () =>
      makeChain([
        { examId: { examName: 'Mid Term' }, obtainedMarks: 450, totalMarks: 500, percentage: 90, grade: 'A+', remarks: 'Sensitive note' },
      ])
    );

    const adminRes = await studentsReports.HANDLERS['students-profile-360']({ studentId: String(stuId) }, superUser);
    assert.deepStrictEqual(
      adminRes.rows.map((r) => r.area),
      ['Personal', 'Guardian', 'Admission', 'Documents', 'Fee', 'Attendance', 'Exams']
    );
    assert.strictEqual(adminRes.kpis[0].value, '66.7%');
    assert.strictEqual(adminRes.kpis[1].value, 'Rs 6,000');
    assert.strictEqual(adminRes.kpis[2].value, 'Rs 4,000');
    assert.strictEqual(adminRes.kpis[3].value, '90.0%');
    assert(adminRes.rows[1].details.includes('03119998877'));

    const staffRes = await studentsReports.HANDLERS['students-profile-360']({ studentId: String(stuId) }, restrictedUser);
    assert(!staffRes.rows[1].details.includes('03119998877'));
    assert(staffRes.rows[1].details.includes('••••8877'));
    assert(!staffRes.rows[6].statusUpdate.includes('Sensitive note'));
  });

  it('Page 10: students-status-movement reads statusHistory, academicRecords, and fallback', async () => {
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const s3 = new mongoose.Types.ObjectId();

    stubCommonRefs({});
    stubMethod(models.Student, 'find', () =>
      makeChain([
        {
          _id: s1,
          rollNumber: 'R-1',
          fName: 'Active',
          lName: 'Promoted',
          status: 'ACTIVE',
          passedOut: false,
          programId: { name: 'FSc' },
          statusHistory: [
            { previousStatus: 'ACTIVE', newStatus: 'ACTIVE', action: 'PROMOTE', reason: 'Promoted to 2nd Year', date: new Date('2026-09-10') },
          ],
          academicRecords: [
            { status: 'PROMOTED', startDate: new Date('2026-09-10') }, // within 60s -> deduplicated
          ],
        },
        {
          _id: s2,
          rollNumber: 'R-2',
          fName: 'Fallback',
          lName: 'StruckOff',
          status: 'STRUCK_OFF',
          passedOut: true,
          statusDate: new Date('2026-10-05'),
          statusReason: 'Long absence',
          programId: { name: 'ICS' },
          statusHistory: [],
          academicRecords: [],
        },
        {
          _id: s3,
          rollNumber: 'R-3',
          fName: 'Pending',
          lName: 'Student',
          status: 'PENDING',
          passedOut: false,
          programId: { name: 'ICS' },
          statusHistory: [],
          academicRecords: [],
        },
      ])
    );

    const res = await studentsReports.HANDLERS['students-status-movement']({}, superUser);
    assert.strictEqual(res.kpis[0].value, '1'); // Current active
    assert.strictEqual(res.kpis[1].value, '1'); // Withdrawn/Struck Off/Expelled
    assert.strictEqual(res.kpis[2].value, '0'); // Transferred/Graduated
    assert.strictEqual(res.kpis.length, 3); // Pending decisions card removed
    assert.strictEqual(res.rows.length, 3);
    assert.strictEqual(res.rows.some((r) => r.newStatus === 'STRUCK_OFF' && r.reason === 'Long absence'), true);

    const struckOnly = await studentsReports.HANDLERS['students-status-movement']({ movementType: 'STRUCK_OFF' }, superUser);
    assert.strictEqual(struckOnly.rows.length, 1);
    assert.strictEqual(struckOnly.rows[0].rollNumber, 'R-2');
  });

  it('Page 9: students-profile-360 includes Installment Report before Fee History with accurate remaining and challan statuses', async () => {
    const stuId = new mongoose.Types.ObjectId();
    const inst1Id = new mongoose.Types.ObjectId();
    const inst2Id = new mongoose.Types.ObjectId();
    const inst3Id = new mongoose.Types.ObjectId();
    const ch101 = new mongoose.Types.ObjectId();
    const ch102 = new mongoose.Types.ObjectId();

    const studentDoc = {
      _id: stuId,
      rollNumber: 'FSC-360',
      fName: 'Hamza',
      lName: 'Khan',
      fatherOrguardian: 'Tariq Khan',
      programId: { name: 'FSc Pre-Medical' },
      classId: { name: '1st Year' },
      sectionId: { name: 'Section A' },
      tuitionFee: 90000,
      status: 'ACTIVE',
      installments: [
        {
          _id: inst1Id,
          installmentNumber: 1,
          month: 'Sep 2026',
          dueDate: new Date('2026-09-10'),
          amount: 30000,
          basePayable: 30000,
          paidAmount: 30000,
          status: 'PAID',
          challanGenerated: true,
        },
        {
          _id: inst2Id,
          installmentNumber: 2,
          month: 'Oct 2026',
          dueDate: new Date('2026-10-10'),
          amount: 30000,
          basePayable: 30000,
          paidAmount: 10000,
          status: 'PARTIAL',
          challanGenerated: true,
        },
        {
          _id: inst3Id,
          installmentNumber: 3,
          month: 'Nov 2026',
          dueDate: new Date('2026-11-10'),
          amount: 30000,
          basePayable: 30000,
          paidAmount: 0,
          status: 'PENDING',
          challanGenerated: false,
        },
      ],
    };

    stubCommonRefs({});
    stubMethod(models.Student, 'findById', () => makeChain(studentDoc));
    stubMethod(models.Attendance, 'find', () => makeChain([]));
    stubMethod(models.FeeChallan, 'find', () =>
      makeChain([
        {
          _id: ch101,
          installmentId: inst1Id,
          installmentNumber: 1,
          challanNo: 'CH-101',
          month: 'Sep 2026',
          basePayable: 30000,
          headsAmount: 0,
          discountAmount: 0,
          totalAmount: 30000,
          paidAmount: 30000,
          status: 'PAID',
          dueDate: new Date('2026-09-10'),
        },
        {
          _id: ch102,
          installmentId: inst2Id,
          installmentNumber: 2,
          challanNo: 'CH-102',
          month: 'Oct 2026',
          basePayable: 30000,
          headsAmount: 2000,
          discountAmount: 1000,
          totalAmount: 31000,
          paidAmount: 10000,
          status: 'PARTIAL',
          dueDate: new Date('2026-10-10'),
        },
      ])
    );
    stubMethod(models.FeeChallanLine, 'find', () =>
      makeChain([line(ch101, 'TUITION', 30000, 0, 30000), line(ch102, 'TUITION', 30000, 1000, 10000), line(ch102, 'HEAD', 2000, 0, 0)])
    );
    stubMethod(models.ExtraChallan, 'find', () => makeChain([]));
    stubMethod(models.ExamResult, 'find', () => makeChain([]));

    const res = await studentsReports.HANDLERS['students-profile-360']({ studentId: String(stuId) }, superUser);

    // 1. Verify secondaryTables ordering: Installment Report must be before Fee History
    assert(Array.isArray(res.secondaryTables) && res.secondaryTables.length >= 2);
    const instTableIdx = res.secondaryTables.findIndex((t) => t.title === 'Installment Report');
    const feeHistoryIdx = res.secondaryTables.findIndex((t) => t.title === 'Fee History');
    assert(instTableIdx !== -1, 'Installment Report table must exist in secondaryTables');
    assert(feeHistoryIdx !== -1, 'Fee History table must exist in secondaryTables');
    assert(instTableIdx < feeHistoryIdx, 'Installment Report section must appear before Fee History section');

    // 2. Verify Installment Report columns and contents
    const instTable = res.secondaryTables[instTableIdx];
    assert.deepStrictEqual(
      instTable.columns.map((c) => c.key),
      ['installmentNo', 'month', 'dueDate', 'tuitionFee', 'discountAmount', 'paidAmount', 'remaining', 'status', 'challanStatus']
    );
    assert.strictEqual(instTable.rows.length, 3);

    // Row 1: Fully Paid & Generated
    assert.strictEqual(instTable.rows[0].installmentNo, 'Inst #1');
    assert.strictEqual(instTable.rows[0].tuitionFee, 'Rs 30,000');
    assert.strictEqual(instTable.rows[0].discountAmount, 'Rs 0');
    assert.strictEqual(instTable.rows[0].paidAmount, 'Rs 30,000');
    assert.strictEqual(instTable.rows[0].remaining, 'Rs 0');
    assert.strictEqual(instTable.rows[0].status, 'PAID');
    assert.strictEqual(instTable.rows[0].challanStatus, 'Generated (#CH-101)');

    // Row 2: Partial with Rs 1,000 discount & Generated
    assert.strictEqual(instTable.rows[1].installmentNo, 'Inst #2');
    assert.strictEqual(instTable.rows[1].tuitionFee, 'Rs 30,000');
    assert.strictEqual(instTable.rows[1].discountAmount, 'Rs 1,000');
    assert.strictEqual(instTable.rows[1].paidAmount, 'Rs 10,000');
    // Owed on its own challan: tuition 30,000 + head 2,000 - discount 1,000 - paid 10,000
    assert.strictEqual(instTable.rows[1].remaining, 'Rs 21,000');
    assert.strictEqual(instTable.rows[1].status, 'PARTIAL');
    assert.strictEqual(instTable.rows[1].challanStatus, 'Generated (#CH-102)');

    // Row 3: Pending & Ungenerated
    assert.strictEqual(instTable.rows[2].installmentNo, 'Inst #3');
    assert.strictEqual(instTable.rows[2].tuitionFee, 'Rs 30,000');
    assert.strictEqual(instTable.rows[2].discountAmount, 'Rs 0');
    assert.strictEqual(instTable.rows[2].paidAmount, 'Rs 0');
    assert.strictEqual(instTable.rows[2].remaining, 'Rs 30,000');
    assert.strictEqual(instTable.rows[2].status, 'PENDING');
    assert.strictEqual(instTable.rows[2].challanStatus, 'Ungenerated');

    // Totals row for Installments
    assert.strictEqual(instTable.totalsRow.tuitionFee, 'Rs 90,000');
    assert.strictEqual(instTable.totalsRow.discountAmount, 'Rs 1,000');
    assert.strictEqual(instTable.totalsRow.paidAmount, 'Rs 40,000');
    assert.strictEqual(instTable.totalsRow.remaining, 'Rs 51,000');
    assert.strictEqual(instTable.totalsRow.challanStatus, '2 gen / 1 ungen');

    // 3. Verify Fee History columns: Remaining is before Status
    const feeHistoryTable = res.secondaryTables[feeHistoryIdx];
    assert.deepStrictEqual(
      feeHistoryTable.columns.map((c) => c.key),
      ['type', 'challanNo', 'monthDueDate', 'baseAmount', 'extraAmount', 'discountAmount', 'totalAmount', 'paidAmount', 'remaining', 'status']
    );

    // Fee History Row 1: Total 30k, Paid 30k, Remaining 0
    assert.strictEqual(feeHistoryTable.rows[0].totalAmount, 'Rs 30,000');
    assert.strictEqual(feeHistoryTable.rows[0].paidAmount, 'Rs 30,000');
    assert.strictEqual(feeHistoryTable.rows[0].remaining, 'Rs 0');

    // Fee History Row 2: Total 31k, Paid 10k, Remaining 21k
    assert.strictEqual(feeHistoryTable.rows[1].totalAmount, 'Rs 31,000');
    assert.strictEqual(feeHistoryTable.rows[1].paidAmount, 'Rs 10,000');
    assert.strictEqual(feeHistoryTable.rows[1].remaining, 'Rs 21,000');

    // Fee History Totals Row: Total 61k, Paid 40k, Remaining 21k
    assert.strictEqual(feeHistoryTable.totalsRow.totalAmount, 'Rs 61,000');
    assert.strictEqual(feeHistoryTable.totalsRow.paidAmount, 'Rs 40,000');
    assert.strictEqual(feeHistoryTable.totalsRow.remaining, 'Rs 21,000');

    // 4. Verify selectedFilters Student label format: rollnumber -- studentname/fathername (program--class-section)
    const studentFilter = res.selectedFilters.find((f) => f.label === 'Student');
    assert(studentFilter, 'Student selected filter must exist');
    assert.strictEqual(
      studentFilter.value,
      'FSC-360 -- Hamza Khan/Tariq Khan (FSc Pre-Medical--1st Year-Section A)'
    );
  });

  it('Page 9: students-profile-360 handles 100% scholarship student with full discount and Rs 0 remaining in Installment Report', async () => {
    const stuId = new mongoose.Types.ObjectId();
    const inst1Id = new mongoose.Types.ObjectId();
    const inst2Id = new mongoose.Types.ObjectId();
    const chS = new mongoose.Types.ObjectId();

    const studentDoc = {
      _id: stuId,
      rollNumber: 'PSH-HSSC-26-001',
      fName: 'Atif',
      lName: 'Muhammad',
      fatherOrguardian: 'Father Name',
      programId: { name: 'FSC Pre Engineering' },
      classId: { name: '1st year' },
      sectionId: { name: 'Boys' },
      tuitionFee: 120000,
      status: 'ACTIVE',
      isScholarship100: true,
      installments: [
        {
          _id: inst1Id,
          installmentNumber: 1,
          month: 'November',
          dueDate: new Date('2026-11-29'),
          amount: 20000,
          basePayable: 20000,
          paidAmount: 0,
          status: 'PAID',
          challanGenerated: true,
        },
        {
          _id: inst2Id,
          installmentNumber: 2,
          month: 'December',
          dueDate: new Date('2026-12-29'),
          amount: 20000,
          basePayable: 20000,
          paidAmount: 0,
          status: 'PAID',
          challanGenerated: false,
        },
      ],
    };

    stubCommonRefs({});
    stubMethod(models.Student, 'findById', () => makeChain(studentDoc));
    stubMethod(models.Attendance, 'find', () => makeChain([]));
    stubMethod(models.FeeChallan, 'find', () =>
      makeChain([
        {
          _id: chS,
          installmentId: inst1Id,
          installmentNumber: 1,
          challanNo: '64117378',
          month: 'November',
          basePayable: 20000,
          headsAmount: 0,
          discountAmount: 20000,
          totalAmount: 0,
          paidAmount: 0,
          status: 'PAID',
          dueDate: new Date('2026-11-29'),
        },
      ])
    );
    stubMethod(models.FeeChallanLine, 'find', () => makeChain([line(chS, 'TUITION', 20000, 20000, 0)]));
    stubMethod(models.ExtraChallan, 'find', () => makeChain([]));
    stubMethod(models.ExamResult, 'find', () => makeChain([]));

    const res = await studentsReports.HANDLERS['students-profile-360']({ studentId: String(stuId) }, superUser);

    const instTable = res.secondaryTables.find((t) => t.title === 'Installment Report');
    assert(instTable, 'Installment Report table must exist');

    // Both rows must show 20k tuition, 20k discount, 0 paid, 0 remaining
    assert.strictEqual(instTable.rows[0].tuitionFee, 'Rs 20,000');
    assert.strictEqual(instTable.rows[0].discountAmount, 'Rs 20,000');
    assert.strictEqual(instTable.rows[0].paidAmount, 'Rs 0');
    assert.strictEqual(instTable.rows[0].remaining, 'Rs 0');
    assert.strictEqual(instTable.rows[0].status, 'PAID');
    assert.strictEqual(instTable.rows[0].challanStatus, 'Generated (#64117378)');

    assert.strictEqual(instTable.rows[1].tuitionFee, 'Rs 20,000');
    assert.strictEqual(instTable.rows[1].discountAmount, 'Rs 20,000');
    assert.strictEqual(instTable.rows[1].paidAmount, 'Rs 0');
    assert.strictEqual(instTable.rows[1].remaining, 'Rs 0');
    assert.strictEqual(instTable.rows[1].status, 'PAID');
    assert.strictEqual(instTable.rows[1].challanStatus, 'Ungenerated');

    // Totals row: 40k tuition, 40k discount, 0 paid, 0 remaining, status CLEARED
    assert.strictEqual(instTable.totalsRow.tuitionFee, 'Rs 40,000');
    assert.strictEqual(instTable.totalsRow.discountAmount, 'Rs 40,000');
    assert.strictEqual(instTable.totalsRow.paidAmount, 'Rs 0');
    assert.strictEqual(instTable.totalsRow.remaining, 'Rs 0');
    assert.strictEqual(instTable.totalsRow.status, 'CLEARED');
  });
});
