const mongoose = require('mongoose');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/concordia_erp');
    console.log(`MongoDB Connected: ${conn.connection.host}`);
    // Fee challan generation, payments, edits and reversals need transactions (replica set)
    const hello = await conn.connection.db.admin().command({ hello: 1 });
    if (!hello.setName) {
      console.warn('WARNING: MongoDB is not running as a replica set. Fee challan generation, payments, edits and reversals will be refused. Convert it to a replica set (rs0) and add ?replicaSet=rs0 to MONGO_URI.');
    }
  } catch (error) {
    console.error(`Database Connection Error: ${error.message}`);
    process.exit(1);
  }
};

module.exports = connectDB;
