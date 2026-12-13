const {
  FrontOfficeInquiry,
  FrontOfficeVisitor,
  FrontOfficeComplaint,
  FrontOfficeContact,
  Staff
} = require('../models');
const { complaintStatusLabel, COMPLAINT_CLOSED_STATUSES } = require('../models/FrontOffice');
const mongoose = require('mongoose');

class FrontOfficeService {
  // Inquiries
  async getInquiries({ programInterest, sessionId, inquiryType, assignedOfficerId, page = 1, limit = 15 }) {
    const filter = {};
    if (programInterest && programInterest !== 'all') filter.programInterest = programInterest;
    if (sessionId && sessionId !== 'all') filter.sessionId = sessionId;
    if (inquiryType && inquiryType !== 'all') filter.inquiryType = inquiryType;
    if (assignedOfficerId && assignedOfficerId !== 'all') filter.assignedOfficerId = assignedOfficerId;

    const skip = (page - 1) * limit;
    const total = await FrontOfficeInquiry.countDocuments(filter);
    const data = await FrontOfficeInquiry.find(filter)
      .populate('programInterest')
      .populate('sessionId')
      .populate('assignedOfficerId', 'name staffId')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    return {
      data,
      page: Number(page),
      limit: Number(limit),
      total,
      hasMore: skip + data.length < total
    };
  }

  async _sanitizeInquiryPayload(data) {
    const payload = { ...data };
    if (!payload.programInterest) {
      delete payload.programInterest;
    }
    if (!payload.sessionId) {
      delete payload.sessionId;
    }
    if (typeof payload.remarks === 'string') {
      if (payload.remarks.trim()) {
        payload.remarks = [{ text: payload.remarks.trim(), date: new Date() }];
      } else {
        delete payload.remarks;
      }
    } else if (!Array.isArray(payload.remarks)) {
      delete payload.remarks;
    }
    if (!Array.isArray(payload.followUps)) {
      delete payload.followUps;
    }

    if (payload.assignedOfficerId && payload.assignedOfficerId !== 'none' && payload.assignedOfficerId !== '') {
      if (!payload.assignedOfficerName) {
        try {
          const officer = await Staff.findById(payload.assignedOfficerId).select('name staffId');
          if (officer) payload.assignedOfficerName = officer.name;
        } catch (e) {}
      }
    } else if (payload.assignedOfficerId === '' || payload.assignedOfficerId === 'none' || payload.assignedOfficerId === null) {
      payload.assignedOfficerId = null;
      payload.assignedOfficerName = '';
    }

    return payload;
  }

  async createInquiry(data) {
    const sanitized = await this._sanitizeInquiryPayload(data);
    return FrontOfficeInquiry.create(sanitized);
  }

  async updateInquiry(id, data) {
    const sanitized = await this._sanitizeInquiryPayload(data);
    return FrontOfficeInquiry.findByIdAndUpdate(id, sanitized, { new: true });
  }

  async deleteInquiry(id) {
    return FrontOfficeInquiry.findByIdAndDelete(id);
  }

  async addInquiryRemark(id, remark) {
    return FrontOfficeInquiry.findByIdAndUpdate(
      id,
      { $push: { remarks: { text: remark, date: new Date() } } },
      { new: true }
    );
  }

  // Follow-ups
  _syncFollowUpDate(inquiry) {
    if (!inquiry.followUps || inquiry.followUps.length === 0) {
      inquiry.followUpDate = undefined;
      inquiry.followUpSlab = '';
      return;
    }
    const pendingFollowUps = inquiry.followUps.filter((f) => f.status === 'PENDING');
    if (pendingFollowUps.length > 0) {
      pendingFollowUps.sort((a, b) => new Date(a.date) - new Date(b.date));
      inquiry.followUpDate = pendingFollowUps[0].date;
      inquiry.followUpSlab = pendingFollowUps[0].slab || '';
    } else {
      const sorted = [...inquiry.followUps].sort((a, b) => new Date(b.date) - new Date(a.date));
      inquiry.followUpDate = sorted[0].date;
      inquiry.followUpSlab = sorted[0].slab || '';
    }
  }

  async addInquiryFollowUp(id, followUpData) {
    const inquiry = await FrontOfficeInquiry.findById(id);
    if (!inquiry) throw new Error('Inquiry not found');

    inquiry.followUps.push(followUpData);
    this._syncFollowUpDate(inquiry);
    await inquiry.save();
    return inquiry;
  }

  async updateInquiryFollowUp(id, followUpId, updateData) {
    const inquiry = await FrontOfficeInquiry.findById(id);
    if (!inquiry) throw new Error('Inquiry not found');

    const followUp = inquiry.followUps.id(followUpId);
    if (!followUp) throw new Error('Follow-up record not found');

    if (updateData.date !== undefined) followUp.date = updateData.date;
    if (updateData.slab !== undefined) followUp.slab = updateData.slab;
    if (updateData.remarks !== undefined) followUp.remarks = updateData.remarks;
    if (updateData.status !== undefined) followUp.status = updateData.status;

    this._syncFollowUpDate(inquiry);
    await inquiry.save();
    return inquiry;
  }

  async deleteInquiryFollowUp(id, followUpId) {
    const inquiry = await FrontOfficeInquiry.findById(id);
    if (!inquiry) throw new Error('Inquiry not found');

    inquiry.followUps.pull(followUpId);
    this._syncFollowUpDate(inquiry);
    await inquiry.save();
    return inquiry;
  }

  // Visitors
  _normalizeVisitorPayload(data) {
    const payload = { ...data };
    if (!payload.phoneNumber && payload.phone) payload.phoneNumber = payload.phone;
    if (!payload.phone && payload.phoneNumber) payload.phone = payload.phoneNumber;
    if (!payload.ID && payload.IDCard) payload.ID = payload.IDCard;
    if (!payload.IDCard && payload.ID) payload.IDCard = payload.ID;
    if (!payload.visitDate && payload.date) payload.visitDate = payload.date;
    if (!payload.date && payload.visitDate) payload.date = payload.visitDate;
    if (payload.persons !== undefined) payload.persons = Number(payload.persons) || 1;
    return payload;
  }

  async getVisitors(month) {
    const filter = {};
    if (month && month !== "all") {
      filter.$or = [
        { visitDate: { $regex: `^${month}` } },
        { date: { $regex: `^${month}` } }
      ];
    }
    return FrontOfficeVisitor.find(filter).sort({ createdAt: -1 });
  }

  async createVisitor(data) {
    const normalized = this._normalizeVisitorPayload(data);
    return FrontOfficeVisitor.create(normalized);
  }

  async updateVisitor(id, data) {
    const normalized = this._normalizeVisitorPayload(data);
    return FrontOfficeVisitor.findByIdAndUpdate(id, normalized, { new: true });
  }

  async deleteVisitor(id) {
    return FrontOfficeVisitor.findByIdAndDelete(id);
  }

  // Complaints
  _normalizeComplaintPayload(data) {
    const payload = { ...data };
    if (!payload.details && payload.description) payload.details = payload.description;
    if (!payload.assignedToIds && Array.isArray(payload.assignedTo)) {
      payload.assignedToIds = payload.assignedTo.map((a) => a.id || a._id || a);
    }
    if (payload.contact !== undefined) payload.contact = String(payload.contact);
    // Empty-string foreign keys from the form mean "not linked"
    for (const key of ["studentId", "staffId", "sessionId", "slaDueDate"]) {
      if (payload[key] === "") payload[key] = null;
    }
    if (payload.escalated !== undefined) payload.escalated = payload.escalated === true || payload.escalated === "true";
    if (payload.priority === "") delete payload.priority;
    // server-owned fields
    for (const key of ["remarks", "history", "caseId", "resolvedAt", "escalatedAt", "createdBy"]) delete payload[key];
    return payload;
  }

  _populateComplaint(query) {
    return query
      .populate("assignedToIds", "name email empDepartment staffId")
      .populate("studentId", "fName lName rollNumber fatherOrguardian")
      .populate("staffId", "name staffId empDepartment")
      .populate("sessionId", "name");
  }

  _splitIds(raw) {
    const list = Array.isArray(raw) ? raw : String(raw || "").split(",");
    return list.map((v) => String(v).trim()).filter((v) => mongoose.isValidObjectId(v));
  }

  async getComplaints(params = {}) {
    const filter = {};
    const { date, start, end, sessionIds, assignedTo, priority, escalated, targetBy } =
      typeof params === "string" ? { date: params } : params;
    if (start && end) {
      filter.createdAt = {
        $gte: new Date(start),
        $lte: new Date(end)
      };
    } else if (date) {
      const d = new Date(date).toISOString().split("T")[0];
      filter.createdAt = {
        $gte: new Date(d),
        $lt: new Date(new Date(d).getTime() + 24 * 60 * 60 * 1000)
      };
    }
    const sessions = this._splitIds(sessionIds);
    if (sessions.length) filter.sessionId = { $in: sessions };
    const staff = this._splitIds(assignedTo);
    if (staff.length) filter.assignedToIds = { $in: staff };
    const priorities = String(priority || "").split(",").map((v) => v.trim()).filter(Boolean);
    if (priorities.length) filter.priority = { $in: priorities };
    if (escalated === "true") filter.escalated = true;
    if (escalated === "false") filter.escalated = { $ne: true };
    // Target date on or before the given day (cases due by then)
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(targetBy || ""))) {
      filter.slaDueDate = { $ne: null, $lte: new Date(`${targetBy}T23:59:59.999Z`) };
    }
    return this._populateComplaint(FrontOfficeComplaint.find(filter)).sort({ createdAt: -1 });
  }

  async createComplaint(data, actor = {}) {
    const normalized = this._normalizeComplaintPayload(data);
    const type = normalized.type || "Student";
    if (["Student", "Parent"].includes(type) && !normalized.studentId) {
      const err = new Error("Select the student this complaint is about");
      err.status = 400;
      throw err;
    }
    if (type === "Staff" && !normalized.staffId) {
      const err = new Error("Select the staff member making this complaint");
      err.status = 400;
      throw err;
    }
    const next = { status: "Pending", ...normalized };
    const { set, history } = await this._trackChanges(null, next, actor);
    const created = await FrontOfficeComplaint.create({
      ...next,
      ...set,
      history,
      ...(mongoose.isValidObjectId(actor.id) && !next.createdBy ? { createdBy: actor.id } : {}),
    });
    return this._populateComplaint(FrontOfficeComplaint.findById(created._id));
  }

  /**
   * Compares the stored complaint (null when creating) with the incoming fields and returns
   *  - set: resolvedAt / escalatedAt, stamped the first time it closes / escalates, cleared when it reopens / de-escalates
   *  - history: one step per change (Created, Status, Priority, Escalation, Target date, Assigned), with who and when.
   * Used by every path that changes a complaint (form, teacher status update, tracker "Update Case").
   */
  async _trackChanges(current, next, actor = {}) {
    const set = {};
    const history = [];
    const at = new Date();
    const cur = current || {};
    const step = (action, from, to) => history.push({
      at,
      action,
      from: from || "",
      to: to || "",
      byName: actor.name || "Staff",
      byId: mongoose.isValidObjectId(actor.id) ? actor.id : null,
    });
    const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

    if (!current) step("Created", "", complaintStatusLabel(next.status));
    if (next.status !== undefined) {
      const from = complaintStatusLabel(cur.status);
      const to = complaintStatusLabel(next.status);
      if (current && from !== to) step("Status", from, to);
      if (!COMPLAINT_CLOSED_STATUSES.includes(to)) set.resolvedAt = null;
      else if (!cur.resolvedAt) set.resolvedAt = at;
    }
    if (next.escalated !== undefined) {
      const was = Boolean(cur.escalated);
      const now = Boolean(next.escalated);
      if (was !== now) step("Escalation", was ? "Escalated" : "Normal handling", now ? "Escalated" : "Normal handling");
      if (!now) set.escalatedAt = null;
      else if (!cur.escalatedAt) set.escalatedAt = at;
    }
    if (current && next.priority !== undefined && next.priority !== (cur.priority || "Medium")) {
      step("Priority", cur.priority || "Medium", next.priority);
    }
    if (next.slaDueDate !== undefined && day(cur.slaDueDate) !== day(next.slaDueDate)) {
      step("Target date", day(cur.slaDueDate) || "Not set", day(next.slaDueDate) || "Not set");
    }
    if (next.assignedToIds !== undefined) {
      const ids = (list) => (list || []).map((v) => String(v?._id || v)).sort();
      const before = ids(cur.assignedToIds);
      const after = ids(next.assignedToIds);
      if (before.join() !== after.join()) {
        const staff = await Staff.find({ _id: { $in: [...new Set([...before, ...after])] } }).select("name").lean();
        const nameOf = new Map(staff.map((st) => [String(st._id), st.name]));
        const names = (list) => list.map((id) => nameOf.get(id) || "Deleted staff record").join(", ");
        step("Assigned", names(before) || "Unassigned", names(after) || "Unassigned");
      }
    }
    return { set, history };
  }

  async updateComplaint(id, data, actor = {}) {
    const normalized = this._normalizeComplaintPayload(data);
    const current = await FrontOfficeComplaint.findById(id)
      .select("status priority escalated slaDueDate assignedToIds resolvedAt escalatedAt").lean();
    if (!current) {
      const err = new Error("Complaint not found");
      err.status = 404;
      throw err;
    }
    const { set, history } = await this._trackChanges(current, normalized, actor);
    const update = { $set: { ...normalized, ...set } };
    if (history.length) update.$push = { history: { $each: history } };
    return this._populateComplaint(FrontOfficeComplaint.findByIdAndUpdate(id, update, { returnDocument: "after" }));
  }

  async deleteComplaint(id) {
    return FrontOfficeComplaint.findByIdAndDelete(id);
  }

  // Appends one remark; the remarks array is the complaint's history (author, time, text)
  async addComplaintRemark(id, remark, author = {}) {
    const text = String(typeof remark === "string" ? remark : remark?.text || remark?.remark || "").trim();
    if (!text) {
      const err = new Error("Remark text is required");
      err.status = 400;
      throw err;
    }
    const now = new Date();
    const updated = await this._populateComplaint(FrontOfficeComplaint.findByIdAndUpdate(
      id,
      {
        $push: {
          remarks: {
            text,
            remark: text,
            authorName: author.name || "Staff",
            authorId: author.id || null,
            date: now,
            createdAt: now
          }
        }
      },
      { returnDocument: 'after' }
    ));
    if (!updated) {
      const err = new Error("Complaint not found");
      err.status = 404;
      throw err;
    }
    return updated;
  }

  // Contacts
  async getContacts(params = {}) {
    const filter = {};
    const { category, search } = params;
    if (category && category !== "All") {
      filter.category = category;
    }
    if (search && search.trim()) {
      filter.$or = [
        { name: { $regex: search.trim(), $options: "i" } },
        { phone: { $regex: search.trim(), $options: "i" } }
      ];
    }
    return FrontOfficeContact.find(filter).sort({ name: 1 });
  }

  async createContact(data) {
    return FrontOfficeContact.create(data);
  }

  async updateContact(id, data) {
    return FrontOfficeContact.findByIdAndUpdate(id, data, { new: true });
  }

  async deleteContact(id) {
    return FrontOfficeContact.findByIdAndDelete(id);
  }
}

module.exports = new FrontOfficeService();
