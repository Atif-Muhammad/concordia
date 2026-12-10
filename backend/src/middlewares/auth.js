const jwt = require('jsonwebtoken');
const { accessSecret } = require('../config/jwtSecrets');

const authMiddleware = (req, res, next) => {
  try {
    const token = req.cookies?.accessToken || req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const decoded = jwt.verify(token, accessSecret());
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
};

const optionalAuth = (req, res, next) => {
  try {
    const token = req.cookies?.accessToken || req.headers.authorization?.split(' ')[1];
    if (token) {
      const decoded = jwt.verify(token, accessSecret());
      req.user = decoded;
    }
  } catch (err) {
    // ignore
  }
  next();
};

module.exports = { authMiddleware, optionalAuth };
