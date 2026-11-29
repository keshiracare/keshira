// api/orders.js
// REST API for Orders CRUD and Telegram payment confirmation actions
import { supabase } from './_supabase.js';
import { setCorsHeaders, isAdminAuthenticated } from './_auth.js';

export default async function handler(req, res) {
  setCorsHeaders(req, res, 'GET, POST, PUT, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // 1. GET /api/orders -> List orders (Admin) or track single order by ID
    if (req.method === 'GET') {
      const { limit = 50, id } = req.query;
      const isAdmin = isAdminAuthenticated(req);

      if (id) {
        const selectFields = isAdmin
          ? '*'
          : 'id, status, payment_status, total_amount, subtotal, discount, coupon_code, created_at, items';
        const { data, error } = await supabase
          .from('orders')
          .select(selectFields)
          .eq('id', id)
          .maybeSingle();

        if (error) return res.status(500).json({ success: false, error: error.message });
        return res.status(200).json({ success: true, order: data });
      }

      if (!isAdmin) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Admin authentication required.' });
      }

      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.min(Number(limit) || 50, 200));

      if (error) return res.status(500).json({ success: false, error: error.message });
      return res.status(200).json({ success: true, count: data.length, orders: data });
    }

    // 2. PUT /api/orders -> Update order status or admin notes (Admin only)
    if (req.method === 'PUT') {
      if (!isAdminAuthenticated(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Admin authentication required.' });
      }

      const { id, status, admin_notes, payment_status, utr, order_data } = req.body;
      if (!id) return res.status(400).json({ success: false, error: 'Order id is required.' });

      const updates = {};
      if (status !== undefined) updates.status = status;
      if (admin_notes !== undefined) updates.admin_notes = admin_notes;
      if (payment_status !== undefined) updates.payment_status = payment_status;
      if (utr !== undefined) updates.utr = utr;
      if (order_data !== undefined) updates.order_data = order_data;

      const { data, error } = await supabase
        .from('orders')
        .update(updates)
        .eq('id', id)
        .select();

      if (error) return res.status(500).json({ success: false, error: error.message });
      return res.status(200).json({ success: true, order: data[0] });
    }

    // 3. POST /api/orders -> Insert new normalized order with server-side price verification
    if (req.method === 'POST') {
      const {
        id,
        order_data,
        email,
        normalized_email,
        customer_name,
        phone,
        utr,
        coupon_code,
        shipping_address,
        city,
        pincode,
        payment_method = 'UPI',
        items
      } = req.body;

      if (!id || !order_data) {
        return res.status(400).json({ success: false, error: 'Order id and order_data are required.' });
      }

      const rawItems = Array.isArray(items) ? items : (Array.isArray(order_data.items) ? order_data.items : []);
      if (rawItems.length === 0) {
        return res.status(400).json({ success: false, error: 'Order must contain at least one item.' });
      }

      // Fetch authoritative product prices from Supabase
      const { data: dbProducts, error: prodErr } = await supabase
        .from('products')
        .select('id, price, original_price');
      if (prodErr) {
        return res.status(500).json({ success: false, error: 'Failed to verify product catalog.' });
      }
      const productMap = new Map((dbProducts || []).map(p => [String(p.id), p]));

      let serverSubtotal = 0;
      let hasPaidItem = false;
      let freeGiftCount = 0;
      const sanitizedItems = [];

      for (const item of rawItems) {
        const qty = Math.floor(Number(item.quantity));
        if (!Number.isFinite(qty) || qty < 1 || qty > 50) {
          return res.status(400).json({ success: false, error: 'Invalid item quantity.' });
        }

        const itemId = String(item.id || '').trim();
        const isFreeGift = Boolean(item.isFreeGiftItem);
        const dbProd = productMap.get(itemId);

        if (!isFreeGift && (!dbProd || !Number.isFinite(Number(dbProd.price)) || Number(dbProd.price) <= 0)) {
          return res.status(400).json({ success: false, error: `Unknown or invalid product: ${itemId}` });
        }

        if (isFreeGift) {
          freeGiftCount += qty;
        } else {
          hasPaidItem = true;
          serverSubtotal += Number(dbProd.price) * qty;
        }

        const unitPrice = isFreeGift ? 0 : Number(dbProd.price);
        sanitizedItems.push({ ...item, quantity: qty, price: unitPrice });
      }

      // Verify Free Gift eligibility (₹399+ subtotal, max 1)
      if (freeGiftCount > 0 && (serverSubtotal < 399 || freeGiftCount > 1)) {
        return res.status(400).json({ success: false, error: 'Free gift eligibility not met.' });
      }

      if (!hasPaidItem || serverSubtotal <= 0) {
        return res.status(400).json({ success: false, error: 'Order must include at least one paid item.' });
      }

      // Server-side coupon validation (DB only)
      const cleanCoupon = String(coupon_code || order_data.couponCode || '').trim().toUpperCase();
      let serverCouponDiscount = 0;
      if (cleanCoupon) {
        const { data: dbCoupon } = await supabase
          .from('coupons')
          .select('code, discount_percent, is_active')
          .eq('code', cleanCoupon)
          .maybeSingle();

        if (dbCoupon && dbCoupon.is_active) {
          const pct = Math.min(Math.max(Number(dbCoupon.discount_percent) || 0, 0), 50);
          serverCouponDiscount = Math.round(serverSubtotal * (pct / 100));
        }
      }

      const { data: promoRow } = await supabase
        .from('store_promotions')
        .select('free_shipping_above, is_free_shipping_enabled')
        .limit(1)
        .maybeSingle();
      const freeShippingAbove = (promoRow && promoRow.is_free_shipping_enabled !== false && Number(promoRow.free_shipping_above) > 0)
        ? Number(promoRow.free_shipping_above)
        : 300;
      const serverShipping = serverSubtotal >= freeShippingAbove ? 0 : 49;
      const serverTotal = Math.max(1, serverSubtotal - serverCouponDiscount + serverShipping);
      const shipping = order_data.shippingAddress || {};

      const row = {
        id,
        order_data: {
          ...order_data,
          items: sanitizedItems,
          subtotal: serverSubtotal,
          couponDiscount: serverCouponDiscount,
          couponCode: serverCouponDiscount > 0 ? cleanCoupon : '',
          shipping: serverShipping,
          total: serverTotal
        },
        email: email || shipping.email || '',
        normalized_email: normalized_email || (shipping.email || '').toLowerCase().trim(),
        customer_name: customer_name || shipping.fullName || '',
        phone: phone || shipping.phone || '',
        utr: utr || order_data.utr || '',
        total_amount: serverTotal,
        subtotal: serverSubtotal,
        discount: serverCouponDiscount,
        coupon_code: serverCouponDiscount > 0 ? cleanCoupon : '',
        shipping_address: shipping_address || shipping.address || '',
        city: city || shipping.city || '',
        pincode: pincode || shipping.pinCode || '',
        payment_method: payment_method || order_data.paymentMethod || 'UPI',
        payment_status: 'Pending Verification',
        items: sanitizedItems,
        status: 'Received',
        admin_notes: '',
        created_at: new Date().toISOString()
      };

      const { data, error } = await supabase
        .from('orders')
        .insert([row])
        .select();

      if (error) return res.status(500).json({ success: false, error: error.message });
      return res.status(201).json({ success: true, order: data[0] });
    }

    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  } catch (err) {
    console.error('API /api/orders error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
