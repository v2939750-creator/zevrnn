import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  calculateDiscountPct,
  calculateOrderTotals,
  canRequestCancellation,
  canRequestReturn,
  estimatePinServiceability,
  evaluateCoupon,
  validateIndianPhone,
  validateIndianPinCode,
} from '../src/lib/commerce';
import type { Address, Coupon, GarmentSize, Order, OrderItem, Shipment } from '../src/types/store';
import {
  clearSessionCookie,
  extractTokenFromRequest,
  getRazorpayTestOrLiveSecret,
  hashPassword,
  setSessionCookie,
  signRazorpayOrderPayment,
  signSessionToken,
  verifyCsrfHeader,
  verifyPassword,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  verifySessionToken,
} from './auth';
import { db, mapProductRow, UPLOADS_DIR } from './db';
import { getSupabaseConfigStatus, mirrorOrderToSupabase, syncAllToSupabase } from './supabase';

const CUSTOMER_COOKIE = 'zevrn_session';
const ADMIN_COOKIE = 'zevrn_admin_session';

interface AuthenticatedRequest extends Request {
  user?: { userId: number; email: string; role: 'customer' | 'admin' };
}

function attachUser(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const token = extractTokenFromRequest(req, CUSTOMER_COOKIE);
  if (token) {
    const decoded = verifySessionToken(token);
    if (decoded) req.user = decoded;
  }
  next();
}

function requireCustomer(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractTokenFromRequest(req, CUSTOMER_COOKIE);
  const decoded = token ? verifySessionToken(token) : null;
  if (!decoded) {
    res.status(401).json({ error: 'Please sign in to access your account.' });
    return;
  }
  req.user = decoded;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractTokenFromRequest(req, ADMIN_COOKIE);
  const decoded = token ? verifySessionToken(token) : null;
  if (!decoded || decoded.role !== 'admin') {
    res.status(401).json({ error: 'Administrator authentication required.' });
    return;
  }
  req.user = decoded;
  next();
}

function getSetting(key: string, fallback = ''): string {
  const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : fallback;
}

function mapOrderRow(row: Record<string, unknown>): Order {
  const itemsRaw = db
    .prepare('SELECT * FROM order_items WHERE order_id = ?')
    .all(row.id) as Array<Record<string, unknown>>;
  const items: OrderItem[] = itemsRaw.map((i) => ({
    id: Number(i.id),
    orderId: Number(i.order_id),
    productId: Number(i.product_id),
    productName: String(i.product_name),
    sku: String(i.sku),
    size: i.size as GarmentSize,
    color: String(i.color),
    quantity: Number(i.quantity),
    unitPrice: Number(i.unit_price),
    lineTotal: Number(i.line_total),
    image: String(i.image || ''),
  }));

  const shipRow = db.prepare('SELECT * FROM shipments WHERE order_id = ?').get(row.id) as
    | Record<string, unknown>
    | undefined;
  const shipment: Shipment | null = shipRow
    ? {
        id: Number(shipRow.id),
        orderId: Number(shipRow.order_id),
        courierName: String(shipRow.courier_name),
        trackingNumber: String(shipRow.tracking_number),
        awbCode: String(shipRow.awb_code),
        shippingLabelUrl: shipRow.shipping_label_url ? String(shipRow.shipping_label_url) : null,
        deliveryStatus: String(shipRow.delivery_status),
        estimatedDelivery: String(shipRow.estimated_delivery),
        events: JSON.parse(String(shipRow.events_json || '[]')),
        updatedAt: String(shipRow.updated_at),
      }
    : null;

  return {
    id: Number(row.id),
    orderNumber: String(row.order_number),
    userId: row.user_id !== null && row.user_id !== undefined ? Number(row.user_id) : null,
    customerName: String(row.customer_name),
    customerEmail: String(row.customer_email),
    customerPhone: String(row.customer_phone),
    shippingAddress: JSON.parse(String(row.shipping_address_json)),
    billingAddress: JSON.parse(String(row.billing_address_json)),
    subtotal: Number(row.subtotal),
    discountAmount: Number(row.discount_amount),
    couponCode: row.coupon_code ? String(row.coupon_code) : null,
    shippingFee: Number(row.shipping_fee),
    totalAmount: Number(row.total_amount),
    paymentMethod: row.payment_method as Order['paymentMethod'],
    paymentStatus: row.payment_status as Order['paymentStatus'],
    orderStatus: row.order_status as Order['orderStatus'],
    items,
    shipment,
    createdAt: String(row.created_at),
  };
}

export function createApiRouter(): express.Router {
  const router = express.Router();
  router.use(verifyCsrfHeader);
  router.use(attachUser);

  router.get('/health', (_req, res) => {
    res.json({ ok: true, brand: 'ZEVRN' });
  });

  // Public Catalog & Store Settings
  router.get('/settings/public', (_req, res) => {
    const rz = getRazorpayTestOrLiveSecret();
    res.json({
      codEnabled: getSetting('cod_enabled', 'true') === 'true',
      freeShippingThreshold: Number(getSetting('free_shipping_threshold', '2499')),
      razorpayKeyId: rz.keyId,
      razorpayMode: rz.isLive ? 'live' : 'test',
      shiprocketConnected: Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD),
    });
  });

  router.get('/categories', (_req, res) => {
    const rows = db.prepare('SELECT id, name, slug, description, sort_order FROM categories ORDER BY sort_order ASC').all();
    res.json({
      categories: (rows as Array<Record<string, unknown>>).map((c) => ({
        id: Number(c.id),
        name: String(c.name),
        slug: String(c.slug),
        description: String(c.description),
        sortOrder: Number(c.sort_order),
      })),
    });
  });

  router.get('/banners', (_req, res) => {
    const rows = db.prepare('SELECT * FROM banners WHERE active = 1').all() as Array<Record<string, unknown>>;
    res.json({
      banners: rows.map((b) => ({
        id: Number(b.id),
        slot: String(b.slot),
        headline: String(b.headline),
        subheading: String(b.subheading),
        ctaText: String(b.cta_text),
        ctaLink: String(b.cta_link),
        imageUrl: String(b.image_url),
        active: Boolean(b.active),
      })),
    });
  });

  router.get('/products', (req, res) => {
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const size = typeof req.query.size === 'string' ? req.query.size.trim().toUpperCase() : '';
    const color = typeof req.query.color === 'string' ? req.query.color.trim().toLowerCase() : '';
    const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : 'featured';
    const onlyNew = req.query.new === '1' || req.query.new === 'true';
    const onlyBest = req.query.best === '1' || req.query.best === 'true';
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : 0;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : Number.MAX_SAFE_INTEGER;

    const conditions: string[] = ["status = 'active'"];
    const params: unknown[] = [];

    if (category && category !== 'all') {
      conditions.push('category_slug = ?');
      params.push(category);
    }
    if (onlyNew) conditions.push('is_new_arrival = 1');
    if (onlyBest) conditions.push('is_best_seller = 1');
    if (minPrice > 0) {
      conditions.push('selling_price >= ?');
      params.push(minPrice);
    }
    if (maxPrice < Number.MAX_SAFE_INTEGER && maxPrice > 0) {
      conditions.push('selling_price <= ?');
      params.push(maxPrice);
    }

    let orderClause = 'is_best_seller DESC, id DESC';
    if (sort === 'newest') orderClause = 'is_new_arrival DESC, id DESC';
    else if (sort === 'price_asc') orderClause = 'selling_price ASC';
    else if (sort === 'price_desc') orderClause = 'selling_price DESC';

    const sql = `SELECT * FROM products WHERE ${conditions.join(' AND ')} ORDER BY ${orderClause}`;
    const rawRows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    let products = rawRows.map(mapProductRow);

    if (q) {
      products = products.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.categoryName.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q)
      );
    }
    if (size) {
      products = products.filter((p) => p.variants.some((v) => v.size === size && v.stock > 0));
    }
    if (color) {
      products = products.filter((p) => p.colors.some((c) => c.name.toLowerCase().includes(color)));
    }

    res.json({ products });
  });

  router.get('/products/:slug', (req, res) => {
    const row = db
      .prepare("SELECT * FROM products WHERE slug = ? AND status = 'active'")
      .get(req.params.slug) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    const product = mapProductRow(row);
    const relatedRaw = db
      .prepare("SELECT * FROM products WHERE status = 'active' AND id != ? ORDER BY (category_slug = ?) DESC, is_best_seller DESC LIMIT 4")
      .all(product.id, product.categorySlug) as Array<Record<string, unknown>>;
    res.json({
      product,
      related: relatedRaw.map(mapProductRow),
    });
  });

  // Coupon Validation
  router.post('/coupons/validate', (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase();
    const subtotal = Number(req.body?.subtotal || 0);
    if (!code) {
      res.status(400).json({ error: 'Enter a coupon code.' });
      return;
    }
    const row = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = ?').get(code) as Record<string, unknown> | undefined;
    const coupon: Coupon | null = row
      ? {
          id: Number(row.id),
          code: String(row.code),
          type: row.type as 'percent' | 'flat',
          value: Number(row.value),
          minOrder: Number(row.min_order),
          maxDiscount: row.max_discount !== null ? Number(row.max_discount) : null,
          active: Boolean(row.active),
          expiresAt: row.expires_at ? String(row.expires_at) : null,
        }
      : null;

    const evalRes = evaluateCoupon(subtotal, coupon);
    if (!evalRes.valid || !coupon) {
      res.status(400).json({ error: evalRes.reason || 'Invalid coupon.' });
      return;
    }
    res.json({ valid: true, coupon, discountAmount: evalRes.discountAmount });
  });

  // Shipping & PIN Code Serviceability (Shiprocket API when configured, fallback otherwise)
  router.post('/shipping/serviceability', async (req, res) => {
    const pinCode = String(req.body?.pinCode || '').trim();
    if (!validateIndianPinCode(pinCode)) {
      res.status(400).json({ error: 'Enter a valid 6-digit Indian PIN code.' });
      return;
    }

    const srEmail = process.env.SHIPROCKET_EMAIL?.trim();
    const srPass = process.env.SHIPROCKET_PASSWORD?.trim();
    if (srEmail && srPass) {
      try {
        const authRes = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: srEmail, password: srPass }),
        });
        if (authRes.ok) {
          const authData = (await authRes.json()) as { token?: string };
          if (authData.token) {
            const checkRes = await fetch(
              `https://apiv2.shiprocket.in/v1/external/courier/serviceability/?pickup_postcode=400001&delivery_postcode=${encodeURIComponent(pinCode)}&cod=1&weight=0.5`,
              { headers: { Authorization: `Bearer ${authData.token}` } }
            );
            if (checkRes.ok) {
              const checkData = (await checkRes.json()) as {
                data?: { available_courier_companies?: Array<{ courier_name: string; rate: number; cod: number; etd: string }> };
              };
              const companies = checkData.data?.available_courier_companies || [];
              if (companies.length > 0) {
                res.json({
                  serviceable: true,
                  pinCode,
                  zone: 'Shiprocket Live Network',
                  estimatedDays: companies[0].etd || '3–5 business days',
                  courierOptions: companies.slice(0, 3).map((c) => ({
                    name: c.courier_name,
                    rate: Math.round(c.rate),
                    codAvailable: c.cod === 1,
                    etd: c.etd,
                  })),
                  message: `Live courier delivery available to ${pinCode} via ${companies[0].courier_name}.`,
                });
                return;
              }
            }
          }
        }
      } catch {
        // gracefully fall back to local zone estimator
      }
    }

    res.json(estimatePinServiceability(pinCode));
  });

  // Newsletter & Contact
  router.post('/newsletter', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    db.prepare('INSERT OR IGNORE INTO newsletter_subscribers (email) VALUES (?)').run(email);
    res.json({ ok: true, message: 'Welcome to the ZEVRN movement.' });
  });

  router.post('/contact', (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const subject = String(req.body?.subject || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !subject || !message) {
      res.status(400).json({ error: 'All contact form fields are required.' });
      return;
    }
    db.prepare('INSERT INTO contact_messages (name, email, subject, message) VALUES (?, ?, ?, ?)').run(
      name,
      email,
      subject,
      message
    );
    res.json({ ok: true, message: 'Message received. Our support team responds within 24 hours.' });
  });

  // Customer Authentication
  router.post('/auth/register', (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '');

    if (name.length < 2) {
      res.status(400).json({ error: 'Full name is required.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }
    if (phone && !validateIndianPhone(phone)) {
      res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const hash = hashPassword(password);
    const info = db
      .prepare("INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, 'customer')")
      .run(name, email, phone, hash);
    const userId = Number(info.lastInsertRowid);

    const token = signSessionToken({ userId, email, role: 'customer' });
    setSessionCookie(res, CUSTOMER_COOKIE, token);
    res.status(201).json({
      token,
      user: { id: userId, name, email, phone, role: 'customer', createdAt: new Date().toISOString() },
    });
  });

  router.post('/auth/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const row = db
      .prepare('SELECT id, name, email, phone, password_hash, role, created_at FROM users WHERE email = ?')
      .get(email) as Record<string, unknown> | undefined;

    if (!row || !verifyPassword(password, String(row.password_hash))) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const userId = Number(row.id);
    const role = (row.role as 'customer' | 'admin') || 'customer';
    const token = signSessionToken({ userId, email: String(row.email), role });
    setSessionCookie(res, CUSTOMER_COOKIE, token);
    res.json({
      token,
      user: {
        id: userId,
        name: String(row.name),
        email: String(row.email),
        phone: String(row.phone),
        role,
        createdAt: String(row.created_at),
      },
    });
  });

  router.post('/auth/logout', (_req, res) => {
    clearSessionCookie(res, CUSTOMER_COOKIE);
    res.json({ ok: true });
  });

  router.get('/auth/me', (req: AuthenticatedRequest, res) => {
    if (!req.user) {
      res.json({ user: null });
      return;
    }
    const row = db
      .prepare('SELECT id, name, email, phone, role, created_at FROM users WHERE id = ?')
      .get(req.user.userId) as Record<string, unknown> | undefined;
    if (!row) {
      res.json({ user: null });
      return;
    }
    res.json({
      user: {
        id: Number(row.id),
        name: String(row.name),
        email: String(row.email),
        phone: String(row.phone),
        role: String(row.role),
        createdAt: String(row.created_at),
      },
    });
  });

  router.post('/auth/forgot-password', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
    if (!user) {
      res.json({ ok: true, message: 'If an account matches this email, a reset token has been generated.' });
      return;
    }
    const resetCode = crypto.randomInt(100000, 999999).toString();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    db.prepare('UPDATE users SET reset_token = ?, reset_expires = ? WHERE id = ?').run(resetCode, expires, user.id);
    // In production SMTP sends this; in sandbox preview we return confirmation without leaking for unknown emails
    res.json({
      ok: true,
      message: 'Verification code generated (valid 15 minutes).',
      previewResetCode: process.env.NODE_ENV !== 'production' ? resetCode : undefined,
    });
  });

  router.post('/auth/reset-password', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }
    const row = db
      .prepare('SELECT id, reset_token, reset_expires FROM users WHERE email = ?')
      .get(email) as { id: number; reset_token: string | null; reset_expires: string | null } | undefined;

    if (!row || !row.reset_token || row.reset_token !== code || !row.reset_expires || new Date(row.reset_expires) < new Date()) {
      res.status(400).json({ error: 'Invalid or expired reset code.' });
      return;
    }
    db.prepare('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?').run(
      hashPassword(newPassword),
      row.id
    );
    res.json({ ok: true, message: 'Password updated. You can now sign in.' });
  });

  // Customer Addresses
  router.get('/account/addresses', requireCustomer, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM addresses WHERE user_id = ? ORDER BY is_default DESC, id DESC')
      .all(req.user!.userId) as Array<Record<string, unknown>>;
    res.json({
      addresses: rows.map((a) => ({
        id: Number(a.id),
        fullName: String(a.full_name),
        phone: String(a.phone),
        email: String(a.email),
        street: String(a.street),
        city: String(a.city),
        state: String(a.state),
        pinCode: String(a.pin_code),
        isDefault: Boolean(a.is_default),
      })),
    });
  });

  router.post('/account/addresses', requireCustomer, (req: AuthenticatedRequest, res) => {
    const addr = req.body as Partial<Address>;
    if (!addr.fullName || !addr.phone || !addr.street || !addr.city || !addr.state || !validateIndianPinCode(addr.pinCode || '')) {
      res.status(400).json({ error: 'Complete address with valid 6-digit PIN code is required.' });
      return;
    }
    if (addr.isDefault) {
      db.prepare('UPDATE addresses SET is_default = 0 WHERE user_id = ?').run(req.user!.userId);
    }
    const info = db
      .prepare(
        `INSERT INTO addresses (user_id, full_name, phone, email, street, city, state, pin_code, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.user!.userId,
        addr.fullName.trim(),
        addr.phone.trim(),
        (addr.email || req.user!.email).trim(),
        addr.street.trim(),
        addr.city.trim(),
        addr.state.trim(),
        addr.pinCode!.trim(),
        addr.isDefault ? 1 : 0
      );
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });

  router.delete('/account/addresses/:id', requireCustomer, (req: AuthenticatedRequest, res) => {
    db.prepare('DELETE FROM addresses WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user!.userId);
    res.json({ ok: true });
  });

  // Checkout & Orders (Server-Authoritative Totals & Atomic Stock Validation)
  router.post('/checkout/create-order', requireCustomer, async (req: AuthenticatedRequest, res) => {
    const {
      items,
      shippingAddress,
      billingAddress,
      couponCode,
      paymentMethod,
      idempotencyKey,
    } = req.body as {
      items: Array<{ productId: number; size: GarmentSize; color: string; quantity: number }>;
      shippingAddress: Address;
      billingAddress?: Address;
      couponCode?: string;
      paymentMethod?: 'RAZORPAY' | 'COD' | 'DIRECT';
      idempotencyKey?: string;
    };

    const resolvedPaymentMethod = paymentMethod || 'DIRECT';

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Your bag is empty.' });
      return;
    }
    if (
      !shippingAddress?.fullName?.trim() ||
      !validateIndianPhone(shippingAddress.phone || '') ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(shippingAddress.email || '') ||
      !shippingAddress.street?.trim() ||
      !shippingAddress.city?.trim() ||
      !shippingAddress.state?.trim() ||
      !validateIndianPinCode(shippingAddress.pinCode || '')
    ) {
      res.status(400).json({ error: 'Please complete all shipping fields with a valid Indian mobile and 6-digit PIN code.' });
      return;
    }

    const codEnabled = getSetting('cod_enabled', 'true') === 'true';
    if (resolvedPaymentMethod === 'COD' && !codEnabled) {
      res.status(400).json({ error: 'Cash on Delivery is currently disabled.' });
      return;
    }
    if (resolvedPaymentMethod !== 'RAZORPAY' && resolvedPaymentMethod !== 'COD' && resolvedPaymentMethod !== 'DIRECT') {
      res.status(400).json({ error: 'Invalid payment method.' });
      return;
    }

    if (idempotencyKey) {
      const existing = db
        .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        const order = mapOrderRow(existing);
        const payRow = db
          .prepare('SELECT gateway_order_id FROM payments WHERE order_id = ? ORDER BY id DESC LIMIT 1')
          .get(order.id) as { gateway_order_id?: string } | undefined;
        const rz = getRazorpayTestOrLiveSecret();
        res.json({
          order,
          razorpay:
            order.paymentMethod === 'RAZORPAY'
              ? {
                  keyId: rz.keyId,
                  razorpayOrderId: payRow?.gateway_order_id || '',
                  amountPaise: order.totalAmount * 100,
                  currency: 'INR',
                  mode: rz.isLive ? 'live' : 'test',
                }
              : null,
        });
        return;
      }
    }

    let coupon: Coupon | null = null;
    if (couponCode?.trim()) {
      const cRow = db
        .prepare('SELECT * FROM coupons WHERE UPPER(code) = ?')
        .get(couponCode.trim().toUpperCase()) as Record<string, unknown> | undefined;
      if (cRow) {
        coupon = {
          id: Number(cRow.id),
          code: String(cRow.code),
          type: cRow.type as 'percent' | 'flat',
          value: Number(cRow.value),
          minOrder: Number(cRow.min_order),
          maxDiscount: cRow.max_discount !== null ? Number(cRow.max_discount) : null,
          active: Boolean(cRow.active),
          expiresAt: cRow.expires_at ? String(cRow.expires_at) : null,
        };
      } else {
        res.status(400).json({ error: `Coupon "${couponCode}" is not valid.` });
        return;
      }
    }

    const freeThreshold = Number(getSetting('free_shipping_threshold', '2499'));
    const finalBilling = billingAddress?.street ? billingAddress : shippingAddress;

    let createdOrderId = 0;
    let orderNumber = '';
    let serverTotal = 0;

    try {
      const tx = db.transaction(() => {
        const verifiedItems: Array<{
          productId: number;
          name: string;
          sku: string;
          size: GarmentSize;
          color: string;
          quantity: number;
          unitPrice: number;
          image: string;
        }> = [];

        for (const reqItem of items) {
          const qty = Math.floor(Number(reqItem.quantity));
          if (qty <= 0 || qty > 20) {
            throw new Error('Invalid item quantity requested.');
          }
          const prod = db
            .prepare("SELECT * FROM products WHERE id = ? AND status = 'active'")
            .get(reqItem.productId) as Record<string, unknown> | undefined;
          if (!prod) {
            throw new Error('One of the items in your bag is no longer available.');
          }

          const variant = db
            .prepare('SELECT * FROM product_variants WHERE product_id = ? AND size = ? AND LOWER(color) = LOWER(?)')
            .get(reqItem.productId, reqItem.size, reqItem.color) as Record<string, unknown> | undefined;

          if (!variant || Number(variant.stock) < qty) {
            throw new Error(`Insufficient stock for ${prod.name} (${reqItem.size} / ${reqItem.color}).`);
          }

          db.prepare('UPDATE product_variants SET stock = stock - ? WHERE id = ?').run(qty, variant.id);

          const imgs = JSON.parse(String(prod.images_json || '[]')) as string[];
          verifiedItems.push({
            productId: Number(prod.id),
            name: String(prod.name),
            sku: String(prod.sku),
            size: reqItem.size,
            color: String(variant.color),
            quantity: qty,
            unitPrice: Number(prod.selling_price),
            image: imgs[0] || '',
          });
        }

        const totals = calculateOrderTotals({
          items: verifiedItems,
          coupon,
          paymentMethod: resolvedPaymentMethod,
          freeThreshold,
        });
        if (totals.couponError) {
          throw new Error(totals.couponError);
        }

        serverTotal = totals.totalAmount;
        orderNumber = `ZVR-${new Date().getFullYear()}-${crypto.randomInt(10000, 99999)}`;

        const orderRes = db
          .prepare(
            `INSERT INTO orders (
              order_number, user_id, customer_name, customer_email, customer_phone,
              shipping_address_json, billing_address_json, subtotal, discount_amount, coupon_code,
              shipping_fee, total_amount, payment_method, payment_status, order_status, idempotency_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            orderNumber,
            req.user?.userId || null,
            shippingAddress.fullName.trim(),
            shippingAddress.email.trim().toLowerCase(),
            shippingAddress.phone.trim(),
            JSON.stringify(shippingAddress),
            JSON.stringify(finalBilling),
            totals.subtotal,
            totals.discountAmount,
            coupon && totals.discountAmount > 0 ? coupon.code : null,
            totals.shippingFee,
            totals.totalAmount,
            resolvedPaymentMethod,
            'PENDING',
            resolvedPaymentMethod === 'RAZORPAY' ? 'PLACED' : 'CONFIRMED',
            idempotencyKey || null
          );

        createdOrderId = Number(orderRes.lastInsertRowid);

        const insertItem = db.prepare(
          `INSERT INTO order_items (order_id, product_id, product_name, sku, size, color, quantity, unit_price, line_total, image)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const item of verifiedItems) {
          insertItem.run(
            createdOrderId,
            item.productId,
            item.name,
            item.sku,
            item.size,
            item.color,
            item.quantity,
            item.unitPrice,
            item.unitPrice * item.quantity,
            item.image
          );
        }

        const serviceability = estimatePinServiceability(shippingAddress.pinCode);
        const initialEvents = [
          {
            timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
            status:
              resolvedPaymentMethod === 'COD'
                ? 'Order Confirmed (COD)'
                : resolvedPaymentMethod === 'DIRECT'
                ? 'Order Confirmed'
                : 'Order Initiated',
            location: 'Mumbai Atelier',
            note:
              resolvedPaymentMethod === 'COD'
                ? 'Cash on Delivery order queued for dispatch.'
                : resolvedPaymentMethod === 'DIRECT'
                ? 'Order confirmed and queued for dispatch.'
                : 'Awaiting payment verification.',
          },
        ];

        db.prepare(
          `INSERT INTO shipments (order_id, courier_name, tracking_number, awb_code, delivery_status, estimated_delivery, events_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          createdOrderId,
          serviceability.courierOptions[0]?.name || 'Delhivery Standard',
          `ZVR${createdOrderId}${crypto.randomInt(1000, 9999)}`,
          `AWB${crypto.randomInt(100000, 999999)}`,
          resolvedPaymentMethod === 'RAZORPAY' ? 'AWAITING_PAYMENT' : 'CONFIRMED',
          serviceability.estimatedDays,
          JSON.stringify(initialEvents)
        );
      });

      tx();
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to place order.' });
      return;
    }

    let razorpayPayload: {
      keyId: string;
      razorpayOrderId: string;
      amountPaise: number;
      currency: string;
      mode: 'test' | 'live';
    } | null = null;

    if (resolvedPaymentMethod === 'RAZORPAY') {
      const rz = getRazorpayTestOrLiveSecret();
      let razorpayOrderId = `order_test_${crypto.randomBytes(8).toString('hex')}`;

      if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
        try {
          const auth = Buffer.from(`${rz.keyId}:${rz.keySecret}`).toString('base64');
          const rzRes = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              amount: serverTotal * 100,
              currency: 'INR',
              receipt: orderNumber,
              notes: { orderNumber, brand: 'ZEVRN' },
            }),
          });
          if (rzRes.ok) {
            const rzData = (await rzRes.json()) as { id: string };
            razorpayOrderId = rzData.id;
          }
        } catch {
          // fallback to local sandbox order id if network fails
        }
      }

      db.prepare(
        `INSERT INTO payments (order_id, gateway, gateway_order_id, amount, currency, status)
         VALUES (?, 'RAZORPAY', ?, ?, 'INR', 'CREATED')`
      ).run(createdOrderId, razorpayOrderId, serverTotal);

      razorpayPayload = {
        keyId: rz.keyId,
        razorpayOrderId,
        amountPaise: serverTotal * 100,
        currency: 'INR',
        mode: rz.isLive ? 'live' : 'test',
      };
    }

    const savedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(createdOrderId) as Record<string, unknown>;
    void mirrorOrderToSupabase(db, createdOrderId);
    res.status(201).json({
      order: mapOrderRow(savedOrder),
      razorpay: razorpayPayload,
    });
  });

  // Sandbox Test-Mode Gateway Authorization (only active when RAZORPAY_KEY_SECRET live keys are not configured)
  router.post('/payments/test-authorize', (req, res) => {
    const rz = getRazorpayTestOrLiveSecret();
    if (rz.isLive) {
      res.status(403).json({ error: 'Test authorization endpoint disabled in live mode.' });
      return;
    }
    const { razorpayOrderId } = req.body as { razorpayOrderId: string };
    if (!razorpayOrderId) {
      res.status(400).json({ error: 'Missing razorpayOrderId.' });
      return;
    }
    const paymentRow = db
      .prepare('SELECT id, order_id FROM payments WHERE gateway_order_id = ?')
      .get(razorpayOrderId) as { id: number; order_id: number } | undefined;
    if (!paymentRow) {
      res.status(404).json({ error: 'Payment order not found.' });
      return;
    }
    const razorpayPaymentId = `pay_test_${crypto.randomBytes(7).toString('hex')}`;
    const razorpaySignature = signRazorpayOrderPayment(razorpayOrderId, razorpayPaymentId);
    res.json({
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: razorpaySignature,
    });
  });

  // Razorpay Server-Side Signature Verification
  router.post('/payments/verify', (req, res) => {
    const { orderNumber, razorpay_order_id, razorpay_payment_id, razorpay_signature, methodDetail } = req.body as {
      orderNumber: string;
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
      methodDetail?: string;
    };

    if (!orderNumber || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      res.status(400).json({ error: 'Missing payment verification parameters.' });
      return;
    }

    const orderRow = db.prepare('SELECT * FROM orders WHERE order_number = ?').get(orderNumber) as
      | Record<string, unknown>
      | undefined;
    if (!orderRow) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const paymentRow = db
      .prepare('SELECT * FROM payments WHERE order_id = ? AND gateway_order_id = ?')
      .get(orderRow.id, razorpay_order_id) as Record<string, unknown> | undefined;
    if (!paymentRow) {
      res.status(400).json({ error: 'Payment record mismatch.' });
      return;
    }

    const valid = verifyRazorpayPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!valid) {
      db.prepare("UPDATE payments SET status = 'FAILED' WHERE id = ?").run(paymentRow.id);
      db.prepare("UPDATE orders SET payment_status = 'FAILED' WHERE id = ?").run(orderRow.id);
      res.status(400).json({ error: 'Invalid payment signature. Order remains unpaid.' });
      return;
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE payments SET gateway_payment_id = ?, gateway_signature = ?, status = 'PAID', raw_payload_json = ?
         WHERE id = ?`
      ).run(razorpay_payment_id, razorpay_signature, JSON.stringify({ methodDetail: methodDetail || 'UPI / Card' }), paymentRow.id);

      db.prepare("UPDATE orders SET payment_status = 'PAID', order_status = 'CONFIRMED' WHERE id = ?").run(orderRow.id);

      const ship = db.prepare('SELECT events_json FROM shipments WHERE order_id = ?').get(orderRow.id) as
        | { events_json: string }
        | undefined;
      const events = ship ? (JSON.parse(ship.events_json) as Array<Record<string, string>>) : [];
      events.push({
        timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
        status: 'Payment Verified & Order Confirmed',
        location: 'ZEVRN Mumbai Atelier',
        note: `Paid via Razorpay (${methodDetail || 'Online Payment'} · ${razorpay_payment_id}).`,
      });
      db.prepare("UPDATE shipments SET delivery_status = 'CONFIRMED', events_json = ?, updated_at = datetime('now') WHERE order_id = ?").run(
        JSON.stringify(events),
        orderRow.id
      );
    })();

    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderRow.id) as Record<string, unknown>;
    void mirrorOrderToSupabase(db, Number(orderRow.id));
    res.json({ verified: true, order: mapOrderRow(updated) });
  });

  // Payment Failure Handler — Restores Stock Atomically
  router.post('/payments/fail', (req, res) => {
    const { orderNumber, reason } = req.body as { orderNumber: string; reason?: string };
    const orderRow = db.prepare('SELECT * FROM orders WHERE order_number = ?').get(orderNumber) as
      | Record<string, unknown>
      | undefined;
    if (!orderRow) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (orderRow.payment_status === 'PAID') {
      res.status(400).json({ error: 'Order is already paid.' });
      return;
    }

    db.transaction(() => {
      if (orderRow.order_status !== 'CANCELLED') {
        const items = db
          .prepare('SELECT product_id, size, color, quantity FROM order_items WHERE order_id = ?')
          .all(orderRow.id) as Array<{ product_id: number; size: string; color: string; quantity: number }>;
        for (const item of items) {
          db.prepare(
            'UPDATE product_variants SET stock = stock + ? WHERE product_id = ? AND size = ? AND LOWER(color) = LOWER(?)'
          ).run(item.quantity, item.product_id, item.size, item.color);
        }
      }
      db.prepare("UPDATE orders SET payment_status = 'FAILED', order_status = 'CANCELLED' WHERE id = ?").run(orderRow.id);
      db.prepare("UPDATE payments SET status = 'FAILED', raw_payload_json = ? WHERE order_id = ?").run(
        JSON.stringify({ reason: reason || 'Payment cancelled by customer' }),
        orderRow.id
      );
    })();

    res.json({ ok: true, message: 'Payment marked as failed and inventory restored.' });
  });

  // Razorpay Webhook Verification
  router.post('/payments/webhook', (req, res) => {
    const signature = String(req.headers['x-razorpay-signature'] || '');
    const rawBody = (req as Request & { rawBody?: string }).rawBody || JSON.stringify(req.body);
    if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
      res.status(400).json({ error: 'Invalid webhook signature.' });
      return;
    }
    const event = req.body as {
      event?: string;
      payload?: { payment?: { entity?: { order_id?: string; id?: string } } };
    };
    const gwOrderId = event.payload?.payment?.entity?.order_id;
    const gwPaymentId = event.payload?.payment?.entity?.id;
    if (event.event === 'payment.captured' && gwOrderId && gwPaymentId) {
      const pRow = db
        .prepare('SELECT order_id FROM payments WHERE gateway_order_id = ?')
        .get(gwOrderId) as { order_id: number } | undefined;
      if (pRow) {
        db.prepare("UPDATE payments SET status = 'PAID', gateway_payment_id = ? WHERE gateway_order_id = ?").run(
          gwPaymentId,
          gwOrderId
        );
        db.prepare("UPDATE orders SET payment_status = 'PAID', order_status = 'CONFIRMED' WHERE id = ?").run(pRow.order_id);
      }
    }
    res.json({ received: true });
  });

  // Customer Orders & Public Order Tracking
  router.get('/orders/mine', requireCustomer, (req: AuthenticatedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM orders WHERE user_id = ? OR LOWER(customer_email) = LOWER(?) ORDER BY id DESC')
      .all(req.user!.userId, req.user!.email) as Array<Record<string, unknown>>;
    res.json({ orders: rows.map(mapOrderRow) });
  });

  router.get('/orders/track/:orderNumber', (req, res) => {
    const orderNum = req.params.orderNumber.trim().toUpperCase();
    const row = db.prepare('SELECT * FROM orders WHERE UPPER(order_number) = ?').get(orderNum) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'No order found with that Order ID.' });
      return;
    }
    const order = mapOrderRow(row);
    // Redact sensitive street address details for unauthenticated public tracking lookup
    res.json({
      order: {
        ...order,
        shippingAddress: {
          ...order.shippingAddress,
          street: order.shippingAddress.street ? 'Verified Destination' : '',
        },
      },
    });
  });

  router.post('/orders/:orderNumber/cancel', requireCustomer, (req: AuthenticatedRequest, res) => {
    const orderNum = req.params.orderNumber.trim().toUpperCase();
    const reason = String(req.body?.reason || 'Changed mind').trim();
    const row = db.prepare('SELECT * FROM orders WHERE UPPER(order_number) = ?').get(orderNum) as
      | Record<string, unknown>
      | undefined;

    if (!row) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (Number(row.user_id) !== req.user!.userId && String(row.customer_email).toLowerCase() !== req.user!.email.toLowerCase()) {
      res.status(403).json({ error: 'Access denied for this order.' });
      return;
    }
    if (!canRequestCancellation(String(row.order_status))) {
      res.status(400).json({ error: 'Order has already shipped and cannot be cancelled.' });
      return;
    }

    db.transaction(() => {
      const items = db
        .prepare('SELECT product_id, size, color, quantity FROM order_items WHERE order_id = ?')
        .all(row.id) as Array<{ product_id: number; size: string; color: string; quantity: number }>;
      for (const item of items) {
        db.prepare(
          'UPDATE product_variants SET stock = stock + ? WHERE product_id = ? AND size = ? AND LOWER(color) = LOWER(?)'
        ).run(item.quantity, item.product_id, item.size, item.color);
      }
      db.prepare("UPDATE orders SET order_status = 'CANCELLED' WHERE id = ?").run(row.id);
      db.prepare("INSERT INTO returns (order_id, user_id, type, reason, status, refund_amount) VALUES (?, ?, 'CANCEL', ?, 'APPROVED', ?)").run(
        row.id,
        req.user!.userId,
        reason,
        row.payment_status === 'PAID' ? Number(row.total_amount) : 0
      );
    })();

    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id) as Record<string, unknown>;
    res.json({ order: mapOrderRow(updated) });
  });

  router.post('/orders/:orderNumber/return', requireCustomer, (req: AuthenticatedRequest, res) => {
    const orderNum = req.params.orderNumber.trim().toUpperCase();
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      res.status(400).json({ error: 'Please provide a brief reason for your return request.' });
      return;
    }
    const row = db.prepare('SELECT * FROM orders WHERE UPPER(order_number) = ?').get(orderNum) as
      | Record<string, unknown>
      | undefined;

    if (!row) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (Number(row.user_id) !== req.user!.userId && String(row.customer_email).toLowerCase() !== req.user!.email.toLowerCase()) {
      res.status(403).json({ error: 'Access denied for this order.' });
      return;
    }
    if (!canRequestReturn(String(row.order_status))) {
      res.status(400).json({ error: 'Returns can only be requested after delivery.' });
      return;
    }

    db.transaction(() => {
      db.prepare("UPDATE orders SET order_status = 'RETURN_REQUESTED' WHERE id = ?").run(row.id);
      db.prepare("INSERT INTO returns (order_id, user_id, type, reason, status, refund_amount) VALUES (?, ?, 'RETURN', ?, 'REQUESTED', ?)").run(
        row.id,
        req.user!.userId,
        reason,
        Number(row.total_amount)
      );
    })();

    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id) as Record<string, unknown>;
    res.json({ order: mapOrderRow(updated) });
  });

  // ============================================================================
  // ADMIN AUTH & DASHBOARD APIs
  // ============================================================================
  router.get('/admin/status', (req: AuthenticatedRequest, res) => {
    const envPass = process.env.ADMIN_PASSCODE?.trim();
    const dbHash = getSetting('admin_passcode_hash', '');
    const configured = Boolean(envPass || dbHash);
    const token = extractTokenFromRequest(req, ADMIN_COOKIE);
    const decoded = token ? verifySessionToken(token) : null;
    res.json({
      configured,
      authenticated: Boolean(decoded && decoded.role === 'admin'),
      envControlled: Boolean(envPass),
    });
  });

  router.post('/admin/claim', (req, res) => {
    const envPass = process.env.ADMIN_PASSCODE?.trim();
    const dbHash = getSetting('admin_passcode_hash', '');
    if (envPass || dbHash) {
      res.status(409).json({ error: 'Admin access is already configured. Please sign in.' });
      return;
    }
    const password = String(req.body?.password || '');
    if (password.length < 8) {
      res.status(400).json({ error: 'Admin passcode must be at least 8 characters.' });
      return;
    }
    const hashed = hashPassword(password);
    db.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').run('admin_passcode_hash', hashed);
    const token = signSessionToken({ userId: 0, email: 'admin@zevrn.in', role: 'admin' });
    setSessionCookie(res, ADMIN_COOKIE, token);
    res.json({ ok: true, token });
  });

  router.post('/admin/login', (req, res) => {
    const password = String(req.body?.password || '');
    const envPass = process.env.ADMIN_PASSCODE?.trim();
    const dbHash = getSetting('admin_passcode_hash', '');

    let valid = false;
    if (envPass) {
      const a = Buffer.from(password);
      const b = Buffer.from(envPass);
      valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else if (dbHash) {
      valid = verifyPassword(password, dbHash);
    } else {
      res.status(400).json({ error: 'Admin access not claimed yet.' });
      return;
    }

    if (!valid) {
      res.status(401).json({ error: 'Invalid admin passcode.' });
      return;
    }

    const token = signSessionToken({ userId: 0, email: 'admin@zevrn.in', role: 'admin' });
    setSessionCookie(res, ADMIN_COOKIE, token);
    res.json({ ok: true, token });
  });

  router.post('/admin/logout', (_req, res) => {
    clearSessionCookie(res, ADMIN_COOKIE);
    res.json({ ok: true });
  });

  router.post('/admin/change-password', requireAdmin, (req, res) => {
    if (process.env.ADMIN_PASSCODE?.trim()) {
      res.status(400).json({ error: 'Admin passcode is managed via server environment secrets (ADMIN_PASSCODE).' });
      return;
    }
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 8) {
      res.status(400).json({ error: 'New admin passcode must be at least 8 characters.' });
      return;
    }
    const dbHash = getSetting('admin_passcode_hash', '');
    if (dbHash && !verifyPassword(currentPassword, dbHash)) {
      res.status(401).json({ error: 'Current admin passcode is incorrect.' });
      return;
    }
    const hashed = hashPassword(newPassword);
    db.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').run('admin_passcode_hash', hashed);
    const token = signSessionToken({ userId: 0, email: 'admin@zevrn.in', role: 'admin' });
    setSessionCookie(res, ADMIN_COOKIE, token);
    res.json({ ok: true, token, message: 'Administrator passcode updated.' });
  });

  router.get('/admin/stats', requireAdmin, (_req, res) => {
    const totalOrders = (db.prepare('SELECT COUNT(*) as c FROM orders').get() as { c: number }).c;
    const totalSales =
      (
        db
          .prepare("SELECT COALESCE(SUM(total_amount), 0) as s FROM orders WHERE order_status != 'CANCELLED'")
          .get() as { s: number }
      ).s || 0;
    const pendingOrders = (
      db
        .prepare("SELECT COUNT(*) as c FROM orders WHERE order_status IN ('PLACED', 'CONFIRMED', 'PACKED', 'SHIPPED')")
        .get() as { c: number }
    ).c;
    const deliveredOrders = (
      db.prepare("SELECT COUNT(*) as c FROM orders WHERE order_status = 'DELIVERED'").get() as { c: number }
    ).c;
    const totalCustomers = (db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'customer'").get() as { c: number }).c;
    const lowStockVariants = (
      db.prepare('SELECT COUNT(*) as c FROM product_variants WHERE stock > 0 AND stock <= 4').get() as { c: number }
    ).c;
    const outOfStockVariants = (
      db.prepare('SELECT COUNT(*) as c FROM product_variants WHERE stock = 0').get() as { c: number }
    ).c;
    const rz = getRazorpayTestOrLiveSecret();

    const salesByCategory = db
      .prepare(
        `SELECT COALESCE(c.name, p.category_slug) as category,
                COALESCE(SUM(oi.quantity), 0) as units,
                COALESCE(SUM(oi.line_total), 0) as revenue
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         LEFT JOIN products p ON p.id = oi.product_id
         LEFT JOIN categories c ON c.slug = p.category_slug
         WHERE o.order_status != 'CANCELLED'
         GROUP BY COALESCE(c.name, p.category_slug)
         ORDER BY revenue DESC`
      )
      .all() as Array<{ category: string; units: number; revenue: number }>;

    res.json({
      stats: {
        totalOrders,
        totalSales,
        pendingOrders,
        deliveredOrders,
        totalCustomers,
        lowStockVariants,
        outOfStockVariants,
        razorpayMode: rz.isLive ? 'live' : 'test',
        codEnabled: getSetting('cod_enabled', 'true') === 'true',
        shiprocketConnected: Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD),
        supabaseConfigured: getSupabaseConfigStatus().configured,
        salesByCategory,
      },
    });
  });

  router.get('/admin/supabase/status', requireAdmin, (_req, res) => {
    res.json(getSupabaseConfigStatus());
  });

  router.post('/admin/supabase/sync', requireAdmin, async (_req, res) => {
    try {
      const result = await syncAllToSupabase(db);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Supabase sync failed.' });
    }
  });

  const sanitizeImageUrl = (raw: unknown): string | null => {
    const u = String(raw || '').trim();
    if (!u) return null;
    if (u.startsWith('/uploads/') || u.startsWith('/src/')) return u;
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    } catch {
      return null;
    }
    return null;
  };

  router.post('/admin/upload-image', requireAdmin, (req, res) => {
    const dataUrl = String(req.body?.dataUrl || '').trim();
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      res.status(400).json({ error: 'Only PNG, JPEG, or WebP images are supported.' });
      return;
    }

    const declaredType = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
      res.status(400).json({ error: 'Image must be smaller than 4 MB.' });
      return;
    }

    const isPng =
      buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isWebp =
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP';

    let ext = '';
    if (declaredType === 'png' && isPng) ext = 'png';
    else if ((declaredType === 'jpeg' || declaredType === 'jpg') && isJpeg) ext = 'jpg';
    else if (declaredType === 'webp' && isWebp) ext = 'webp';

    if (!ext) {
      res.status(400).json({ error: 'Uploaded file does not match a valid PNG, JPEG, or WebP image.' });
      return;
    }

    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const safeFilename = `zevrn-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const targetPath = path.resolve(UPLOADS_DIR, safeFilename);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid upload path.' });
      return;
    }

    fs.writeFileSync(targetPath, buffer);
    res.status(201).json({ url: `/uploads/${safeFilename}` });
  });

  // Catalog Categories CRUD
  router.get('/admin/categories', requireAdmin, (_req, res) => {
    const rows = db
      .prepare('SELECT id, name, slug, description, sort_order FROM categories ORDER BY sort_order ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    res.json({
      categories: rows.map((c) => ({
        id: Number(c.id),
        name: String(c.name),
        slug: String(c.slug),
        description: String(c.description || ''),
        sortOrder: Number(c.sort_order),
      })),
    });
  });

  router.post('/admin/categories', requireAdmin, (req, res) => {
    const name = String(req.body?.name || '').trim();
    const rawSlug = String(req.body?.slug || name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const description = String(req.body?.description || '').trim();
    const sortOrder = Math.max(0, Math.floor(Number(req.body?.sortOrder ?? 10)));

    if (!name || !rawSlug) {
      res.status(400).json({ error: 'Category name and slug are required.' });
      return;
    }

    try {
      const info = db
        .prepare('INSERT INTO categories (name, slug, description, sort_order) VALUES (?, ?, ?, ?)')
        .run(name, rawSlug, description, sortOrder);
      res.status(201).json({
        category: {
          id: Number(info.lastInsertRowid),
          name,
          slug: rawSlug,
          description,
          sortOrder,
        },
      });
    } catch {
      res.status(409).json({ error: 'A catalog category with that name or slug already exists.' });
    }
  });

  router.put('/admin/categories/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as
      | { id: number; name: string; slug: string; description: string; sort_order: number }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }

    const name = String(req.body?.name ?? existing.name).trim();
    const nextSlug = String(req.body?.slug ?? existing.slug)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const description = String(req.body?.description ?? existing.description).trim();
    const sortOrder = Math.max(0, Math.floor(Number(req.body?.sortOrder ?? existing.sort_order)));

    if (!name || !nextSlug) {
      res.status(400).json({ error: 'Category name and slug are required.' });
      return;
    }

    try {
      db.transaction(() => {
        db.prepare('UPDATE categories SET name = ?, slug = ?, description = ?, sort_order = ? WHERE id = ?').run(
          name,
          nextSlug,
          description,
          sortOrder,
          id
        );
        if (nextSlug !== existing.slug) {
          db.prepare('UPDATE products SET category_slug = ? WHERE category_slug = ?').run(nextSlug, existing.slug);
        }
      })();
      res.json({
        category: { id, name, slug: nextSlug, description, sortOrder },
      });
    } catch {
      res.status(409).json({ error: 'Category name or slug conflicts with another category.' });
    }
  });

  router.delete('/admin/categories/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id, slug FROM categories WHERE id = ?').get(id) as
      | { id: number; slug: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    const countRow = db
      .prepare('SELECT COUNT(*) as c FROM products WHERE category_slug = ?')
      .get(existing.slug) as { c: number };
    if (countRow.c > 0) {
      res
        .status(409)
        .json({ error: `Cannot delete category while ${countRow.c} product(s) are assigned to it.` });
      return;
    }
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  router.get('/admin/products', requireAdmin, (_req, res) => {
    const rows = db.prepare('SELECT * FROM products ORDER BY id DESC').all() as Array<Record<string, unknown>>;
    res.json({ products: rows.map(mapProductRow) });
  });

  router.post('/admin/products', requireAdmin, (req, res) => {
    const p = req.body as {
      sku: string;
      name: string;
      categorySlug: string;
      description: string;
      fabricInfo: string;
      washingInstructions: string;
      originalPrice: number;
      sellingPrice: number;
      isNewArrival?: boolean;
      isBestSeller?: boolean;
      images: string[];
      colors: Array<{ name: string; hex: string }>;
      stockBySize: Record<GarmentSize, number>;
    };

    if (!p.sku?.trim() || !p.name?.trim() || !p.categorySlug?.trim() || Number(p.sellingPrice) <= 0) {
      res.status(400).json({ error: 'SKU, product name, category, and selling price are required.' });
      return;
    }

    const slug = `${p.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')}-${crypto.randomInt(100, 999)}`;
    const orig = Math.max(Number(p.originalPrice || p.sellingPrice), Number(p.sellingPrice));
    const sell = Number(p.sellingPrice);
    const discountPct = calculateDiscountPct(orig, sell);
    const colors = p.colors?.length ? p.colors : [{ name: 'Obsidian Black', hex: '#0F0F12' }];
    const cleanImages = Array.isArray(p.images)
      ? p.images.map(sanitizeImageUrl).filter((x): x is string => Boolean(x))
      : [];
    const images = cleanImages.length
      ? cleanImages
      : ['/src/assets/images/product_oversized_tee_obsidian_1795937926001.jpg'];

    try {
      const info = db
        .prepare(
          `INSERT INTO products (
            sku, name, slug, category_slug, description, fabric_info, washing_instructions,
            original_price, selling_price, discount_pct, is_new_arrival, is_best_seller, status,
            images_json, colors_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        )
        .run(
          p.sku.trim().toUpperCase(),
          p.name.trim(),
          slug,
          p.categorySlug,
          p.description || 'Luxury heavyweight ZEVRN garment.',
          p.fabricInfo || '100% Combed Ring-Spun Cotton',
          p.washingInstructions || 'Cold gentle wash inside out.',
          orig,
          sell,
          discountPct,
          p.isNewArrival ? 1 : 0,
          p.isBestSeller ? 1 : 0,
          JSON.stringify(images),
          JSON.stringify(colors)
        );
      const productId = Number(info.lastInsertRowid);
      const insertVar = db.prepare(
        'INSERT INTO product_variants (product_id, size, color, stock, sku_variant) VALUES (?, ?, ?, ?, ?)'
      );
      for (const c of colors) {
        for (const s of ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as GarmentSize[]) {
          const stock = Math.max(0, Number(p.stockBySize?.[s] ?? 10));
          insertVar.run(productId, s, c.name, stock, `${p.sku.trim().toUpperCase()}-${c.name.slice(0, 3).toUpperCase()}-${s}`);
        }
      }
      const created = db.prepare('SELECT * FROM products WHERE id = ?').get(productId) as Record<string, unknown>;
      res.status(201).json({ product: mapProductRow(created) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to create product.' });
    }
  });

  router.put('/admin/products/bulk', requireAdmin, (req, res) => {
    const updates = req.body?.updates as Array<{
      id: number;
      name?: string;
      sku?: string;
      categorySlug?: string;
      originalPrice?: number;
      sellingPrice?: number;
      status?: 'active' | 'draft' | 'archived';
      isNewArrival?: boolean;
      isBestSeller?: boolean;
      images?: string[];
    }>;

    if (!Array.isArray(updates) || updates.length === 0) {
      res.status(400).json({ error: 'No product updates provided.' });
      return;
    }

    try {
      db.transaction(() => {
        for (const item of updates) {
          const id = Number(item.id);
          const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as
            | Record<string, unknown>
            | undefined;
          if (!existing) continue;

          const sell = Math.max(1, Number(item.sellingPrice ?? existing.selling_price));
          const orig = Math.max(sell, Number(item.originalPrice ?? existing.original_price));
          const disc = calculateDiscountPct(orig, sell);
          const cleanImages = Array.isArray(item.images)
            ? item.images.map(sanitizeImageUrl).filter((x): x is string => Boolean(x))
            : null;
          const validStatus =
            item.status === 'active' || item.status === 'draft' || item.status === 'archived'
              ? item.status
              : null;

          db.prepare(
            `UPDATE products SET
              sku = COALESCE(?, sku),
              name = COALESCE(?, name),
              category_slug = COALESCE(?, category_slug),
              original_price = ?,
              selling_price = ?,
              discount_pct = ?,
              status = COALESCE(?, status),
              is_new_arrival = COALESCE(?, is_new_arrival),
              is_best_seller = COALESCE(?, is_best_seller),
              images_json = COALESCE(?, images_json)
             WHERE id = ?`
          ).run(
            item.sku?.trim() ? item.sku.trim().toUpperCase() : null,
            item.name?.trim() ? item.name.trim() : null,
            item.categorySlug?.trim() ? item.categorySlug.trim() : null,
            orig,
            sell,
            disc,
            validStatus,
            item.isNewArrival === undefined ? null : item.isNewArrival ? 1 : 0,
            item.isBestSeller === undefined ? null : item.isBestSeller ? 1 : 0,
            cleanImages && cleanImages.length > 0 ? JSON.stringify(cleanImages) : null,
            id
          );
        }
      })();
      const rows = db.prepare('SELECT * FROM products ORDER BY id DESC').all() as Array<Record<string, unknown>>;
      res.json({ ok: true, updatedCount: updates.length, products: rows.map(mapProductRow) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Bulk product update failed.' });
    }
  });

  router.put('/admin/products/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const p = req.body as {
      sku?: string;
      name?: string;
      categorySlug?: string;
      originalPrice?: number;
      sellingPrice?: number;
      status?: 'active' | 'draft' | 'archived';
      isNewArrival?: boolean;
      isBestSeller?: boolean;
      description?: string;
      fabricInfo?: string;
      washingInstructions?: string;
      images?: string[];
      colors?: Array<{ name: string; hex: string }>;
      variantStocks?: Array<{ id: number; stock: number }>;
      variantMatrix?: Array<{ size: GarmentSize; color: string; stock: number }>;
    };

    const sell = Math.max(1, Number(p.sellingPrice ?? existing.selling_price));
    const orig = Math.max(sell, Number(p.originalPrice ?? existing.original_price));
    const disc = calculateDiscountPct(orig, sell);
    const cleanImages = Array.isArray(p.images)
      ? p.images.map(sanitizeImageUrl).filter((x): x is string => Boolean(x))
      : null;
    const cleanColors =
      Array.isArray(p.colors) && p.colors.length > 0
        ? p.colors
            .filter((c) => c && typeof c.name === 'string' && c.name.trim())
            .map((c) => ({
              name: c.name.trim(),
              hex: /^#[0-9A-Fa-f]{6}$/.test(String(c.hex || '').trim()) ? String(c.hex).trim() : '#09090B',
            }))
        : null;

    const finalSku = p.sku?.trim() ? p.sku.trim().toUpperCase() : String(existing.sku);

    try {
      db.transaction(() => {
        db.prepare(
          `UPDATE products SET
            sku = COALESCE(?, sku),
            name = COALESCE(?, name),
            category_slug = COALESCE(?, category_slug),
            description = COALESCE(?, description),
            fabric_info = COALESCE(?, fabric_info),
            washing_instructions = COALESCE(?, washing_instructions),
            original_price = ?,
            selling_price = ?,
            discount_pct = ?,
            status = COALESCE(?, status),
            is_new_arrival = COALESCE(?, is_new_arrival),
            is_best_seller = COALESCE(?, is_best_seller),
            images_json = COALESCE(?, images_json),
            colors_json = COALESCE(?, colors_json)
           WHERE id = ?`
        ).run(
          p.sku?.trim() ? p.sku.trim().toUpperCase() : null,
          p.name?.trim() ? p.name.trim() : null,
          p.categorySlug?.trim() ? p.categorySlug.trim() : null,
          p.description !== undefined ? String(p.description) : null,
          p.fabricInfo !== undefined ? String(p.fabricInfo) : null,
          p.washingInstructions !== undefined ? String(p.washingInstructions) : null,
          orig,
          sell,
          disc,
          p.status ?? null,
          p.isNewArrival === undefined ? null : p.isNewArrival ? 1 : 0,
          p.isBestSeller === undefined ? null : p.isBestSeller ? 1 : 0,
          cleanImages && cleanImages.length > 0 ? JSON.stringify(cleanImages) : null,
          cleanColors && cleanColors.length > 0 ? JSON.stringify(cleanColors) : null,
          id
        );

        if (cleanColors && cleanColors.length > 0) {
          const allowedNames = new Set(cleanColors.map((c) => c.name.toLowerCase()));
          const existingVars = db
            .prepare('SELECT id, color FROM product_variants WHERE product_id = ?')
            .all(id) as Array<{ id: number; color: string }>;
          const delVar = db.prepare('DELETE FROM product_variants WHERE id = ?');
          for (const ev of existingVars) {
            if (!allowedNames.has(ev.color.toLowerCase())) {
              delVar.run(ev.id);
            }
          }

          const insertVar = db.prepare(
            'INSERT OR IGNORE INTO product_variants (product_id, size, color, stock, sku_variant) VALUES (?, ?, ?, ?, ?)'
          );
          for (const c of cleanColors) {
            for (const s of ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as GarmentSize[]) {
              insertVar.run(
                id,
                s,
                c.name,
                10,
                `${finalSku}-${c.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || 'CLR'}-${s}`
              );
            }
          }
        }

        if (Array.isArray(p.variantStocks)) {
          const upVar = db.prepare('UPDATE product_variants SET stock = ? WHERE id = ? AND product_id = ?');
          for (const vs of p.variantStocks) {
            upVar.run(Math.max(0, Math.floor(Number(vs.stock))), vs.id, id);
          }
        }

        if (Array.isArray(p.variantMatrix)) {
          const upMatrix = db.prepare(
            'UPDATE product_variants SET stock = ? WHERE product_id = ? AND size = ? AND LOWER(color) = LOWER(?)'
          );
          for (const vm of p.variantMatrix) {
            if (!vm.size || !vm.color) continue;
            upMatrix.run(Math.max(0, Math.floor(Number(vm.stock))), id, vm.size, vm.color);
          }
        }
      })();
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update product.' });
      return;
    }

    const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as Record<string, unknown>;
    res.json({ product: mapProductRow(updated) });
  });

  router.delete('/admin/products/:id', requireAdmin, (req, res) => {
    db.prepare('DELETE FROM products WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  router.get('/admin/orders', requireAdmin, (_req, res) => {
    const rows = db.prepare('SELECT * FROM orders ORDER BY id DESC').all() as Array<Record<string, unknown>>;
    res.json({ orders: rows.map(mapOrderRow) });
  });

  router.patch('/admin/orders/:id/status', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const status = String(req.body?.orderStatus || '');
    const validStatuses = ['PLACED', 'CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURN_REQUESTED', 'RETURNED'];
    if (!validStatuses.includes(status)) {
      res.status(400).json({ error: 'Invalid order status.' });
      return;
    }

    db.transaction(() => {
      db.prepare('UPDATE orders SET order_status = ? WHERE id = ?').run(status, id);
      const ship = db.prepare('SELECT events_json FROM shipments WHERE order_id = ?').get(id) as
        | { events_json: string }
        | undefined;
      if (ship) {
        const events = JSON.parse(ship.events_json) as Array<Record<string, string>>;
        events.push({
          timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
          status: `Order ${status.replace('_', ' ')}`,
          location: 'ZEVRN Fulfillment Center',
          note: `Status updated by administrator.`,
        });
        db.prepare("UPDATE shipments SET delivery_status = ?, events_json = ?, updated_at = datetime('now') WHERE order_id = ?").run(
          status,
          JSON.stringify(events),
          id
        );
      }
    })();

    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown>;
    res.json({ order: mapOrderRow(updated) });
  });

  router.post('/admin/orders/:id/shipment', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const { courierName, trackingNumber, awbCode, estimatedDelivery } = req.body as {
      courierName: string;
      trackingNumber: string;
      awbCode?: string;
      estimatedDelivery?: string;
    };
    const ship = db.prepare('SELECT events_json FROM shipments WHERE order_id = ?').get(id) as
      | { events_json: string }
      | undefined;
    const events = ship ? (JSON.parse(ship.events_json) as Array<Record<string, string>>) : [];
    events.push({
      timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
      status: 'Dispatched with Courier',
      location: 'Mumbai Hub',
      note: `Handed over to ${courierName || 'Delhivery'} (Tracking: ${trackingNumber}).`,
    });

    db.prepare(
      `UPDATE shipments SET
        courier_name = COALESCE(?, courier_name),
        tracking_number = COALESCE(?, tracking_number),
        awb_code = COALESCE(?, awb_code),
        estimated_delivery = COALESCE(?, estimated_delivery),
        delivery_status = 'IN_TRANSIT',
        events_json = ?,
        updated_at = datetime('now')
       WHERE order_id = ?`
    ).run(
      courierName || null,
      trackingNumber || null,
      awbCode || trackingNumber || null,
      estimatedDelivery || null,
      JSON.stringify(events),
      id
    );
    db.prepare("UPDATE orders SET order_status = 'SHIPPED' WHERE id = ?").run(id);
    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown>;
    res.json({ order: mapOrderRow(updated) });
  });

  router.post('/admin/orders/:id/refund', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    db.transaction(() => {
      db.prepare("UPDATE orders SET payment_status = 'REFUNDED', order_status = 'RETURNED' WHERE id = ?").run(id);
      db.prepare("UPDATE payments SET status = 'REFUNDED' WHERE order_id = ?").run(id);
      db.prepare("UPDATE returns SET status = 'PROCESSED' WHERE order_id = ?").run(id);
    })();
    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown>;
    res.json({ order: mapOrderRow(updated) });
  });

  router.get('/admin/coupons', requireAdmin, (_req, res) => {
    const rows = db.prepare('SELECT * FROM coupons ORDER BY id DESC').all() as Array<Record<string, unknown>>;
    res.json({
      coupons: rows.map((c) => ({
        id: Number(c.id),
        code: String(c.code),
        type: c.type as 'percent' | 'flat',
        value: Number(c.value),
        minOrder: Number(c.min_order),
        maxDiscount: c.max_discount !== null ? Number(c.max_discount) : null,
        active: Boolean(c.active),
        expiresAt: c.expires_at ? String(c.expires_at) : null,
      })),
    });
  });

  router.post('/admin/coupons', requireAdmin, (req, res) => {
    const { code, type, value, minOrder, maxDiscount } = req.body as {
      code: string;
      type: 'percent' | 'flat';
      value: number;
      minOrder?: number;
      maxDiscount?: number | null;
    };
    if (!code?.trim() || Number(value) <= 0) {
      res.status(400).json({ error: 'Valid coupon code and discount value required.' });
      return;
    }
    try {
      const info = db
        .prepare('INSERT INTO coupons (code, type, value, min_order, max_discount, active) VALUES (?, ?, ?, ?, ?, 1)')
        .run(
          code.trim().toUpperCase(),
          type === 'flat' ? 'flat' : 'percent',
          Number(value),
          Number(minOrder || 0),
          maxDiscount ? Number(maxDiscount) : null
        );
      res.status(201).json({ id: Number(info.lastInsertRowid) });
    } catch {
      res.status(409).json({ error: 'Coupon code already exists.' });
    }
  });

  router.patch('/admin/coupons/:id', requireAdmin, (req, res) => {
    const active = req.body?.active ? 1 : 0;
    db.prepare('UPDATE coupons SET active = ? WHERE id = ?').run(active, Number(req.params.id));
    res.json({ ok: true });
  });

  router.delete('/admin/coupons/:id', requireAdmin, (req, res) => {
    db.prepare('DELETE FROM coupons WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  router.get('/admin/banners', requireAdmin, (_req, res) => {
    const rows = db.prepare('SELECT * FROM banners ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    res.json({
      banners: rows.map((b) => ({
        id: Number(b.id),
        slot: String(b.slot),
        headline: String(b.headline),
        subheading: String(b.subheading),
        ctaText: String(b.cta_text),
        ctaLink: String(b.cta_link),
        imageUrl: String(b.image_url),
        active: Boolean(b.active),
      })),
    });
  });

  router.put('/admin/banners/:id', requireAdmin, (req, res) => {
    const { headline, subheading, ctaText, ctaLink, imageUrl, active } = req.body as {
      headline: string;
      subheading: string;
      ctaText: string;
      ctaLink: string;
      imageUrl?: string;
      active: boolean;
    };
    const cleanImg = imageUrl ? sanitizeImageUrl(imageUrl) : null;
    db.prepare(
      'UPDATE banners SET headline = ?, subheading = ?, cta_text = ?, cta_link = ?, image_url = COALESCE(?, image_url), active = ? WHERE id = ?'
    ).run(headline, subheading, ctaText, ctaLink, cleanImg, active ? 1 : 0, Number(req.params.id));
    res.json({ ok: true });
  });

  router.get('/admin/customers', requireAdmin, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.phone, u.created_at,
                COUNT(o.id) as order_count,
                COALESCE(SUM(o.total_amount), 0) as total_spent
         FROM users u
         LEFT JOIN orders o ON o.user_id = u.id
         WHERE u.role = 'customer'
         GROUP BY u.id
         ORDER BY u.id DESC`
      )
      .all();
    res.json({ customers: rows });
  });

  router.get('/admin/returns', requireAdmin, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT r.*, o.order_number, o.customer_name, o.customer_email
         FROM returns r
         JOIN orders o ON o.id = r.order_id
         ORDER BY r.id DESC`
      )
      .all();
    res.json({ returns: rows });
  });

  router.patch('/admin/settings', requireAdmin, (req, res) => {
    const { codEnabled, freeShippingThreshold } = req.body as {
      codEnabled?: boolean;
      freeShippingThreshold?: number;
    };
    if (codEnabled !== undefined) {
      db.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').run(
        'cod_enabled',
        codEnabled ? 'true' : 'false'
      );
    }
    if (freeShippingThreshold !== undefined) {
      db.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').run(
        'free_shipping_threshold',
        String(Math.max(0, Number(freeShippingThreshold)))
      );
    }
    res.json({ ok: true });
  });

  return router;
}
