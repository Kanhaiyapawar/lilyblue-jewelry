require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const Razorpay = require('razorpay');
const cloudinary = require('cloudinary').v2;
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const { pool, initDB } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const USD_TO_INR = parseFloat(process.env.USD_TO_INR) || 92.4;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files (JPG, PNG, WEBP) are allowed.'));
    }
  }
});

function uploadBufferToCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'lilyblue-jewelry',
        resource_type: 'image',
        transformation: [{ width: 900, height: 900, crop: 'limit', quality: 'auto' }]
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    stream.end(buffer);
  });
}

function getEstimatedDeliveryDate(daysAhead = 5) {
  const date = new Date();
  date.setDate(date.getDate() + daysAhead);
  return date.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
}

function computeOrderTotals(rowsById, items, promoCode, currency) {
  const selectedCurrency = String(currency || 'INR').toUpperCase() === 'USD' ? 'USD' : 'INR';
  let subtotalInr = 0;
  const verifiedItems = [];

  for (const item of items) {
    const product = rowsById.get(Number(item.id));
    if (!product) {
      return { error: `Product ID ${item.id} not found.`, status: 404 };
    }
    const qty = Math.max(1, parseInt(item.qty, 10) || 1);
    subtotalInr += product.price * qty;
    verifiedItems.push({
      id: product.id,
      name: product.name,
      metal: product.metal,
      size: item.size || 'One Size',
      qty,
      unitPriceInr: product.price,
      imageUrl: product.image_url || '',
      shape: product.shape
    });
  }

  const codeUpper = (promoCode || '').trim().toUpperCase();
  const isPromoValid = codeUpper === 'LILYBLUE10' || codeUpper === 'AURELIA10';
  const discountInr = isPromoValid ? Math.round(subtotalInr * 0.1) : 0;
  const totalInr = subtotalInr - discountInr;

  const subtotal = selectedCurrency === 'USD' ? Number((subtotalInr / USD_TO_INR).toFixed(2)) : subtotalInr;
  const discount = selectedCurrency === 'USD' ? Number((discountInr / USD_TO_INR).toFixed(2)) : discountInr;
  const total = selectedCurrency === 'USD' ? Number((subtotal - discount).toFixed(2)) : totalInr;

  return {
    selectedCurrency,
    subtotalInr,
    discountInr,
    totalInr,
    subtotal,
    discount,
    total,
    verifiedItems
  };
}

app.use(express.json());

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(
  session({
    store: new pgSession({
      pool,
      createTableIfMissing: true
    }),
    name: 'lilyblue.sid',
    secret: process.env.SESSION_SECRET || 'dev-only-change-in-prod',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 24 * 7
    }
  })
);

app.use(express.static(path.join(__dirname, 'public')));

function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Please sign in or create an account before buying.' });
  }
  next();
}

function requireAdmin(req, res, next) {
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (!configuredPassword) {
    return res.status(500).json({ error: 'ADMIN_PASSWORD is not set in .env.' });
  }
  const provided = req.headers['x-admin-password'];
  if (!provided || provided !== configuredPassword) {
    return res.status(401).json({ error: 'Invalid admin password.' });
  }
  next();
}

// Auth: Create account
app.post('/api/auth/register', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').trim();
  const password = String(req.body.password || '');

  if (!name || !email || password.length < 6) {
    return res.status(400).json({ error: 'Name, valid email, and password (min 6 chars) are required.' });
  }

  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, phone, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, phone`,
      [name, email, phone, passwordHash]
    );

    req.session.userId = rows[0].id;
    res.status(201).json({ user: rows[0] });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Failed to create account.' });
  }
});

// Auth: Sign in
app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT id, name, email, phone, password_hash FROM users WHERE email = $1',
      [email]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const ok = await bcrypt.compare(password, rows[0].password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    req.session.userId = rows[0].id;
    res.json({
      user: {
        id: rows[0].id,
        name: rows[0].name,
        email: rows[0].email,
        phone: rows[0].phone
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Failed to sign in.' });
  }
});

// Auth: Sign out
app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('lilyblue.sid');
    res.json({ ok: true });
  });
});

// Auth: Current user
app.get('/api/auth/me', async (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.json({ user: null });
  }
  try {
    const { rows } = await pool.query(
      'SELECT id, name, email, phone FROM users WHERE id = $1',
      [req.session.userId]
    );
    res.json({ user: rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load session user.' });
  }
});

// Public: Store configuration + Hero Banner photo URL
app.get('/api/config', async (req, res) => {
  let heroImageUrl = '/hero-model.png';
  try {
    const { rows } = await pool.query(
      `SELECT value FROM site_settings WHERE key = 'hero_image_url'`
    );
    if (rows.length && rows[0].value) {
      heroImageUrl = rows[0].value;
    }
  } catch (_) {}

  res.json({
    defaultCurrency: 'INR',
    usdToInr: USD_TO_INR,
    heroImageUrl
  });
});

// Admin: Save new Hero Banner photo URL
app.patch('/api/admin/hero-image', requireAdmin, async (req, res) => {
  const { imageUrl } = req.body;
  if (typeof imageUrl !== 'string' || !imageUrl.trim()) {
    return res.status(400).json({ error: 'Valid image URL is required.' });
  }

  try {
    await pool.query(
      `INSERT INTO site_settings (key, value)
       VALUES ('hero_image_url', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [imageUrl.trim()]
    );
    res.json({ heroImageUrl: imageUrl.trim() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update hero banner photo.' });
  }
});

// Public: Fetch all jewelry pieces (prices stored in INR)
app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, category, metal, price, tag, sizes, description AS "desc", shape, COALESCE(image_url, '') AS "imageUrl"
       FROM products
       ORDER BY id ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load products from database.' });
  }
});

// Auth: Orders for logged-in customer
app.get('/api/orders/my', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         order_code AS "orderId", items, subtotal, discount, total,
         COALESCE(currency, 'INR') AS currency, COALESCE(total_inr, total) AS "totalInr",
         COALESCE(customer_name, '') AS "customerName",
         COALESCE(customer_email, '') AS "customerEmail",
         COALESCE(customer_phone, '') AS "customerPhone",
         COALESCE(shipping_address, '') AS "shippingAddress",
         COALESCE(payment_method, 'Cash on Delivery') AS "paymentMethod",
         COALESCE(payment_status, 'COD Pending') AS "paymentStatus",
         COALESCE(razorpay_payment_id, '') AS "paymentId",
         COALESCE(estimated_delivery, '') AS "estimatedDelivery",
         status, created_at AS "createdAt"
       FROM orders
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.session.userId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load your orders.' });
  }
});

// Protected: Create and save a customer order (COD & Demo Online)
app.post('/api/orders', requireAuth, async (req, res) => {
  const { items, promoCode, currency, customer, paymentMethod } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Shopping bag cannot be empty.' });
  }

  const custName = String(customer?.name || '').trim();
  const custEmail = String(customer?.email || '').trim();
  const custPhone = String(customer?.phone || '').trim();
  const custAddress = String(customer?.address || '').trim();

  if (!custName || !custEmail || !custPhone || !custAddress) {
    return res.status(400).json({ error: 'Please complete your name, email, phone, and delivery address.' });
  }

  const allowedMethods = ['Cash on Delivery', 'UPI / Online (Demo)', 'Card / Online (Demo)'];
  const cleanMethod = allowedMethods.includes(paymentMethod) ? paymentMethod : 'Cash on Delivery';
  const paymentStatus = cleanMethod === 'Cash on Delivery' ? 'COD Pending' : 'Paid (Demo)';
  const paymentRef = cleanMethod === 'Cash on Delivery'
    ? 'COD-' + crypto.randomBytes(3).toString('hex').toUpperCase()
    : 'PAY-' + crypto.randomBytes(4).toString('hex').toUpperCase();

  try {
    const ids = [...new Set(items.map(i => parseInt(i.id, 10)).filter(n => !isNaN(n)))];
    const { rows } = await pool.query(
      'SELECT id, name, metal, price, image_url, shape FROM products WHERE id = ANY($1::int[])',
      [ids]
    );
    const rowsById = new Map(rows.map(r => [r.id, r]));
    const calc = computeOrderTotals(rowsById, items, promoCode, currency);
    if (calc.error) {
      return res.status(calc.status).json({ error: calc.error });
    }

    const orderCode = 'LB-' + Date.now().toString().slice(-6);
    const estimatedDelivery = getEstimatedDeliveryDate(5);

    const insertRes = await pool.query(
      `INSERT INTO orders (
        user_id, order_code, items, subtotal, discount, total, currency, total_inr,
        customer_name, customer_email, customer_phone, shipping_address,
        payment_method, payment_status, razorpay_payment_id, estimated_delivery, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'Order Placed')
      RETURNING
        order_code AS "orderId", items, subtotal, discount, total,
        currency, total_inr AS "totalInr",
        customer_name AS "customerName", customer_email AS "customerEmail",
        customer_phone AS "customerPhone", shipping_address AS "shippingAddress",
        payment_method AS "paymentMethod", payment_status AS "paymentStatus",
        razorpay_payment_id AS "paymentId", estimated_delivery AS "estimatedDelivery",
        status, created_at AS "createdAt"`,
      [
        req.session.userId, orderCode, JSON.stringify(calc.verifiedItems), calc.subtotal, calc.discount, calc.total,
        calc.selectedCurrency, calc.totalInr, custName, custEmail, custPhone, custAddress,
        cleanMethod, paymentStatus, paymentRef, estimatedDelivery
      ]
    );

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save order to database.' });
  }
});

// Protected: Create Razorpay Order for QR / UPI / Card Checkout
app.post('/api/payment/razorpay/create', requireAuth, async (req, res) => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ error: 'RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is missing in .env.' });
  }

  const { items, promoCode, currency } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Shopping bag cannot be empty.' });
  }

  try {
    const ids = [...new Set(items.map(i => parseInt(i.id, 10)).filter(n => !isNaN(n)))];
    const { rows } = await pool.query(
      'SELECT id, name, metal, price, image_url, shape FROM products WHERE id = ANY($1::int[])',
      [ids]
    );
    const rowsById = new Map(rows.map(r => [r.id, r]));
    const calc = computeOrderTotals(rowsById, items, promoCode, currency);
    if (calc.error) {
      return res.status(calc.status).json({ error: calc.error });
    }

    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET
    });

    const rzpOrder = await razorpay.orders.create({
      amount: Math.round(calc.total * 100),
      currency: calc.selectedCurrency,
      receipt: 'LB-' + Date.now().toString().slice(-6)
    });

    res.json({
      keyId: process.env.RAZORPAY_KEY_ID,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency
    });
  } catch (err) {
    console.error('Razorpay order error:', err);
    res.status(500).json({ error: err?.error?.description || 'Failed to create Razorpay order.' });
  }
});

// Protected: Verify Razorpay Signature & Save Paid Order
app.post('/api/payment/razorpay/verify', requireAuth, async (req, res) => {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    items,
    promoCode,
    currency,
    customer
  } = req.body;

  if (!process.env.RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ error: 'RAZORPAY_KEY_SECRET is missing in .env.' });
  }
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Incomplete Razorpay payment details.' });
  }

  const custName = String(customer?.name || '').trim();
  const custEmail = String(customer?.email || '').trim();
  const custPhone = String(customer?.phone || '').trim();
  const custAddress = String(customer?.address || '').trim();

  if (!custName || !custEmail || !custPhone || !custAddress) {
    return res.status(400).json({ error: 'Please complete your name, email, phone, and delivery address.' });
  }

  const expectedSig = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const providedBuf = Buffer.from(String(razorpay_signature), 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(400).json({ error: 'Invalid payment signature.' });
  }

  try {
    const ids = [...new Set((items || []).map(i => parseInt(i.id, 10)).filter(n => !isNaN(n)))];
    const { rows } = await pool.query(
      'SELECT id, name, metal, price, image_url, shape FROM products WHERE id = ANY($1::int[])',
      [ids]
    );
    const rowsById = new Map(rows.map(r => [r.id, r]));
    const calc = computeOrderTotals(rowsById, items || [], promoCode, currency);
    if (calc.error) {
      return res.status(calc.status).json({ error: calc.error });
    }

    const orderCode = 'LB-' + Date.now().toString().slice(-6);
    const estimatedDelivery = getEstimatedDeliveryDate(5);

    const insertRes = await pool.query(
      `INSERT INTO orders (
        user_id, order_code, items, subtotal, discount, total, currency, total_inr,
        customer_name, customer_email, customer_phone, shipping_address,
        payment_method, payment_status, razorpay_order_id, razorpay_payment_id, estimated_delivery, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Razorpay (UPI / QR / Card)', 'Paid', $12, $13, $14, 'Order Placed')
      RETURNING
        order_code AS "orderId", items, subtotal, discount, total,
        currency, total_inr AS "totalInr",
        customer_name AS "customerName", customer_email AS "customerEmail",
        customer_phone AS "customerPhone", shipping_address AS "shippingAddress",
        payment_method AS "paymentMethod", payment_status AS "paymentStatus",
        razorpay_payment_id AS "paymentId", estimated_delivery AS "estimatedDelivery",
        status, created_at AS "createdAt"`,
      [
        req.session.userId, orderCode, JSON.stringify(calc.verifiedItems), calc.subtotal, calc.discount, calc.total,
        calc.selectedCurrency, calc.totalInr,
        custName, custEmail, custPhone, custAddress,
        razorpay_order_id, razorpay_payment_id, estimatedDelivery
      ]
    );

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error('Verify save error:', err);
    res.status(500).json({ error: 'Payment succeeded, but order save failed.' });
  }
});

// Public: Customer order lookup by Order ID, Email, or Phone
app.get('/api/orders/track', async (req, res) => {
  const query = String(req.query.q || '').trim();
  const codesRaw = String(req.query.codes || '').trim();

  const codeList = codesRaw
    ? codesRaw.split(',').map(c => c.trim().toUpperCase()).filter(Boolean).slice(0, 20)
    : [];

  if (!query && codeList.length === 0) {
    return res.json([]);
  }

  try {
    let result;
    if (query) {
      const likeVal = `%${query}%`;
      result = await pool.query(
        `SELECT
           order_code AS "orderId", items, subtotal, discount, total,
           COALESCE(currency, 'INR') AS currency, COALESCE(total_inr, total) AS "totalInr",
           COALESCE(customer_name, '') AS "customerName",
           COALESCE(customer_email, '') AS "customerEmail",
           COALESCE(customer_phone, '') AS "customerPhone",
           COALESCE(shipping_address, '') AS "shippingAddress",
           COALESCE(payment_method, 'Cash on Delivery') AS "paymentMethod",
           COALESCE(payment_status, 'COD Pending') AS "paymentStatus",
           COALESCE(razorpay_payment_id, '') AS "paymentId",
           COALESCE(estimated_delivery, '') AS "estimatedDelivery",
           status, created_at AS "createdAt"
         FROM orders
         WHERE UPPER(order_code) = UPPER($1)
            OR LOWER(customer_email) = LOWER($1)
            OR customer_phone ILIKE $2
         ORDER BY created_at DESC
         LIMIT 25`,
        [query, likeVal]
      );
    } else {
      result = await pool.query(
        `SELECT
           order_code AS "orderId", items, subtotal, discount, total,
           COALESCE(currency, 'INR') AS currency, COALESCE(total_inr, total) AS "totalInr",
           COALESCE(customer_name, '') AS "customerName",
           COALESCE(customer_email, '') AS "customerEmail",
           COALESCE(customer_phone, '') AS "customerPhone",
           COALESCE(shipping_address, '') AS "shippingAddress",
           COALESCE(payment_method, 'Cash on Delivery') AS "paymentMethod",
           COALESCE(payment_status, 'COD Pending') AS "paymentStatus",
           COALESCE(razorpay_payment_id, '') AS "paymentId",
           COALESCE(estimated_delivery, '') AS "estimatedDelivery",
           status, created_at AS "createdAt"
         FROM orders
         WHERE UPPER(order_code) = ANY($1::text[])
         ORDER BY created_at DESC`,
        [codeList]
      );
    }

    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch order tracking details.' });
  }
});

// Admin: Upload a real jewelry photo to Cloudinary
app.post('/api/admin/upload', requireAdmin, upload.single('photo'), async (req, res) => {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
    return res.status(500).json({ error: 'Cloudinary keys are missing in .env.' });
  }
  if (!req.file) {
    return res.status(400).json({ error: 'Please select an image file to upload.' });
  }

  try {
    const result = await uploadBufferToCloudinary(req.file.buffer);
    res.status(201).json({ imageUrl: result.secure_url });
  } catch (err) {
    console.error('Cloudinary upload error:', err);
    res.status(500).json({ error: 'Image upload failed. Check your Cloudinary keys in .env.' });
  }
});

// Admin: Add a new jewelry piece (price in INR)
app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const { name, category, metal, price, tag, sizes, desc, shape, imageUrl } = req.body;
  const parsedPrice = parseInt(price, 10);

  if (!name || !category || !metal || isNaN(parsedPrice) || parsedPrice <= 0 || !desc || !shape) {
    return res.status(400).json({ error: 'Please fill in all required product fields.' });
  }

  const cleanImageUrl = typeof imageUrl === 'string' && /^https?:\/\//i.test(imageUrl.trim())
    ? imageUrl.trim()
    : '';

  const sizeArray = Array.isArray(sizes)
    ? sizes
    : String(sizes || 'One Size')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

  try {
    const result = await pool.query(
      `INSERT INTO products (name, category, metal, price, tag, sizes, description, shape, image_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, name, category, metal, price, tag, sizes, description AS "desc", shape, COALESCE(image_url, '') AS "imageUrl"`,
      [
        name.trim(),
        category,
        metal,
        parsedPrice,
        (tag || '').trim(),
        JSON.stringify(sizeArray.length ? sizeArray : ['One Size']),
        desc.trim(),
        shape,
        cleanImageUrl
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add product.' });
  }
});

// Admin: Update INR price on an existing product
app.patch('/api/admin/products/:id/price', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const parsedPrice = parseInt(req.body.price, 10);

  if (isNaN(id)) return res.status(400).json({ error: 'Invalid product ID.' });
  if (isNaN(parsedPrice) || parsedPrice <= 0) {
    return res.status(400).json({ error: 'Please enter a valid positive INR price.' });
  }

  try {
    const result = await pool.query(
      `UPDATE products
       SET price = $1
       WHERE id = $2
       RETURNING id, price`,
      [parsedPrice, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update product price.' });
  }
});

// Admin: Update photo on an existing jewelry piece
app.patch('/api/admin/products/:id/image', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { imageUrl } = req.body;
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid product ID.' });
  if (typeof imageUrl !== 'string' || !/^https?:\/\//i.test(imageUrl.trim())) {
    return res.status(400).json({ error: 'Valid https:// image URL is required.' });
  }

  try {
    const result = await pool.query(
      `UPDATE products
       SET image_url = $1
       WHERE id = $2
       RETURNING id, image_url AS "imageUrl"`,
      [imageUrl.trim(), id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update product photo.' });
  }
});

// Admin: Delete a jewelry piece
app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid product ID.' });

  try {
    const result = await pool.query('DELETE FROM products WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found.' });
    }
    res.json({ deletedId: id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete product.' });
  }
});

// Admin: View all customer orders
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         order_code AS "orderId", items, subtotal, discount, total,
         COALESCE(currency, 'INR') AS currency, COALESCE(total_inr, total) AS "totalInr",
         COALESCE(customer_name, '') AS "customerName",
         COALESCE(customer_email, '') AS "customerEmail",
         COALESCE(customer_phone, '') AS "customerPhone",
         COALESCE(shipping_address, '') AS "shippingAddress",
         COALESCE(payment_method, 'Cash on Delivery') AS "paymentMethod",
         COALESCE(payment_status, 'COD Pending') AS "paymentStatus",
         COALESCE(razorpay_payment_id, '') AS "paymentId",
         COALESCE(estimated_delivery, '') AS "estimatedDelivery",
         status, created_at AS "createdAt"
       FROM orders
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load orders.' });
  }
});

// Admin: Update order status
app.patch('/api/admin/orders/:orderCode', requireAdmin, async (req, res) => {
  const { status } = req.body;
  const allowed = ['Order Placed', 'Processing', 'Shipped', 'Out for Delivery', 'Delivered', 'Cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid order status.' });
  }

  try {
    const result = await pool.query(
      `UPDATE orders
       SET status = $1
       WHERE order_code = $2
       RETURNING order_code AS "orderId", status`,
      [status, req.params.orderCode]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update order status.' });
  }
});

app.use((err, req, res, next) => {
  if (err) {
    return res.status(400).json({ error: err.message || 'Upload error.' });
  }
  next();
});

initDB()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Database connected. Server running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Database connection failed:', err.message);
  });