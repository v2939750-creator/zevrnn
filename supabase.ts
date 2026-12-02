import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type Database from 'better-sqlite3';

let cachedClient: SupabaseClient | null = null;
let cachedSignature = '';

export function getSupabaseConfigStatus(): {
  configured: boolean;
  hasUrl: boolean;
  hasSecretKey: boolean;
} {
  const url = process.env.SUPABASE_URL?.trim() || process.env.VITE_SUPABASE_URL?.trim() || '';
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim() || '';
  const hasUrl = /^https?:\/\/.+/.test(url);
  const hasSecretKey = secretKey.length >= 16;
  return {
    configured: hasUrl && hasSecretKey,
    hasUrl,
    hasSecretKey,
  };
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim() || process.env.VITE_SUPABASE_URL?.trim() || '';
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim() || '';
  if (!/^https?:\/\/.+/.test(url) || secretKey.length < 16) {
    return null;
  }
  const sig = `${url}|${secretKey.slice(0, 8)}`;
  if (!cachedClient || cachedSignature !== sig) {
    cachedClient = createClient(url, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
    cachedSignature = sig;
  }
  return cachedClient;
}

export async function syncAllToSupabase(db: Database.Database): Promise<{
  synced: {
    categories: number;
    products: number;
    variants: number;
    coupons: number;
    orders: number;
    subscribers: number;
  };
}> {
  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    throw new Error(
      'Supabase is not configured yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Settings -> Secrets.'
    );
  }

  const categories = db.prepare('SELECT id, name, slug, description, sort_order FROM categories').all() as Array<
    Record<string, unknown>
  >;
  if (categories.length > 0) {
    const { error } = await supabase.from('categories').upsert(categories, { onConflict: 'id' });
    if (error) throw new Error(`Categories sync failed: ${error.message}`);
  }

  const productsRaw = db.prepare('SELECT * FROM products').all() as Array<Record<string, unknown>>;
  const products = productsRaw.map((p) => ({
    id: p.id,
    sku: p.sku,
    name: p.name,
    slug: p.slug,
    category_slug: p.category_slug,
    description: p.description,
    fabric_info: p.fabric_info,
    washing_instructions: p.washing_instructions,
    original_price: p.original_price,
    selling_price: p.selling_price,
    discount_pct: p.discount_pct,
    is_new_arrival: Boolean(p.is_new_arrival),
    is_best_seller: Boolean(p.is_best_seller),
    status: p.status,
    images_json: JSON.parse(String(p.images_json || '[]')),
    colors_json: JSON.parse(String(p.colors_json || '[]')),
    created_at: p.created_at,
  }));
  if (products.length > 0) {
    const { error } = await supabase.from('products').upsert(products, { onConflict: 'id' });
    if (error) throw new Error(`Products sync failed: ${error.message}`);
  }

  const variants = db.prepare('SELECT id, product_id, size, color, stock, sku_variant FROM product_variants').all() as Array<
    Record<string, unknown>
  >;
  if (variants.length > 0) {
    const { error } = await supabase.from('product_variants').upsert(variants, { onConflict: 'id' });
    if (error) throw new Error(`Variants sync failed: ${error.message}`);
  }

  const couponsRaw = db.prepare('SELECT * FROM coupons').all() as Array<Record<string, unknown>>;
  const coupons = couponsRaw.map((c) => ({
    id: c.id,
    code: c.code,
    type: c.type,
    value: c.value,
    min_order: c.min_order,
    max_discount: c.max_discount,
    active: Boolean(c.active),
    expires_at: c.expires_at,
  }));
  if (coupons.length > 0) {
    const { error } = await supabase.from('coupons').upsert(coupons, { onConflict: 'id' });
    if (error) throw new Error(`Coupons sync failed: ${error.message}`);
  }

  const ordersRaw = db.prepare('SELECT * FROM orders').all() as Array<Record<string, unknown>>;
  const orders = ordersRaw.map((o) => ({
    id: o.id,
    order_number: o.order_number,
    user_id: o.user_id,
    customer_name: o.customer_name,
    customer_email: o.customer_email,
    customer_phone: o.customer_phone,
    shipping_address_json: JSON.parse(String(o.shipping_address_json || '{}')),
    billing_address_json: JSON.parse(String(o.billing_address_json || '{}')),
    subtotal: o.subtotal,
    discount_amount: o.discount_amount,
    coupon_code: o.coupon_code,
    shipping_fee: o.shipping_fee,
    total_amount: o.total_amount,
    payment_method: o.payment_method,
    payment_status: o.payment_status,
    order_status: o.order_status,
    created_at: o.created_at,
  }));
  if (orders.length > 0) {
    const { error } = await supabase.from('orders').upsert(orders, { onConflict: 'id' });
    if (error) throw new Error(`Orders sync failed: ${error.message}`);
  }

  const orderItems = db.prepare('SELECT * FROM order_items').all() as Array<Record<string, unknown>>;
  if (orderItems.length > 0) {
    const { error } = await supabase.from('order_items').upsert(orderItems, { onConflict: 'id' });
    if (error) throw new Error(`Order items sync failed: ${error.message}`);
  }

  const subscribers = db.prepare('SELECT * FROM newsletter_subscribers').all() as Array<Record<string, unknown>>;
  if (subscribers.length > 0) {
    const { error } = await supabase.from('newsletter_subscribers').upsert(subscribers, { onConflict: 'id' });
    if (error) throw new Error(`Newsletter sync failed: ${error.message}`);
  }

  return {
    synced: {
      categories: categories.length,
      products: products.length,
      variants: variants.length,
      coupons: coupons.length,
      orders: orders.length,
      subscribers: subscribers.length,
    },
  };
}

export async function mirrorOrderToSupabase(db: Database.Database, orderId: number): Promise<void> {
  const supabase = getSupabaseAdminClient();
  if (!supabase) return;
  try {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
    if (!o) return;
    await supabase.from('orders').upsert(
      {
        id: o.id,
        order_number: o.order_number,
        user_id: o.user_id,
        customer_name: o.customer_name,
        customer_email: o.customer_email,
        customer_phone: o.customer_phone,
        shipping_address_json: JSON.parse(String(o.shipping_address_json || '{}')),
        billing_address_json: JSON.parse(String(o.billing_address_json || '{}')),
        subtotal: o.subtotal,
        discount_amount: o.discount_amount,
        coupon_code: o.coupon_code,
        shipping_fee: o.shipping_fee,
        total_amount: o.total_amount,
        payment_method: o.payment_method,
        payment_status: o.payment_status,
        order_status: o.order_status,
        created_at: o.created_at,
      },
      { onConflict: 'id' }
    );
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId) as Array<
      Record<string, unknown>
    >;
    if (items.length > 0) {
      await supabase.from('order_items').upsert(items, { onConflict: 'id' });
    }
  } catch {
    // non-blocking mirror
  }
}
