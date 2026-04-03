const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();

// Middleware
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-firebase-uid', 'x-user-email', 'x-user-name', 'x-user-username', 'x-user-phone'] // Removed x-api-key
}));
app.use(bodyParser.json());

// MySQL Database Connection
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'secure_talk_db',
  port: process.env.DB_PORT || 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

// Test database connection on startup
async function testConnection() {
  try {
    const connection = await pool.getConnection();
    console.log('✅ MySQL Database connected successfully!');
    connection.release();
  } catch (error) {
    console.error('❌ MySQL connection failed:', error.message);
    console.log('⚠️  Make sure MySQL is running and credentials are correct');
    process.exit(1);
  }
}

// ==========================
// Routes
// ==========================

// Health check
app.get('/api/health', async (req, res) => {
  try {
    await pool.execute('SELECT 1');
    res.json({ 
      status: 'ok', 
      timestamp: new Date().toISOString(),
      message: 'SecureTalk Server with MySQL is running',
      database: 'MySQL',
      version: '1.0.0'
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'error', 
      message: 'Database connection failed',
      error: error.message 
    });
  }
});

// Test endpoint
app.get('/api/test/db', async (req, res) => {
  try {
    const [result] = await pool.execute('SELECT 1 as test, NOW() as time');
    res.json({ 
      success: true, 
      message: 'MySQL database is connected',
      test: result[0].test,
      server_time: result[0].time,
      mode: 'database'
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      error: 'Database test failed',
      message: error.message 
    });
  }
});

// Track country selection 
app.post('/api/track/country-selection', async (req, res) => {
  try {
    const { countryName, countryIso, countryId } = req.body;
    const firebaseUid = req.headers['x-firebase-uid'];
    const email = req.headers['x-user-email'] || '';
    const name = req.headers['x-user-name'] || '';
    const username = req.headers['x-user-username'] || '';
    const phone = req.headers['x-user-phone'] || '';
    
    console.log('📝 Country selection tracking:', {
      user: { firebaseUid, email, name },
      country: { countryName, countryIso, countryId }
    });

    // Start transaction
    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      // Find or create user
      let [users] = await connection.execute(
        'SELECT user_id FROM users WHERE firebase_uid = ?',
        [firebaseUid]
      );

      let userId;
      if (users.length === 0) {
        // Create new user
        const [result] = await connection.execute(
          `INSERT INTO users (firebase_uid, email, name, username, phone) 
           VALUES (?, ?, ?, ?, ?)`,
          [firebaseUid, email, name, username, phone]
        );
        userId = result.insertId;
        console.log(`👤 New user created: ${email} (ID: ${userId})`);
      } else {
        userId = users[0].user_id;
        console.log(`👤 Existing user: ${email} (ID: ${userId})`);
      }

      // Insert country selection
      const [selectionResult] = await connection.execute(
        `INSERT INTO country_selections (user_id, country_name, country_iso, country_id) 
         VALUES (?, ?, ?, ?)`,
        [userId, countryName, countryIso, countryId]
      );

      await connection.commit();
      connection.release();

      console.log(`✅ Selection saved: ${countryName} for user ${userId}`);

      res.json({ 
        success: true, 
        selectionId: selectionResult.insertId,
        userId: userId,
        message: 'Country selection tracked successfully'
      });

    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
    
  } catch (error) {
    console.error('❌ Error tracking country selection:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to track country selection',
      message: error.message 
    });
  }
});

// Get all user country selections (admin)
app.get('/api/admin/user-country-selections', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT 
        u.user_id,
        u.firebase_uid,
        u.email,
        u.name,
        u.phone,
        u.created_at as user_created,
        cs.selection_id,
        cs.country_name,
        cs.country_iso,
        cs.country_id,
        cs.selected_at
      FROM users u
      LEFT JOIN country_selections cs ON u.user_id = cs.user_id
      ORDER BY u.user_id, cs.selected_at DESC
    `);



    // Group by user
    const grouped = {};
    rows.forEach(row => {
      const userId = row.user_id;
      if (!grouped[userId]) {
        grouped[userId] = {
          user_id: row.user_id,
          firebase_uid: row.firebase_uid,
          name: row.name,
          email: row.email,
          phone: row.phone,
          user_created: row.user_created,
          total_selections: 0,
          country_selections: []
        };
      }
      
      if (row.selection_id) {
        grouped[userId].country_selections.push({
          selection_id: row.selection_id,
          country_name: row.country_name,
          country_iso: row.country_iso,
          country_id: row.country_id,
          selected_at: row.selected_at
        });
        grouped[userId].total_selections++;
      }
    });

    const data = Object.values(grouped);
    
    res.json({ 
      success: true, 
      count: data.length,
      total_selections: rows.filter(r => r.selection_id).length,
      data: data,
      mode: 'database'
    });
    
  } catch (error) {
    console.error('Error fetching user country selections:', error);
    res.status(500).json({ 
      error: 'Failed to fetch data',
      message: error.message 
    });
  }
});

// Get user's own country selections
app.get('/user/my-country-selections', async (req, res) => {
  try {
    const firebaseUid = req.headers['x-firebase-uid'];
    
    const [selections] = await pool.execute(`
      SELECT 
        cs.selection_id,
        cs.country_name,
        cs.country_iso,
        cs.country_id,
        cs.selected_at
      FROM country_selections cs
      JOIN users u ON cs.user_id = u.user_id
      WHERE u.firebase_uid = ?
      ORDER BY cs.selected_at DESC
    `, [firebaseUid]);

    res.json({ 
      success: true, 
      selections: selections,
      count: selections.length
    });
    
  } catch (error) {
    console.error('Error fetching user selections:', error);
    res.status(500).json({ 
      error: 'Failed to fetch user selections',
      message: error.message 
    });
  }
});

// Get all users (admin)
app.get('/api/admin/users', async (req, res) => {
  try {
    const [users] = await pool.execute(`
      SELECT 
        user_id,
        firebase_uid,
        email,
        name,
        username,
        phone,
        created_at,
        updated_at
      FROM users
      ORDER BY created_at DESC
    `);

    // Get selection counts for each user
    for (let user of users) {
      const [countResult] = await pool.execute(
        'SELECT COUNT(*) as count FROM country_selections WHERE user_id = ?',
        [user.user_id]
      );
      user.country_selection_count = countResult[0].count;
    }

    res.json({ 
      success: true, 
      users: users,
      count: users.length
    });
    
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ 
      error: 'Failed to fetch users',
      message: error.message 
    });
  }
});



// Track number type selection
app.post('/api/track/number-type-selection', async (req, res) => {
  try {
    const { countrySelectionId, numberType } = req.body;
    const firebaseUid = req.headers['x-firebase-uid'];
    
    console.log('📱 Number type selection tracking:', {
      user: { firebaseUid },
      selection: { countrySelectionId, numberType }
    });

    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      // Get user_id from firebase_uid
      const [users] = await connection.execute(
        'SELECT user_id FROM users WHERE firebase_uid = ?',
        [firebaseUid]
      );

      if (users.length === 0) {
        throw new Error('User not found');
      }

      const userId = users[0].user_id;

      // Insert number type selection
      const [result] = await connection.execute(
        `INSERT INTO number_type_selections 
         (country_selection_id, number_type, user_id) 
         VALUES (?, ?, ?)`,
        [countrySelectionId, numberType, userId]
      );

      await connection.commit();
      connection.release();

      console.log(`✅ Number type saved: ${numberType} for user ${userId}`);

      res.json({ 
        success: true, 
        selectionId: result.insertId,
        message: 'Number type selection tracked successfully'
      });

    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
    
  } catch (error) {
    console.error('❌ Error tracking number type selection:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to track number type selection',
      message: error.message 
    });
  }
});


// Get number type selection statistics
app.get('/api/admin/number-type-stats', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT 
        nts.number_type,
        COUNT(nts.selection_id) as selection_count,
        COUNT(DISTINCT nts.user_id) as unique_users,
        DATE(nts.selected_at) as selection_date
      FROM number_type_selections nts
      GROUP BY nts.number_type, DATE(nts.selected_at)
      ORDER BY selection_count DESC
    `);

    // Group by number type
    const statsByType = {};
    let totalSelections = 0;
    
    rows.forEach(row => {
      const type = row.number_type;
      if (!statsByType[type]) {
        statsByType[type] = {
          number_type: type,
          total_selections: 0,
          unique_users: 0,
          daily_data: []
        };
      }
      
      statsByType[type].total_selections += row.selection_count;
      statsByType[type].unique_users += row.unique_users;
      statsByType[type].daily_data.push({
        date: row.selection_date,
        selections: row.selection_count,
        users: row.unique_users
      });
      
      totalSelections += row.selection_count;
    });

    const data = Object.values(statsByType);

    res.json({ 
      success: true, 
      stats: data,
      total_selections: totalSelections,
      count: data.length
    });
    
  } catch (error) {
    console.error('Error fetching number type stats:', error);
    res.status(500).json({ 
      error: 'Failed to fetch number type statistics',
      message: error.message 
    });
  }
});

// Track number reservation - UPDATED VERSION
app.post('/api/track/number-reservation', async (req, res) => {
  try {
    const {
      phoneNumber,
      rawNumber,
      numberType,
      countryName,
      countryIso,
      prefix,
      didGroupId,
      availableDidId,
      reservationId,
      expiryTime,
      incomingRate,
      setupCost,
      monthlyCost,
      channelsIncluded,
      countrySelectionId, // ADD THIS
      numberTypeSelectionId // ADD THIS
    } = req.body;
    
    const firebaseUid = req.headers['x-firebase-uid'];
    
    console.log('📞 Number reservation tracking:', {
      user: { firebaseUid },
      reservation: { 
        phoneNumber, 
        numberType,
        countryName,
        reservationId,
        expiryTime 
      }
    });

    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      // Get user_id from firebase_uid
      const [users] = await connection.execute(
        'SELECT user_id FROM users WHERE firebase_uid = ?',
        [firebaseUid]
      );

      if (users.length === 0) {
        throw new Error('User not found');
      }

      const userId = users[0].user_id;

      // Insert number reservation WITH selection IDs
      const [result] = await connection.execute(
        `INSERT INTO number_reservations 
         (user_id, phone_number, raw_number, number_type, country_name, country_iso, 
          prefix, did_group_id, available_did_id, country_selection_id, 
          number_type_selection_id, reservation_expires_at, status) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`,
        [
          userId, 
          phoneNumber, 
          rawNumber, 
          numberType, 
          countryName, 
          countryIso,
          prefix || null,
          didGroupId || null,
          availableDidId || null,
          countrySelectionId || null, // ADD THIS
          numberTypeSelectionId || null, // ADD THIS
          expiryTime ? new Date(expiryTime) : null
        ]
      );

      const reservationDbId = result.insertId;

      // If payment details are provided, insert into payments table
      if (setupCost || monthlyCost) {
        await connection.execute(
          `INSERT INTO payments 
           (user_id, reservation_id, amount, currency, payment_method, status, payment_details) 
           VALUES (?, ?, ?, 'USD', 'reservation', 'pending', ?)`,
          [
            userId,
            reservationDbId,
            parseFloat(setupCost) + parseFloat(monthlyCost) || 0,
            JSON.stringify({
              incoming_rate: incomingRate,
              setup_cost: setupCost,
              monthly_cost: monthlyCost,
              channels_included: channelsIncluded,
              api_reservation_id: reservationId
            })
          ]
        );
      }

      await connection.commit();
      connection.release();

      console.log(`✅ Number reservation saved: ${phoneNumber} for user ${userId}`);

      res.json({ 
        success: true, 
        reservationId: reservationDbId,
        message: 'Number reservation tracked successfully'
      });

    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
    
  } catch (error) {
    console.error('❌ Error tracking number reservation:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to track number reservation',
      message: error.message 
    });
  }
});


// Get all number reservations (admin) - UPDATED
app.get('/api/admin/number-reservations', async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT 
        nr.reservation_id,
        nr.user_id,
        u.email,
        u.name as user_name,
        u.phone as user_phone,
        nr.phone_number,
        nr.raw_number,
        nr.number_type,
        nr.country_name,
        nr.country_iso,
        nr.prefix,
        nr.did_group_id,
        nr.available_did_id,
        nr.country_selection_id,
        nr.number_type_selection_id,
        cs.selected_at as country_selected_at,
        nts.selected_at as number_type_selected_at,
        nr.reservation_expires_at,
        nr.reserved_at,
        nr.status,
        p.payment_id,
        p.amount,
        p.currency,
        p.payment_method,
        p.status as payment_status,
        p.payment_details,
        p.created_at as payment_created
      FROM number_reservations nr
      JOIN users u ON nr.user_id = u.user_id
      LEFT JOIN country_selections cs ON nr.country_selection_id = cs.selection_id
      LEFT JOIN number_type_selections nts ON nr.number_type_selection_id = nts.selection_id
      LEFT JOIN payments p ON nr.reservation_id = p.reservation_id
      ORDER BY nr.reserved_at DESC
    `);

    res.json({ 
      success: true, 
      reservations: rows,
      count: rows.length
    });
    
  } catch (error) {
    console.error('Error fetching number reservations:', error);
    res.status(500).json({ 
      error: 'Failed to fetch number reservations',
      message: error.message 
    });
  }
});

// Get user's own number reservations
app.get('/api/user/my-reservations', async (req, res) => {
  try {
    const firebaseUid = req.headers['x-firebase-uid'];
    
    const [rows] = await pool.execute(`
      SELECT 
        nr.reservation_id,
        nr.phone_number,
        nr.raw_number,
        nr.number_type,
        nr.country_name,
        nr.country_iso,
        nr.prefix,
        nr.reservation_expires_at,
        nr.reserved_at,
        nr.status,
        p.amount,
        p.currency,
        p.payment_method,
        p.status as payment_status,
        p.payment_details
      FROM number_reservations nr
      JOIN users u ON nr.user_id = u.user_id
      LEFT JOIN payments p ON nr.reservation_id = p.reservation_id
      WHERE u.firebase_uid = ?
      ORDER BY nr.reserved_at DESC
    `, [firebaseUid]);

    res.json({ 
      success: true, 
      reservations: rows,
      count: rows.length
    });
    
  } catch (error) {
    console.error('Error fetching user reservations:', error);
    res.status(500).json({ 
      error: 'Failed to fetch user reservations',
      message: error.message 
    });
  }
});
// Add test data - FIXED (no api_key)
app.post('/api/admin/add-test-data', async (req, res) => {
  try {
    const { userEmail, countryName, countryIso, countryId } = req.body;
    
    // Generate a unique firebase UID for test
    const testFirebaseUid = `test-${Date.now()}`;
    
    // Create test user
    const [userResult] = await pool.execute(
      `INSERT INTO users (firebase_uid, email, name) 
       VALUES (?, ?, ?)`,
      [testFirebaseUid, userEmail || 'test@example.com', 'Test User']
    );
    
    // Create test selection
    await pool.execute(
      `INSERT INTO country_selections (user_id, country_name, country_iso, country_id) 
       VALUES (?, ?, ?, ?)`,
      [userResult.insertId, countryName || 'Test Country', countryIso || 'TC', countryId || 'test-id']
    );
    
    res.json({ 
      success: true, 
      message: 'Test data added to MySQL',
      userId: userResult.insertId
    });
    
  } catch (error) {
    console.error('Error adding test data:', error);
    res.status(500).json({ 
      error: 'Failed to add test data',
      message: error.message 
    });
  }
});

// Get database statistics
app.get('/api/admin/stats', async (req, res) => {
  try {
    const [[userCount]] = await pool.execute('SELECT COUNT(*) as count FROM users');
    const [[selectionCount]] = await pool.execute('SELECT COUNT(*) as count FROM country_selections');
    
    res.json({
      success: true, 
      stats: {
        total_users: userCount.count,
        total_country_selections: selectionCount.count,
        database: 'MySQL'
      }
    });
  } catch (error) {
    res.status(500).json({ 
      success: false,
      error: 'Failed to get statistics',
      message: error.message 
    });
  }
});

// Server info
app.get('/api/info', (req, res) => {
  res.json({
    name: 'SecureTalk Server with MySQL',
    version: '1.0.0',
    database: 'MySQL',
    endpoints: [
      'GET  /api/health',
      'GET  /api/test/db',
      'POST /api/track/country-selection',
      'GET  /api/admin/user-country-selections',
      'GET  /user/my-country-selections',
      'GET  /api/admin/users',
      'POST /api/admin/add-test-data',
      'GET  /api/admin/stats'
    ]
  });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`🚀 SecureTalk Server running on http://0.0.0.0:${PORT}`);
  console.log(`📊 Health: http://localhost:3000/api/health`);
  console.log(`🌍 Country data: http://localhost:3000/api/admin/user-country-selections`);
  console.log(`📱 Flutter app should connect to: http://192.168.1.33:${PORT} (Physical device)`);
  
  // Test database connection
  await testConnection();
});