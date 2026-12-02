import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { calculateDiscountPct } from '../src/lib/commerce';
import type { GarmentSize, Product, ProductColor, ProductVariant } from '../src/types/store';

export const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
export const BUNDLED_DATA_DIR = path.resolve(process.cwd(), 'data');
export const DATA_DIR = IS_VERCEL ? '/tmp/zevrn-data' : BUNDLED_DATA_DIR;
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'zevrn.db');
if (IS_VERCEL && !fs.existsSync(DB_PATH)) {
  const bundledDb = path.join(BUNDLED_DATA_DIR, 'zevrn.db');
  if (fs.existsSync(bundledDb)) {
    fs.copyFileSync(bundledDb, DB_PATH);
  }
  const bundledUploads = path.join(BUNDLED_DATA_DIR, 'uploads');
  if (fs.existsSync(bundledUploads)) {
    for (const file of fs.readdirSync(bundledUploads)) {
      const src = path.join(bundledUploads, file);
      const dest = path.join(UPLOADS_DIR, file);
      if (fs.statSync(src).isFile() && !fs.existsSync(dest)) {
        fs.copyFileSync(src, dest);
      }
    }
  }
}

export const db = new Database(DB_PATH);
try {
  db.pragma('journal_mode = WAL');
} catch {
  // Fallback safely if environment restricts WAL locking
}
db.pragma('foreign_keys = ON');

export function initDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer',
      reset_token TEXT,
      reset_expires TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      category_slug TEXT NOT NULL,
      description TEXT NOT NULL,
      fabric_info TEXT NOT NULL,
      washing_instructions TEXT NOT NULL,
      original_price INTEGER NOT NULL,
      selling_price INTEGER NOT NULL,
      discount_pct INTEGER NOT NULL DEFAULT 0,
      is_new_arrival INTEGER NOT NULL DEFAULT 0,
      is_best_seller INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      images_json TEXT NOT NULL DEFAULT '[]',
      colors_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS product_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      size TEXT NOT NULL,
      color TEXT NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      sku_variant TEXT NOT NULL,
      UNIQUE(product_id, size, color)
    );

    CREATE TABLE IF NOT EXISTS addresses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      street TEXT NOT NULL,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      pin_code TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('percent', 'flat')),
      value INTEGER NOT NULL,
      min_order INTEGER NOT NULL DEFAULT 0,
      max_discount INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      shipping_address_json TEXT NOT NULL,
      billing_address_json TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      discount_amount INTEGER NOT NULL DEFAULT 0,
      coupon_code TEXT,
      shipping_fee INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'PENDING',
      order_status TEXT NOT NULL DEFAULT 'PLACED',
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      sku TEXT NOT NULL,
      size TEXT NOT NULL,
      color TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price INTEGER NOT NULL,
      line_total INTEGER NOT NULL,
      image TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      gateway TEXT NOT NULL,
      gateway_order_id TEXT,
      gateway_payment_id TEXT,
      gateway_signature TEXT,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL,
      raw_payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      courier_name TEXT NOT NULL DEFAULT 'ZEVRN Logistics / Delhivery',
      tracking_number TEXT NOT NULL DEFAULT '',
      awb_code TEXT NOT NULL DEFAULT '',
      shipping_label_url TEXT,
      delivery_status TEXT NOT NULL DEFAULT 'ORDER_RECEIVED',
      estimated_delivery TEXT NOT NULL DEFAULT '',
      events_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      type TEXT NOT NULL CHECK(type IN ('CANCEL', 'RETURN')),
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'REQUESTED',
      refund_amount INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS banners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slot TEXT NOT NULL UNIQUE,
      headline TEXT NOT NULL,
      subheading TEXT NOT NULL,
      cta_text TEXT NOT NULL,
      cta_link TEXT NOT NULL,
      image_url TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS contact_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  seedInitialData();
}

function seedInitialData(): void {
  const categoryCount = (db.prepare('SELECT COUNT(*) as c FROM categories').get() as { c: number }).c;
  if (categoryCount === 0) {
    const insertCat = db.prepare(
      'INSERT INTO categories (name, slug, description, sort_order) VALUES (?, ?, ?, ?)'
    );
    const categories = [
      ['Oversized T-Shirts', 'oversized-t-shirts', 'Heavyweight 280 GSM drop-shoulder boxy silhouettes.', 1],
      ['Regular Fit T-Shirts', 'regular-fit-t-shirts', 'Precision-cut 240 GSM Supima & compact jersey staples.', 2],
      ['Hoodies', 'hoodies', 'Structured 480 GSM fleece hoodies with double-lined hoods.', 3],
      ['Sweatshirts', 'sweatshirts', '420 GSM French terry crewnecks built for layering.', 4],
      ['Streetwear Essentials', 'streetwear-essentials', 'Tailored pleated cargos, overshirts, and utility sets.', 5],
    ];
    for (const row of categories) {
      insertCat.run(...row);
    }
  }

  const productCount = (db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number }).c;
  if (productCount === 0) {
    const insertProd = db.prepare(`
      INSERT INTO products (
        sku, name, slug, category_slug, description, fabric_info, washing_instructions,
        original_price, selling_price, discount_pct, is_new_arrival, is_best_seller, status,
        images_json, colors_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `);
    const insertVar = db.prepare(`
      INSERT INTO product_variants (product_id, size, color, stock, sku_variant)
      VALUES (?, ?, ?, ?, ?)
    `);

    const IMG_TEE = '/src/assets/images/product_oversized_tee_obsidian_1795937926001.jpg';
    const IMG_HOODIE = '/src/assets/images/product_heavyweight_hoodie_ash_1795937925494.jpg';
    const IMG_SWEAT = '/src/assets/images/product_sweatshirt_bone_1795937926834.jpg';
    const IMG_CARGO = '/src/assets/images/product_essentials_cargo_1795937927478.jpg';
    const IMG_HERO = '/src/assets/images/hero_zevrn_campaign_1795937925276.jpg';
    const IMG_GALLERY = '/src/assets/images/campaign_editorial_duo_1795937927456.jpg';

    const seedProducts: Array<{
      sku: string;
      name: string;
      slug: string;
      categorySlug: string;
      description: string;
      fabricInfo: string;
      washingInstructions: string;
      originalPrice: number;
      sellingPrice: number;
      isNewArrival: number;
      isBestSeller: number;
      images: string[];
      colors: ProductColor[];
      stockBySize: Record<GarmentSize, number>;
    }> = [
      {
        sku: 'ZVR-OST-001',
        name: 'Monolith Boxy Oversized Tee',
        slug: 'monolith-boxy-oversized-tee',
        categorySlug: 'oversized-t-shirts',
        description:
          'Engineered for architectural drape. Cut in a relaxed drop-shoulder boxy silhouette with a thick 1.2-inch ribbed collar that holds structure wear after wear.',
        fabricInfo: '100% Combed Ring-Spun Indian Cotton · 280 GSM Heavyweight Jersey · Pre-shrunk bio-wash finish.',
        washingInstructions: 'Machine wash cold inside out. Do not tumble dry. Dry flat in shade. Steam or warm iron on reverse.',
        originalPrice: 2499,
        sellingPrice: 1899,
        isNewArrival: 1,
        isBestSeller: 1,
        images: [IMG_TEE, IMG_GALLERY, IMG_HERO],
        colors: [
          { name: 'Obsidian Black', hex: '#0F0F12' },
          { name: 'Washed Charcoal', hex: '#34353A' },
        ],
        stockBySize: { XS: 4, S: 12, M: 18, L: 15, XL: 8, XXL: 0 },
      },
      {
        sku: 'ZVR-OST-002',
        name: 'Raw Edge Drop-Shoulder Tee',
        slug: 'raw-edge-drop-shoulder-tee',
        categorySlug: 'oversized-t-shirts',
        description:
          'Garment-dyed heavyweight tee featuring subtle tonal seam detailing and an elongated sleeve profile designed for modern urban layering.',
        fabricInfo: '100% Organic Cotton · 290 GSM Enzyme-Washed French Single Jersey.',
        washingInstructions: 'Gentle cold wash with similar colours. Avoid bleach. Line dry.',
        originalPrice: 2799,
        sellingPrice: 2199,
        isNewArrival: 1,
        isBestSeller: 0,
        images: [IMG_TEE, IMG_SWEAT],
        colors: [
          { name: 'Pitch Black', hex: '#141416' },
          { name: 'Bone Cream', hex: '#EAE5DA' },
        ],
        stockBySize: { XS: 0, S: 9, M: 14, L: 11, XL: 6, XXL: 4 },
      },
      {
        sku: 'ZVR-RFT-003',
        name: 'Architectural Core Regular Tee',
        slug: 'architectural-core-regular-tee',
        categorySlug: 'regular-fit-t-shirts',
        description:
          'Clean everyday proportion with zero excess bulk. Designed to sit sharply at the shoulder and layer effortlessly beneath overshirts and outerwear.',
        fabricInfo: '95% Supima Cotton, 5% Elastane · 240 GSM Compact Knit.',
        washingInstructions: 'Machine wash cold at 30°C. Do not wring. Low iron.',
        originalPrice: 1899,
        sellingPrice: 1499,
        isNewArrival: 0,
        isBestSeller: 1,
        images: [IMG_SWEAT, IMG_TEE],
        colors: [
          { name: 'Bone White', hex: '#EFECE6' },
          { name: 'Obsidian Black', hex: '#111114' },
        ],
        stockBySize: { XS: 8, S: 16, M: 20, L: 14, XL: 10, XXL: 5 },
      },
      {
        sku: 'ZVR-RFT-004',
        name: 'Atelier Tailored Crew Tee',
        slug: 'atelier-tailored-crew-tee',
        categorySlug: 'regular-fit-t-shirts',
        description:
          'Minimalist regular-fit t-shirt finished with double-needle coverstitch seams and high-recovery neckline ribbing.',
        fabricInfo: '100% Long-Staple Cotton · 235 GSM Mercersized Interlock.',
        washingInstructions: 'Cold machine wash. Dry flat. Do not dry clean.',
        originalPrice: 1799,
        sellingPrice: 1399,
        isNewArrival: 0,
        isBestSeller: 0,
        images: [IMG_TEE, IMG_CARGO],
        colors: [
          { name: 'Charcoal Slate', hex: '#2B2D31' },
        ],
        stockBySize: { XS: 6, S: 10, M: 12, L: 9, XL: 0, XXL: 3 },
      },
      {
        sku: 'ZVR-HDY-005',
        name: '480GSM Raw Fleece Hoodie',
        slug: '480gsm-raw-fleece-hoodie',
        categorySlug: 'hoodies',
        description:
          'Our signature heavyweight boxy hoodie. Features a self-standing double-lined hood, no-drawstring clean collar, concealed side-seam pockets, and dense 2x2 ribbed cuffs.',
        fabricInfo: '100% Heavyweight Loopback French Terry Cotton · 480 GSM · Garment Enzyme Wash.',
        washingInstructions: 'Cold gentle wash separately. Dry flat on towel to preserve boxy geometry. Do not tumble dry.',
        originalPrice: 5499,
        sellingPrice: 4499,
        isNewArrival: 1,
        isBestSeller: 1,
        images: [IMG_HOODIE, IMG_HERO, IMG_GALLERY],
        colors: [
          { name: 'Washed Ash', hex: '#43464B' },
          { name: 'Obsidian Black', hex: '#0E0E10' },
        ],
        stockBySize: { XS: 3, S: 8, M: 11, L: 9, XL: 5, XXL: 2 },
      },
      {
        sku: 'ZVR-HDY-006',
        name: 'Brutalist Zip & Pullover Hoodie',
        slug: 'brutalist-pullover-hoodie',
        categorySlug: 'hoodies',
        description:
          'Dropped shoulder silhouette in brushed heavy fleece with tonal back seam panelling and deep kangaroo pocket.',
        fabricInfo: '85% Combed Cotton, 15% Recycled Poly Fleece · 460 GSM Brushed Interior.',
        washingInstructions: 'Machine wash cold inside out. Lay flat to dry.',
        originalPrice: 5799,
        sellingPrice: 4699,
        isNewArrival: 1,
        isBestSeller: 0,
        images: [IMG_HERO, IMG_HOODIE],
        colors: [
          { name: 'Pitch Black', hex: '#0A0A0C' },
        ],
        stockBySize: { XS: 0, S: 6, M: 10, L: 7, XL: 4, XXL: 2 },
      },
      {
        sku: 'ZVR-SWT-007',
        name: 'Structured French Terry Crewneck',
        slug: 'structured-french-terry-crewneck',
        categorySlug: 'sweatshirts',
        description:
          'Minimalist architectural crewneck sweatshirt in neutral bone tone. Built with gusseted side panels and a slightly cropped boxy waist.',
        fabricInfo: '100% Heavyweight Unbrushed French Terry · 420 GSM.',
        washingInstructions: 'Cold gentle cycle. Do not bleach. Reshape while damp.',
        originalPrice: 4299,
        sellingPrice: 3499,
        isNewArrival: 1,
        isBestSeller: 1,
        images: [IMG_SWEAT, IMG_GALLERY],
        colors: [
          { name: 'Bone Cream', hex: '#EAE4D7' },
          { name: 'Obsidian Black', hex: '#121215' },
        ],
        stockBySize: { XS: 5, S: 11, M: 15, L: 12, XL: 6, XXL: 0 },
      },
      {
        sku: 'ZVR-ESS-008',
        name: 'Pleated Utility Cargo & Cropped Jacket',
        slug: 'pleated-utility-cargo-set',
        categorySlug: 'streetwear-essentials',
        description:
          'Tailored streetwear trousers and cropped outerwear engineered in crisp cotton twill with concealed bellows pockets and matte hardware.',
        fabricInfo: '100% Japanese-Milled Cotton Cavalry Twill · 320 GSM Water-Repellent Finish.',
        washingInstructions: 'Dry clean recommended or cold delicate wash. Warm iron.',
        originalPrice: 5999,
        sellingPrice: 4999,
        isNewArrival: 1,
        isBestSeller: 1,
        images: [IMG_CARGO, IMG_GALLERY],
        colors: [
          { name: 'Matte Black', hex: '#101013' },
        ],
        stockBySize: { XS: 2, S: 7, M: 9, L: 8, XL: 4, XXL: 2 },
      },
    ];

    for (const p of seedProducts) {
      const discountPct = calculateDiscountPct(p.originalPrice, p.sellingPrice);
      const info = insertProd.run(
        p.sku,
        p.name,
        p.slug,
        p.categorySlug,
        p.description,
        p.fabricInfo,
        p.washingInstructions,
        p.originalPrice,
        p.sellingPrice,
        discountPct,
        p.isNewArrival,
        p.isBestSeller,
        JSON.stringify(p.images),
        JSON.stringify(p.colors)
      );
      const productId = Number(info.lastInsertRowid);
      for (const color of p.colors) {
        for (const size of ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as GarmentSize[]) {
          const stock = p.stockBySize[size] ?? 0;
          const colorCode = color.name.slice(0, 3).toUpperCase();
          insertVar.run(productId, size, color.name, stock, `${p.sku}-${colorCode}-${size}`);
        }
      }
    }
  }

  const couponCount = (db.prepare('SELECT COUNT(*) as c FROM coupons').get() as { c: number }).c;
  if (couponCount === 0) {
    const insertCoupon = db.prepare(
      'INSERT INTO coupons (code, type, value, min_order, max_discount, active) VALUES (?, ?, ?, ?, ?, 1)'
    );
    insertCoupon.run('ZEVRN10', 'percent', 10, 1999, 750);
    insertCoupon.run('FIRST500', 'flat', 500, 3499, null);
  }

  const bannerCount = (db.prepare('SELECT COUNT(*) as c FROM banners').get() as { c: number }).c;
  if (bannerCount === 0) {
    const insertBanner = db.prepare(
      'INSERT INTO banners (slot, headline, subheading, cta_text, cta_link, image_url, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
    );
    insertBanner.run(
      'hero',
      'DEFINE YOUR OWN STYLE.',
      'Not made to fit in. Made to stand out.',
      'SHOP NOW',
      '/shop',
      '/src/assets/images/hero_zevrn_campaign_1795937925276.jpg'
    );
    insertBanner.run(
      'campaign',
      'WEAR YOUR IDENTITY.',
      'Drop 01 · Heavyweight architectural essentials tailored in India.',
      'EXPLORE COLLECTION',
      '/collections',
      '/src/assets/images/campaign_editorial_duo_1795937927456.jpg'
    );
  }

  const settingsDefaults: Array<[string, string]> = [
    ['cod_enabled', 'true'],
    ['free_shipping_threshold', '2499'],
    ['razorpay_mode', 'test'],
  ];
  const insertSetting = db.prepare('INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of settingsDefaults) {
    insertSetting.run(k, v);
  }

  // Seed one sample completed order for immediate tracking demo
  const orderCount = (db.prepare('SELECT COUNT(*) as c FROM orders').get() as { c: number }).c;
  if (orderCount === 0) {
    const firstProd = db.prepare('SELECT id, name, sku, selling_price, images_json FROM products LIMIT 1').get() as {
      id: number;
      name: string;
      sku: string;
      selling_price: number;
      images_json: string;
    } | undefined;
    if (firstProd) {
      const imgs = JSON.parse(firstProd.images_json) as string[];
      const addr = {
        fullName: 'Aarav Mehta',
        phone: '9876543210',
        email: 'aarav@zevrn.in',
        street: '14 Linking Road, Bandra West',
        city: 'Mumbai',
        state: 'Maharashtra',
        pinCode: '400050',
      };
      const oInfo = db
        .prepare(
          `INSERT INTO orders (
            order_number, user_id, customer_name, customer_email, customer_phone,
            shipping_address_json, billing_address_json, subtotal, discount_amount, coupon_code,
            shipping_fee, total_amount, payment_method, payment_status, order_status, idempotency_key
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, 'RAZORPAY', 'PAID', 'SHIPPED', 'seed-order-1')`
        )
        .run(
          'ZVR-2026-1001',
          addr.fullName,
          addr.email,
          addr.phone,
          JSON.stringify(addr),
          JSON.stringify(addr),
          firstProd.selling_price * 2,
          firstProd.selling_price * 2
        );
      const oid = Number(oInfo.lastInsertRowid);
      db.prepare(
        `INSERT INTO order_items (order_id, product_id, product_name, sku, size, color, quantity, unit_price, line_total, image)
         VALUES (?, ?, ?, ?, 'L', 'Obsidian Black', 2, ?, ?, ?)`
      ).run(oid, firstProd.id, firstProd.name, firstProd.sku, firstProd.selling_price, firstProd.selling_price * 2, imgs[0] || '');

      db.prepare(
        `INSERT INTO payments (order_id, gateway, gateway_order_id, gateway_payment_id, amount, currency, status)
         VALUES (?, 'RAZORPAY', 'order_seed_1001', 'pay_seed_1001', ?, 'INR', 'PAID')`
      ).run(oid, firstProd.selling_price * 2);

      db.prepare(
        `INSERT INTO shipments (order_id, courier_name, tracking_number, awb_code, delivery_status, estimated_delivery, events_json)
         VALUES (?, 'BlueDart Air Express', 'ZVRBD8849201', 'AWB8849201', 'IN_TRANSIT', '2–3 business days', ?)`
      ).run(
        oid,
        JSON.stringify([
          { timestamp: '2026-11-26 11:20', status: 'Order Confirmed', location: 'Mumbai Atelier', note: 'Payment verified via Razorpay.' },
          { timestamp: '2026-11-27 16:45', status: 'Packed & Quality Checked', location: 'Mumbai Warehouse', note: 'Dispatched to courier hub.' },
          { timestamp: '2026-11-28 09:10', status: 'In Transit', location: 'Mumbai Western Hub', note: 'Arrived at destination sorting facility.' },
        ])
      );
    }
  }
}

export function mapProductRow(row: Record<string, unknown>): Product {
  const variantsRaw = db
    .prepare('SELECT id, product_id, size, color, stock, sku_variant FROM product_variants WHERE product_id = ?')
    .all(row.id) as Array<{
    id: number;
    product_id: number;
    size: GarmentSize;
    color: string;
    stock: number;
    sku_variant: string;
  }>;

  const variants: ProductVariant[] = variantsRaw.map((v) => ({
    id: v.id,
    productId: v.product_id,
    size: v.size,
    color: v.color,
    stock: v.stock,
    skuVariant: v.sku_variant,
  }));

  const cat = db
    .prepare('SELECT name FROM categories WHERE slug = ?')
    .get(row.category_slug) as { name: string } | undefined;

  return {
    id: Number(row.id),
    sku: String(row.sku),
    name: String(row.name),
    slug: String(row.slug),
    categorySlug: String(row.category_slug),
    categoryName: cat?.name || String(row.category_slug),
    description: String(row.description),
    fabricInfo: String(row.fabric_info),
    washingInstructions: String(row.washing_instructions),
    originalPrice: Number(row.original_price),
    sellingPrice: Number(row.selling_price),
    discountPct: Number(row.discount_pct),
    isNewArrival: Boolean(row.is_new_arrival),
    isBestSeller: Boolean(row.is_best_seller),
    status: (row.status as Product['status']) || 'active',
    images: JSON.parse(String(row.images_json || '[]')),
    colors: JSON.parse(String(row.colors_json || '[]')),
    variants,
    totalStock: variants.reduce((s, v) => s + v.stock, 0),
    createdAt: String(row.created_at),
  };
}
