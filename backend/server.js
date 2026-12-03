/**
 * @file server.js
 * @description Enterprise Entry Point for Smart Inventory AI Backend.
 * @module server
 * @version 2.2.0
 */

require('dotenv').config();
const cluster = require('cluster');
const os = require('os');
const mongoose = require('mongoose');


// --- CONSTANTS & CONFIGURATION ---
const PORT = process.env.PORT || 5001;
const NODE_ENV = process.env.NODE_ENV || 'development';
const NUM_CPUS = os.cpus().length;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/smart_inventory_enterprise';

/**
 * @function setupWorker
 * @description Initializes the Express Application for a single worker process.
 */
const setupWorker = () => {
  const app = require('./app');
  const connectDatabase = async (retries = 5) => {
    while (retries > 0) {
      try {
        await mongoose.connect(MONGO_URI, {
          serverSelectionTimeoutMS: 5000,
          socketTimeoutMS: 45000,
        });
        console.log(`[Worker ${process.pid}] ✅ MongoDB Connected: ${mongoose.connection.host}`);
        return;
      } catch (error) {
        console.error(`[Worker ${process.pid}] ❌ Database Connection Error: ${error.message}`);
        retries -= 1;
        console.log(`[Worker ${process.pid}] ⏳ Retrying in 5 seconds... (${retries} attempts left)`);
        await new Promise(res => setTimeout(res, 5000));
      }
    }
    console.error(`[Worker ${process.pid}] 🔥 Critical Failure: Unable to connect to Database. Worker exiting.`);
    process.exit(1);
  };

  // --- 4. API ROUTES MOUNTING ---

  // Health Check Endpoint (Used by Load Balancers)
  const server = app.listen(PORT, async () => {
    await connectDatabase();
    console.log(`[Worker ${process.pid}] 🚀 Server running in ${NODE_ENV} mode on port ${PORT}`);
  });

  // --- 7. GRACEFUL SHUTDOWN HANDLERS ---

  const shutdown = (signal) => {
    console.log(`[Worker ${process.pid}] Received ${signal}. Closing HTTP server...`);
    server.close(() => {
      console.log(`[Worker ${process.pid}] HTTP server closed.`);
      mongoose.connection.close(false, () => {
        console.log(`[Worker ${process.pid}] MongoDB connection closed.`);
        process.exit(0);
      });
    });
    
    // Force close after 10s if graceful fails
    setTimeout(() => {
        console.error(`[Worker ${process.pid}] Could not close connections in time, forcefully shutting down`);
        process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

// --- CLUSTER INITIALIZATION ---

if (NODE_ENV === 'production' && cluster.isPrimary) {
  console.log(`[Master] Primary process ${process.pid} is running`);
  console.log(`[Master] Forking ${NUM_CPUS} workers...`);

  // Fork workers based on CPU cores
  for (let i = 0; i < NUM_CPUS; i++) {
    cluster.fork();
  }

  // Listen for dying workers and replace them
  cluster.on('exit', (worker, code, signal) => {
    console.warn(`[Master] Worker ${worker.process.pid} died with code ${code}. Forking replacement...`);
    cluster.fork();
  });

} else {
  // If not production or if this is a worker process, setup the server
  if (NODE_ENV !== 'production') {
    console.log('[Dev] Running in Single Process Mode (Clustering Disabled)');
  }
  setupWorker();
}

// Handle Unhandled Promise Rejections (Process-wide)
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception thrown:', err);
  process.exit(1);
});