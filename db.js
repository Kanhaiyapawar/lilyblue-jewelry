require('dotenv').config();
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing in your .env file.');
}

const isLocal =
  process.env.DATABASE_URL.includes('localhost') ||
  process.env.DATABASE_URL.includes('127.0.0.1');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false }
});

const starterProducts = [
  { name: "Celeste Solitaire Ring", category: "Rings", metal: "18k Gold", price: 134000, tag: "Bestseller", sizes: ["5", "6", "7", "8"], desc: "0.75ct oval-cut solitaire set in a low-profile 18k yellow gold bezel.", shape: "ring-diamond", imageUrl: "" },
  { name: "Lumiere Layered Necklace", category: "Necklaces", metal: "18k Gold", price: 90500, tag: "Signature", sizes: ["16 in", "18 in", "20 in"], desc: "Delicate dual-strand cable chain accented with flush-set diamond stations.", shape: "necklace", imageUrl: "" },
  { name: "Seraphina Pearl Drops", category: "Earrings", metal: "Rose Gold", price: 59000, tag: "New", sizes: ["One Size"], desc: "Lustrous AAA freshwater baroque pearls suspended from 18k rose gold huggies.", shape: "earrings", imageUrl: "" },
  { name: "Vespera Tennis Bracelet", category: "Bracelets", metal: "Sterling Silver", price: 103500, tag: "Limited", sizes: ["6.5 in", "7 in", "7.5 in"], desc: "Articulated four-prong setting featuring 3.20ct total weight white sapphires.", shape: "bracelet", imageUrl: "" },
  { name: "Verdant Emerald Pendant", category: "Necklaces", metal: "18k Gold", price: 119000, tag: "", sizes: ["16 in", "18 in"], desc: "Step-cut Zambian emerald framed in brushed satin 18k gold.", shape: "emerald", imageUrl: "" },
  { name: "Aurelia Signet Ring", category: "Rings", metal: "Rose Gold", price: 73000, tag: "", sizes: ["5", "6", "7", "8", "9"], desc: "Heirloom cushion-face signet crafted for custom engraving or solo wear.", shape: "signet", imageUrl: "" },
  { name: "Sculpted Dome Hoops", category: "Earrings", metal: "18k Gold", price: 48000, tag: "Bestseller", sizes: ["20 mm", "28 mm"], desc: "Featherlight hollow-form 18k gold hoops with hidden click-top closure.", shape: "hoops", imageUrl: "" },
  { name: "Solstice Diamond Cuff", category: "Bracelets", metal: "Sterling Silver", price: 79500, tag: "", sizes: ["S/M", "M/L"], desc: "Architectural open bangle tipped with twin trillion-cut stones.", shape: "cuff", imageUrl: "" }
];

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      category VARCHAR(50) NOT NULL,
      metal VARCHAR(50) NOT NULL,
      price INTEGER NOT NULL,
      tag VARCHAR(50) DEFAULT '',
      sizes JSONB NOT NULL,
      description TEXT NOT NULL,
      shape VARCHAR(50) NOT NULL,
      image_url TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url TEXT DEFAULT '';`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_settings (
      key VARCHAR(80) PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  await pool.query(`
    INSERT INTO site_settings (key, value)
    VALUES ('hero_image_url', '/hero-model.png')
    ON CONFLICT (key) DO NOTHING;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(150) UNIQUE NOT NULL,
      phone VARCHAR(30) DEFAULT '',
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      order_code VARCHAR(30) UNIQUE NOT NULL,
      items JSONB NOT NULL,
      subtotal NUMERIC(12, 2) NOT NULL,
      discount NUMERIC(12, 2) NOT NULL,
      total NUMERIC(12, 2) NOT NULL,
      currency VARCHAR(10) DEFAULT 'INR',
      total_inr NUMERIC(12, 2) DEFAULT 0,
      customer_name VARCHAR(120) DEFAULT '',
      customer_email VARCHAR(150) DEFAULT '',
      customer_phone VARCHAR(30) DEFAULT '',
      shipping_address TEXT DEFAULT '',
      payment_method VARCHAR(40) DEFAULT 'Online Payment',
      payment_status VARCHAR(30) DEFAULT 'Paid',
      razorpay_order_id VARCHAR(100) DEFAULT '',
      razorpay_payment_id VARCHAR(100) DEFAULT '',
      estimated_delivery VARCHAR(40) DEFAULT '',
      status VARCHAR(30) DEFAULT 'Order Placed',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN subtotal TYPE NUMERIC(12, 2);`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN discount TYPE NUMERIC(12, 2);`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN total TYPE NUMERIC(12, 2);`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT 'INR';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_inr NUMERIC(12, 2) DEFAULT 0;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_name VARCHAR(120) DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_email VARCHAR(150) DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(30) DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_address TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(40) DEFAULT 'Online Payment';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) DEFAULT 'Paid';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id VARCHAR(100) DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id VARCHAR(100) DEFAULT '';`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_delivery VARCHAR(40) DEFAULT '';`);
  await pool.query(`UPDATE orders SET total_inr = total WHERE total_inr = 0;`);
  await pool.query(`UPDATE orders SET status = 'Order Placed' WHERE status = 'Confirmed';`);

  const { rows } = await pool.query('SELECT COUNT(*) FROM products');
  if (parseInt(rows[0].count, 10) === 0) {
    for (const p of starterProducts) {
      await pool.query(
        `INSERT INTO products (name, category, metal, price, tag, sizes, description, shape, image_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [p.name, p.category, p.metal, p.price, p.tag, JSON.stringify(p.sizes), p.desc, p.shape, p.imageUrl]
      );
    }
    console.log('Seeded 8 starter jewelry pieces into PostgreSQL.');
  }
}

module.exports = { pool, initDB };