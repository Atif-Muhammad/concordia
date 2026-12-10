require('dotenv').config();
// Login tokens are signed with secrets from .env; refuse to start without them
require('./src/config/jwtSecrets').assertJwtSecrets();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const connectDB = require('./src/config/db');
const errorHandler = require('./src/middlewares/error');
const activityLogger = require('./src/middlewares/activityLogger');
const staffStatusCheck = require('./src/middlewares/staffStatusCheck');
const { getProfileBaseDir, resolveProfileImageFile } = require('./src/utils/profileStorage');

// Routes
const authRoutes = require('./src/routes/auth.routes');
const adminRoutes = require('./src/routes/admin.routes');
const configurationRoutes = require('./src/routes/configuration.routes');
const frontOfficeRoutes = require('./src/routes/frontOffice.routes');
const studentRoutes = require('./src/routes/student.routes');
const staffRoutes = require('./src/routes/staff.routes');
const departmentRoutes = require('./src/routes/department.routes');
const teacherRoutes = require('./src/routes/teacher.routes');
const attendanceRoutes = require('./src/routes/attendance.routes');
const academicsRoutes = require('./src/routes/academics.routes');
const feeRoutes = require('./src/routes/fee.routes');
const examinationRoutes = require('./src/routes/examination.routes');
const hrRoutes = require('./src/routes/hr.routes');
const hostelRoutes = require('./src/routes/hostel.routes');
const financeRoutes = require('./src/routes/finance.routes');
const inventoryRoutes = require('./src/routes/inventory.routes');
const dashboardRoutes = require('./src/routes/dashboard.routes');
const walletRoutes = require('./src/routes/wallet.routes');
const reportRoutes = require('./src/routes/report.routes');
const feePaymentRoutes = require('./src/routes/fee.payment.routes');

const app = express();

// Database Connection
connectDB();

// Middlewares
app.use(cors({
  origin: ['http://localhost:5173', 'https://beams.hayatfoundation.org.pk'],
  credentials: true
}));
app.use(cookieParser());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(activityLogger);

// Global Staff Status Verification Middleware (blocks non-active staff, logs out instantly, ignores super_admin only)
app.use(staffStatusCheck);

// Static profile and uploads directories
const profileDir = getProfileBaseDir();
app.use('/profile', express.static(profileDir));
app.use('/api/profile', express.static(profileDir));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Profile image fallback resolver route (handles cross-lookup e.g. ObjectId vs staffId/rollNumber or missing extension)
app.get([
  '/profile/:type/:id',
  '/api/profile/:type/:id',
  '/profile/:type/:id/:filename',
  '/api/profile/:type/:id/:filename'
], async (req, res, next) => {
  const { type, id } = req.params;
  if (!['students', 'staff'].includes(type)) return next();
  try {
    const file = await resolveProfileImageFile(type, id);
    if (file && fs.existsSync(file)) {
      return res.sendFile(file);
    }
  } catch (e) {
    console.error('[ProfileStorage Fallback] Error resolving profile file:', e.message);
  }
  next();
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Concordia ERP Backend', timestamp: new Date() });
});

// Every API route below needs a signed-in user, apart from login / logout / token refresh and the ID card QR check
app.use('/api', require('./src/middlewares/requireLogin').requireLogin);

// Mount Routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/configuration', configurationRoutes);
app.use('/api/front-office', frontOfficeRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/hr', staffRoutes);
app.use('/api/hr', hrRoutes);
app.use('/api/department', departmentRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/academics', academicsRoutes);
app.use('/api/fee/v2', feePaymentRoutes); // payment flow v2 (before the legacy /api/fee router)
app.use('/api/fee-management', feeRoutes);
app.use('/api/fee', feeRoutes);
app.use('/api/exams', examinationRoutes);
app.use('/api/hostel', hostelRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/wallets', walletRoutes);
app.use('/api/reports', reportRoutes);

// Global Error Handler
app.use(errorHandler);

const feeService = require('./src/services/fee.service');

const PORT = process.env.PORT || 3003;
app.listen(PORT, () => {
  console.log(`Concordia ERP Backend running on port ${PORT}`);

  // Auto Late Fee Cron Job: Run once after startup (5s), then every 1 hour
  setTimeout(() => {
    feeService.runLateFeeCronJob();
  }, 5000);

  setInterval(() => {
    feeService.runLateFeeCronJob();
  }, 60 * 60 * 1000);
});

