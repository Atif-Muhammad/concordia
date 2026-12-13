const { User } = require('../models');

const isSuperRole = (role) => role === 'SUPER_ADMIN' || role === 'Super Admin';

/**
 * Decides one granular RBAC permission.
 * @returns {Promise<'ALLOW'|'DENY'|'NO_USER'>}
 */
async function resolvePermission(reqUser, moduleLabel, subModuleId = '_root', action = 'read') {
  if (!reqUser) return 'NO_USER';
  if (isSuperRole(reqUser.role)) return 'ALLOW';

  // Fetch user from DB to check current permissions
  const user = await User.findById(reqUser.id).select('permissions role');
  if (!user) return 'NO_USER';
  if (isSuperRole(user.role) || user.permissions?.all === true) return 'ALLOW';

  const actions = user.permissions?.actions || user.permissions?.crud;
  if (actions && typeof actions === 'object') {
    const matchedModuleKey = Object.keys(actions).find(
      (k) => k.toLowerCase() === moduleLabel?.toLowerCase()
    );
    const moduleActions = matchedModuleKey ? actions[matchedModuleKey] : (actions[moduleLabel] || actions[moduleLabel?.toLowerCase()]);

    if (moduleActions && typeof moduleActions === 'object' && Object.keys(moduleActions).length > 0) {
      const key = subModuleId || '_root';
      const normalizedKey = key.toLowerCase().replace(/[-_\s]/g, '');

      const matchedSubKey = Object.keys(moduleActions).find((k) => {
        const normK = k.toLowerCase().replace(/[-_\s]/g, '');
        return (
          k.toLowerCase() === key.toLowerCase() ||
          normK === normalizedKey ||
          normK === normalizedKey.replace(/book$/, '') ||
          normalizedKey === normK.replace(/book$/, '') ||
          normK.replace(/s$/, '') === normalizedKey.replace(/s$/, '')
        );
      });
      const subActions = matchedSubKey
        ? moduleActions[matchedSubKey]
        : (moduleActions[key] || moduleActions['_root'] || moduleActions[moduleLabel]);

      if (subActions && typeof subActions === 'object') {
        const act = action.toLowerCase();
        if (subActions[action] === true || subActions[act] === true) return 'ALLOW';
        if (['pay', 'payfee'].includes(act) && (subActions.payFee === true || subActions.pay === true)) return 'ALLOW';
        if (['approve', 'approval', 'approvals'].includes(act) && (subActions.approvals === true || subActions.approve === true)) return 'ALLOW';
        if (['close', 'closing'].includes(act) && (subActions.closing === true || subActions.close === true)) return 'ALLOW';
        // Explicit subActions are configured and this action is false/unauthorized
        return 'DENY';
      }

      // Granular permissions are configured for this module, but this submodule is not granted
      return 'DENY';
    }
  }

  // Check subModules map if granular actions are not configured
  const subModulesConfig = user.permissions?.subModules;
  if (subModulesConfig && typeof subModulesConfig === 'object') {
    const matchedSubKey = Object.keys(subModulesConfig).find(
      (k) => k.toLowerCase() === moduleLabel?.toLowerCase()
    );
    const configuredSubs = matchedSubKey ? subModulesConfig[matchedSubKey] : subModulesConfig[moduleLabel];
    if (Array.isArray(configuredSubs)) {
      return configuredSubs.includes(subModuleId) && action.toLowerCase() === 'read' ? 'ALLOW' : 'DENY';
    }
  }

  // If user has module access and this is a read action (and no granular restrictions configured), allow
  if (action.toLowerCase() === 'read') {
    const modules = user.permissions?.modules || [];
    if (modules.some((m) => m.toLowerCase() === moduleLabel.toLowerCase())) return 'ALLOW';
  }

  return 'DENY';
}

/** True when the user holds the permission (for checks inside services, e.g. giving a discount). */
async function hasPermission(reqUser, moduleLabel, subModuleId = '_root', action = 'read') {
  return (await resolvePermission(reqUser, moduleLabel, subModuleId, action)) === 'ALLOW';
}

/**
 * Middleware to enforce granular RBAC action-level permissions on backend endpoints.
 *
 * @param {string} moduleLabel - E.g. 'Front Office', 'Students', 'Staff', etc.
 * @param {string} subModuleId - E.g. 'inquiry', 'active', 'challans', etc. Defaults to '_root'.
 * @param {string} action - 'read' | 'create' | 'update' | 'delete' | 'payFee' | 'approvals'
 */
const checkPermission = (moduleLabel, subModuleId = '_root', action = 'read') => {
  return async (req, res, next) => {
    try {
      const result = await resolvePermission(req.user, moduleLabel, subModuleId, action);
      if (result === 'ALLOW') return next();
      if (result === 'NO_USER') {
        return res.status(401).json({ message: req.user ? 'User not found' : 'Authentication required' });
      }
      return res.status(403).json({
        message: `Forbidden: You do not have '${action}' permission for ${moduleLabel} (${subModuleId})`
      });
    } catch (err) {
      next(err);
    }
  };
};

/**
 * Like checkPermission, but passes when the user holds any one of the [module, subModule, action] rules
 * (e.g. a report reached from several report cards, each with its own sub-permission).
 */
const anyPermission = (rules) => {
  return async (req, res, next) => {
    try {
      let noUser = false;
      for (const [moduleLabel, subModuleId, action = 'read'] of rules) {
        const result = await resolvePermission(req.user, moduleLabel, subModuleId, action);
        if (result === 'ALLOW') return next();
        if (result === 'NO_USER') { noUser = true; break; }
      }
      if (noUser) return res.status(401).json({ message: req.user ? 'User not found' : 'Authentication required' });
      return res.status(403).json({ message: 'Forbidden: You do not have permission to view this report.' });
    } catch (err) {
      next(err);
    }
  };
};

module.exports = { checkPermission, hasPermission, anyPermission };
