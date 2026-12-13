const { TeacherMapping, User } = require('../models');
const { hasPermission } = require('./rbac');

/**
 * Sets req.teacherScope for the services (see utils/teacherScope.js).
 * - The user holds any of the [module, subModule, action] rules: null (no limit).
 * - Otherwise the user's teacher mappings, so a teacher only reaches their own classes, sections and subjects.
 * - No permission and no mappings: 403, unless othersUnlimited (routes that were open to every signed-in user
 *   and are only narrowed for teachers).
 */
function teacherScope(rules, { othersUnlimited = false } = {}) {
  return async (req, res, next) => {
    try {
      for (const [moduleLabel, subModule, action] of rules) {
        if (await hasPermission(req.user, moduleLabel, subModule, action)) {
          req.teacherScope = null;
          return next();
        }
      }
      const staffId = (await User.findById(req.user?.id).select('refId').lean())?.refId;
      const mappings = staffId ? await TeacherMapping.find({ teacherId: staffId }).lean() : [];
      if (mappings.length === 0) {
        if (othersUnlimited) {
          req.teacherScope = null;
          return next();
        }
        return res.status(403).json({ message: 'You do not have permission for this, and no classes are assigned to you.' });
      }
      req.teacherScope = mappings;
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { teacherScope };
