const express = require('express');
const { getStats, getForecast } = require('../controllers/analyticsController');
const { protect } = require('../middleware/authMiddleware');

const router = express.Router();
router.use(protect);

router.get('/stats', getStats);
router.get('/forecast', getForecast);

module.exports = router;
