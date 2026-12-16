require('dotenv').config();
const Razorpay = require('razorpay');
const crypto = require('crypto');
if (typeof globalThis.crypto === 'undefined') {
  globalThis.crypto = crypto.webcrypto || crypto;
}
if (typeof global.crypto === 'undefined') {
  global.crypto = crypto.webcrypto || crypto;
}

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { sendWhatsAppNotification, sendCustomerWhatsAppReceipt, sendCustomerDeliveredWhatsAppReceipt } = require('./whatsappService.cjs');
const { sendCustomerEmailReceipt, sendDeliveredReceiptEmail } = require('./emailService.cjs');

const app = express();

// Trust reverse proxy (Render, Vercel, Cloudflare) so real client IPs are used in rate limiting
app.set('trust proxy', 1);

// Prevent server crash from unhandled async rejections or exceptions
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ Unhandled Promise Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception:', err);
});

// Allow requests from Vercel frontend (and localhost for dev)
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.some(o => origin.startsWith(o)) || origin.endsWith('.vercel.app')) {
      return callback(null, true);
    }
    return callback(null, true);
  },
  credentials: true,
}));

app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// ── Rate Limiting (protects server under high load without blocking concurrent legitimate users)
// General limiter: 2500 requests per 15 minutes per client IP
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 2500,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/api/health' || req.path === '/',
  message: { error: 'Too many requests. Please try again after 15 minutes.' },
});

// Order placement limiter: 30 orders per 15 minutes per IP
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many order attempts. Please try again after 15 minutes.' },
});

app.use(generalLimiter);

// ── Autonomous Passive Trigger: Automatically checks & sends coupon reminders + syncs missed Razorpay payments
app.use((req, res, next) => {
  if (req.method === 'GET') {
    setImmediate(() => {
      autoTriggerCouponCheck().catch(() => {});
      syncMissingRazorpayPayments().catch(() => {});
    });
  }
  next();
});

// ── MongoDB Schema & Connection Setup
const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
let isMongoConnected = false;

const orderSchema = new mongoose.Schema({
  orderId: { type: String, required: true, unique: true, index: true },
  phone: { type: String, index: true },
  utrNumber: { type: String, index: true },
  status: { type: String, default: 'PLACED' },
  paymentStatus: { type: String, default: 'PAID_VIA_UPI' },
  customer: {
    name: String,
    phone: String,
    email: String,
    address: String,
  },
  area: mongoose.Schema.Types.Mixed,
  items: [mongoose.Schema.Types.Mixed],
  subtotal: Number,
  deliveryCharge: Number,
  couponCode: String,
  couponDiscount: { type: Number, default: 0 },
  totalAmount: Number,
  paymentMethod: String,
  paymentProof: String,
  deliveryDate: mongoose.Schema.Types.Mixed,
  receiptEmailSent: { type: Boolean, default: false },
  receiptEmailSentAt: Date,
  receiptEmailStatus: String,
  receiptEmailError: String,
  review: {
    rating: Number,
    comment: String,
    submittedAt: Date,
  },
  createdAt: { type: Date, default: Date.now },
}, {
  timestamps: true,
  strict: false,
});

const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);

// ── Pending Checkout Order Schema (saved BEFORE Razorpay payment starts so no paid order is ever lost)
const pendingOrderSchema = new mongoose.Schema({
  orderId: { type: String, required: true, index: true },
  razorpayOrderId: { type: String, index: true, sparse: true },
  razorpayPaymentId: String,
  orderData: mongoose.Schema.Types.Mixed,
  finalized: { type: Boolean, default: false },
  finalizedAt: Date,
  createdAt: { type: Date, default: Date.now },
}, { timestamps: true, strict: false });

const PendingOrder = mongoose.models.PendingOrder || mongoose.model('PendingOrder', pendingOrderSchema);

// ── Deleted Order Registry (prevents Razorpay auto-sync from resurrecting admin-deleted/test orders)
const deletedOrderSchema = new mongoose.Schema({
  orderId: { type: String, index: true },
  utrNumber: { type: String, index: true },
  razorpayOrderId: { type: String, index: true },
  deletedAt: { type: Date, default: Date.now },
});

const DeletedOrder = mongoose.models.DeletedOrder || mongoose.model('DeletedOrder', deletedOrderSchema);

let pendingOrders = [];
let deletedOrderRefs = [];

// ── Coupon Schema & Model
const couponSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, uppercase: true, index: true },
  discountType: { type: String, enum: ['flat', 'percent'], default: 'flat' },
  discountValue: { type: Number, required: true, default: 50 },
  minOrderValue: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
  isUsed: { type: Boolean, default: false },
  usedInOrderId: String,
  usedAt: Date,
  isSingleUse: { type: Boolean, default: true },
  createdForName: String,
  createdForPhone: String,
  createdForEmail: String,
  createdForOrderId: String,
  reminder10DaysSent: { type: Boolean, default: false },
  reminder10DaysSentAt: Date,
  reminder2DaysSent: { type: Boolean, default: false },
  reminder2DaysSentAt: Date,
  expiresAt: Date,
  createdAt: { type: Date, default: Date.now },
});

const Coupon = mongoose.models.Coupon || mongoose.model('Coupon', couponSchema);

// ── Public & Loyalty coupon reward settings
const LOYALTY_COUPON_DISCOUNT_VALUE = 5;   // 5% off
const LOYALTY_COUPON_DISCOUNT_TYPE = 'percent';
const LOYALTY_COUPON_MIN_ORDER = 200;       // Minimum bill of ₹200 required
const LOYALTY_COUPON_VALIDITY_DAYS = 30;    // valid for 1 month (30 days, single use)

// Pre-seeded 1-time welcome coupon (5% off on min bill ₹200)
const WELCOME_COUPON = {
  code: 'WELCOME10',
  discountType: 'percent',
  discountValue: 5,
  minOrderValue: 200,
  isActive: true,
  isUsed: false,
  isSingleUse: true,
  createdAt: new Date(),
};

// In-memory coupon fallback
let coupons = [WELCOME_COUPON];

// Generate a unique coupon code
function generateCouponCode(phone) {
  const suffix = phone ? phone.slice(-4) : Math.floor(1000 + Math.random() * 9000);
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PJR5-${suffix}${rand}`;
}

// Auto-generate a brand-new 5% 1-time coupon for every new order placed
async function generateNewOrderCoupon(orderObj) {
  try {
    const customerPhone = (orderObj.customer?.phone || orderObj.phone || '').trim();
    const customerEmail = (orderObj.customer?.email || '').trim();
    const code = generateCouponCode(customerPhone);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + LOYALTY_COUPON_VALIDITY_DAYS);

    const newCoupon = {
      code,
      discountType: LOYALTY_COUPON_DISCOUNT_TYPE,
      discountValue: LOYALTY_COUPON_DISCOUNT_VALUE,
      minOrderValue: LOYALTY_COUPON_MIN_ORDER,
      isActive: true,
      isUsed: false,
      isSingleUse: true,
      createdForName: (orderObj.customer?.name || '').trim(),
      createdForPhone: customerPhone,
      createdForEmail: customerEmail,
      createdForOrderId: orderObj.orderId,
      expiresAt,
      createdAt: new Date(),
    };

    if (isMongoConnected) {
      await Coupon.create(newCoupon);
    } else {
      coupons.unshift(newCoupon);
    }

    console.log(`🎟️ New order coupon generated: ${code} (5% off, min order ₹200, 1-time use)`);
    return newCoupon;
  } catch (e) {
    console.error('❌ Error generating new order coupon:', e.message);
    return null;
  }
}

// Auto-generate and send loyalty coupon when order is DELIVERED
async function generateLoyaltyCoupon(orderObj) {
  try {
    const customerPhone = (orderObj.customer?.phone || orderObj.phone || '').trim();
    const customerEmail = (orderObj.customer?.email || '').trim();
    const customerName = (orderObj.customer?.name || 'Valued Customer').trim();

    if (!customerPhone && !customerEmail) {
      console.log('\u26a0\ufe0f No phone/email on order, skipping loyalty coupon');
      return;
    }

    // \ud83d\udee1\ufe0f Duplicate guard: each delivered order generates exactly ONE coupon (handles admin re-clicking DELIVERED)
    if (orderObj.orderId) {
      const alreadyExists = isMongoConnected
        ? await Coupon.findOne({ createdForOrderId: orderObj.orderId }).lean()
        : coupons.find(c => c.createdForOrderId === orderObj.orderId);
      if (alreadyExists) {
        console.log(`\u26a0\ufe0f Coupon already generated for order ${orderObj.orderId} — skipping.`);
        return;
      }
    }

    const code = generateCouponCode(customerPhone);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + LOYALTY_COUPON_VALIDITY_DAYS);

    const newCoupon = {
      code,
      discountType: LOYALTY_COUPON_DISCOUNT_TYPE,
      discountValue: LOYALTY_COUPON_DISCOUNT_VALUE,
      minOrderValue: LOYALTY_COUPON_MIN_ORDER,
      isActive: true,
      isUsed: false,
      createdForName: (orderObj.customer?.name || '').trim(),
      createdForPhone: customerPhone,
      createdForEmail: customerEmail,
      createdForOrderId: orderObj.orderId,
      expiresAt,
      createdAt: new Date(),
    };

    if (isMongoConnected) {
      await Coupon.create(newCoupon);
    } else {
      coupons.unshift(newCoupon);
    }

    console.log(`🎟️ Loyalty coupon ${code} generated for order ${orderObj.orderId}`);

    // Send coupon email to customer
    if (customerEmail) {
      await sendCouponRewardEmail({
        name: customerName,
        email: customerEmail,
        phone: customerPhone,
        couponCode: code,
        discountValue: LOYALTY_COUPON_DISCOUNT_VALUE,
        discountType: LOYALTY_COUPON_DISCOUNT_TYPE,
        minOrderValue: LOYALTY_COUPON_MIN_ORDER,
        expiresAt,
        orderId: orderObj.orderId,
      });
    }
  } catch (e) {
    console.error('❌ Error generating loyalty coupon:', e.message);
  }
}

// Send coupon reward email
async function sendCouponRewardEmail({ name, email, phone, couponCode, discountValue, discountType, minOrderValue, expiresAt, orderId }) {
  try {
    const { dispatchEmail } = require('./emailService.cjs');
    const discountText = discountType === 'percent' ? `${discountValue}%` : `₹${discountValue}`;
    const expiry = expiresAt ? new Date(expiresAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' }) : '1 month';
    const text = `Hi ${name},

Thank you for your order #${orderId} with PJR Swagruha Foods!

As a thank you gift, here is your exclusive 5% OFF reward coupon for your next order:

🎟️ Coupon Code: ${couponCode}
💰 Discount: ${discountText} OFF (Min bill ₹${minOrderValue})
⏰ Valid for 1 month until: ${expiry}

Order online anytime: https://pjrswagrooha.in

Warm regards,
PJR Swagruha Foods Team`;

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Your Reward Coupon - PJR Swagruha Foods</title></head>
<body style="margin:0;padding:20px;background:#fef3c7;font-family:Segoe UI,Arial,sans-serif;">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 8px 30px rgba(0,0,0,.10);border:2px solid #f59e0b;">
  <div style="background:linear-gradient(135deg,#1e293b 0%,#0f172a 100%);padding:32px 24px;text-align:center;">
    <div style="display:inline-block;background:#d97706;padding:5px 14px;border-radius:20px;font-size:11px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:#fff;margin-bottom:10px;">Loyalty Reward</div>
    <h1 style="margin:0;font-size:28px;font-weight:900;color:#f59e0b;">PJR Swagruha Foods</h1>
    <p style="margin:6px 0 0;font-size:14px;color:#94a3b8;">Your Thank You Gift 🎁</p>
  </div>
  <div style="padding:30px 24px;text-align:center;">
    <div style="font-size:50px;margin-bottom:12px;">🎟️</div>
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:900;color:#1e293b;">You Earned a Free Coupon!</h2>
    <p style="margin:0 0 24px;font-size:15px;color:#475569;">Hi <strong>${name}</strong>, thank you for completing Order <strong>#${orderId}</strong>! As a token of our gratitude, enjoy <strong>${discountText} off</strong> on your next order.</p>
    <div style="background:#fef3c7;border:2px dashed #f59e0b;border-radius:16px;padding:24px 20px;margin:0 auto 24px;max-width:320px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;text-transform:uppercase;color:#92400e;letter-spacing:1px;">Your Coupon Code</p>
      <p style="margin:0 0 8px;font-size:32px;font-weight:900;color:#b45309;letter-spacing:3px;font-family:monospace;">${couponCode}</p>
      <p style="margin:0;font-size:13px;color:#78350f;font-weight:600;">${discountText} off • Min. order ₹${minOrderValue}</p>
    </div>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:16px;text-align:left;margin-bottom:20px;">
      <p style="margin:0 0 6px;font-size:13px;font-weight:800;color:#166534;">How to use:</p>
      <p style="margin:0;font-size:13px;color:#15803d;line-height:1.6;">1. Visit <a href="https://pjrswagrooha.in">pjrswagrooha.in</a> and add items to cart<br>2. On the Cart page, enter code <strong style="font-family:monospace;">${couponCode}</strong><br>3. Click "Apply" to see your discount<br>4. Valid for 1 month until <strong>${expiry}</strong></p>
    </div>
    <p style="margin:0;font-size:12px;color:#94a3b8;">Single use only. Cannot be combined with other offers.</p>
  </div>
  <div style="background:#1e293b;padding:16px 24px;text-align:center;">
    <p style="margin:0;font-size:12px;color:#64748b;">PJR Swagruha Foods — Authentic Telangana Homemade Delicacies</p>
  </div>
</div>
</body></html>`;

    const res = await dispatchEmail(
      [email],
      `🎟️ Your Reward Coupon: ${couponCode} — ${discountText} off your next order!`,
      html,
      text
    );
    if (res && res.success) {
      console.log(`✅ Coupon reward email sent to ${email} with code ${couponCode}`);
    }
  } catch (e) {
    console.error('❌ Coupon email send failed:', e.message);
  }
}

// ── Send 10-Day Coupon Expiry Reminder via Gmail / Resend ──
async function send10DayExpiryReminderEmail({ name, email, couponCode, discountValue, discountType, minOrderValue, expiresAt }) {
  try {
    const { dispatchEmail } = require('./emailService.cjs');
    const customerName = name || 'Valued Customer';
    const expiry = expiresAt
      ? new Date(expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
      : 'in 10 days';
    const minBill = minOrderValue || 200;

    const text = `Dear ${customerName},

We hope you enjoyed your previous order with PJR Swagruha Foods!

This is a friendly reminder that your 5% OFF reward coupon will expire in 10 days on ${expiry}.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🎟️ YOUR COUPON CODE: ${couponCode}
💰 Discount: Flat 5% OFF on your entire order
🛒 Minimum Order Value: ₹${minBill}
⏰ Valid Until: ${expiry} (10 days remaining)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Popular Homemade Items You Can Order Today:
* Traditional Snacks: Crunchy Sakinalu, Murukulu, Hot Mixture, Chegodilu
* Homemade Pickles: Authentic Chicken Pickle & Mutton Pickle
* Pure Ghee Sweets: Potharekulu, Sunnundallu, Laddu, Gujiya

How to Redeem in 30 Seconds:
1. Visit our website: https://pjrswagrooha.in
2. Add your favorite items to the cart (Min bill ₹${minBill})
3. Enter your coupon code ${couponCode} in the cart
4. Select your delivery area for fresh doorstep delivery in 2–3 days!

👉 Order Now: https://pjrswagrooha.in

Warm regards,
PJR Swagruha Foods Team
📞 Phone: +91 8125154114
✉️ Email: vishwa81251@gmail.com
📍 Route: Hayathnagar ➔ LB Nagar ➔ Chaitanyapuri ➔ Dilsukhnagar ➔ Ibrahimpatnam`;

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Your Coupon is Expiring in 10 Days - PJR Swagruha Foods</title></head>
<body style="margin:0;padding:20px;background:#fef7ed;font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;">
<div style="max-width:580px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 4px 20px rgba(0,0,0,.06);">
  <div style="background:#0f172a;padding:28px 24px;text-align:center;">
    <span style="display:inline-block;background:#ea580c;color:#fff;font-size:11px;font-weight:800;padding:4px 14px;border-radius:20px;letter-spacing:1px;text-transform:uppercase;">⏳ 10 DAYS REMAINING</span>
    <h1 style="margin:10px 0 4px;font-size:26px;color:#fb923c;font-weight:900;">PJR Swagruha Foods</h1>
    <p style="margin:0;font-size:13px;color:#94a3b8;">Authentic Homemade Telangana Delicacies</p>
  </div>
  <div style="padding:28px 24px;">
    <h2 style="font-size:20px;font-weight:800;color:#0f172a;margin:0 0 12px;">Hi ${customerName},</h2>
    <p style="font-size:14px;line-height:1.6;color:#475569;margin:0 0 20px;">We hope you enjoyed your previous order with PJR Swagruha Foods! This is a friendly reminder that your <strong>5% OFF reward coupon</strong> will expire in <strong>10 days</strong> on <strong>${expiry}</strong>.</p>
    <div style="background:#fff7ed;border:2px dashed #ea580c;border-radius:14px;padding:20px;text-align:center;margin:0 auto 24px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:800;color:#c2410c;letter-spacing:1px;text-transform:uppercase;">Your Coupon Code</p>
      <p style="margin:0 0 8px;font-size:30px;font-weight:900;color:#c2410c;letter-spacing:3px;font-family:monospace;">${couponCode}</p>
      <p style="margin:0;font-size:13px;font-weight:700;color:#9a3412;">5% OFF • Min. Bill ₹${minBill}</p>
      <p style="margin:6px 0 0;font-size:12px;color:#dc2626;font-weight:700;">Valid Until: ${expiry} (10 days remaining)</p>
    </div>
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin-bottom:24px;font-size:13px;line-height:1.7;color:#334155;">
      <strong style="color:#0f172a;">Popular Homemade Items You Can Order Today:</strong><br>
      • <strong>Traditional Snacks:</strong> Crunchy Sakinalu, Murukulu, Hot Mixture, Chegodilu<br>
      • <strong>Homemade Pickles:</strong> Authentic Chicken Pickle &amp; Mutton Pickle<br>
      • <strong>Pure Ghee Sweets:</strong> Potharekulu, Sunnundallu, Laddu, Gujiya<br>
      • <strong>Scheduled 2–3 Days Delivery:</strong> Hayathnagar ➔ LB Nagar ➔ Chaitanyapuri ➔ Dilsukhnagar ➔ Ibrahimpatnam
    </div>
    <div style="text-align:center;margin-bottom:20px;">
      <a href="https://pjrswagrooha.in" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;font-size:15px;font-weight:800;padding:14px 32px;border-radius:50px;">Order Now &amp; Apply Coupon</a>
    </div>
  </div>
  <div style="background:#f1f5f9;padding:16px 24px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">
    <p style="margin:0 0 4px;font-weight:700;color:#334155;">PJR Swagruha Foods Team</p>
    <p style="margin:0;">📞 Phone: +91 8125154114 • ✉️ Email: vishwa81251@gmail.com</p>
  </div>
</div>
</body></html>`;

    const res = await dispatchEmail(
      [email],
      `⏳ Only 10 Days Left! Your 5% OFF coupon is waiting at PJR Swagruha Foods`,
      html,
      text
    );
    return res && res.success;
  } catch (err) {
    console.error(`❌ Failed sending 10-day coupon reminder to ${email}:`, err.message);
    return false;
  }
}

// ── Send 2-Day Urgent Coupon Expiry Reminder via Gmail / Resend ──
async function send2DayExpiryReminderEmail({ name, email, couponCode, discountValue, discountType, minOrderValue, expiresAt }) {
  try {
    const { dispatchEmail } = require('./emailService.cjs');
    const customerName = name || 'Valued Customer';
    const expiry = expiresAt
      ? new Date(expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
      : 'in 2 days';
    const minBill = minOrderValue || 200;

    const text = `URGENT: FINAL 48 HOURS!

Dear ${customerName},

Your 5% OFF reward coupon from PJR Swagruha Foods is expiring in just 2 DAYS on ${expiry}!

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🚨 COUPON EXPIRING SOON: ${couponCode}
💰 Discount: Flat 5% OFF on your entire order
🛒 Minimum Order Value: ₹${minBill}
⏰ Valid Until: ${expiry} (ONLY 2 DAYS REMAINING!)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Don't let your savings slip away! Order authentic homemade Telugu sweets, crunchy hot snacks, or homemade pickles today before this coupon expires.

Popular Homemade Items You Can Order Today:
* Traditional Snacks: Crunchy Sakinalu, Murukulu, Hot Mixture, Chegodilu
* Homemade Pickles: Authentic Chicken Pickle & Mutton Pickle
* Pure Ghee Sweets: Potharekulu, Sunnundallu, Laddu, Gujiya

How to Redeem in 30 Seconds:
1. Visit our website: https://pjrswagrooha.in
2. Add your favorite items to your cart (Min bill ₹${minBill})
3. Apply coupon code ${couponCode} in the cart
4. Fresh scheduled doorstep delivery in 2–3 days!

👉 Order Now Before It Expires: https://pjrswagrooha.in

Warm regards,
PJR Swagruha Foods Team
📞 Phone: +91 8125154114
✉️ Email: vishwa81251@gmail.com
📍 Route: Hayathnagar ➔ LB Nagar ➔ Chaitanyapuri ➔ Dilsukhnagar ➔ Ibrahimpatnam`;

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Final 48 Hours: Your Coupon Expires Soon - PJR Swagruha Foods</title></head>
<body style="margin:0;padding:20px;background:#fef2f2;font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;">
<div style="max-width:580px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #fecaca;box-shadow:0 4px 20px rgba(220,38,38,.1);">
  <div style="background:#7f1d1d;padding:28px 24px;text-align:center;">
    <span style="display:inline-block;background:#dc2626;color:#fff;font-size:11px;font-weight:900;padding:5px 16px;border-radius:20px;letter-spacing:1px;text-transform:uppercase;">🚨 FINAL 48 HOURS • URGENT</span>
    <h1 style="margin:10px 0 4px;font-size:26px;color:#fecaca;font-weight:900;">PJR Swagruha Foods</h1>
    <p style="margin:0;font-size:13px;color:#fca5a5;">Authentic Homemade Telangana Delicacies</p>
  </div>
  <div style="padding:28px 24px;">
    <h2 style="font-size:20px;font-weight:800;color:#0f172a;margin:0 0 12px;">Hi ${customerName},</h2>
    <p style="font-size:14px;line-height:1.6;color:#475569;margin:0 0 20px;">This is your final reminder that your <strong>5% OFF reward coupon</strong> will expire in just <strong>2 days</strong> on <strong style="color:#dc2626;">${expiry}</strong>. Don't let your savings expire!</p>
    <div style="background:#fef2f2;border:2px dashed #dc2626;border-radius:14px;padding:20px;text-align:center;margin:0 auto 24px;">
      <p style="margin:0 0 6px;font-size:11px;font-weight:800;color:#991b1b;letter-spacing:1px;text-transform:uppercase;">Your Expiring Coupon Code</p>
      <p style="margin:0 0 8px;font-size:32px;font-weight:900;color:#b91c1c;letter-spacing:3px;font-family:monospace;">${couponCode}</p>
      <p style="margin:0;font-size:13px;font-weight:700;color:#7f1d1d;">5% OFF • Min. Bill ₹${minBill}</p>
      <p style="margin:8px 0 0;font-size:13px;color:#dc2626;font-weight:800;background:#fee2e2;padding:4px 10px;border-radius:8px;display:inline-block;">⏰ Expires on: ${expiry} (Only 2 Days Left!)</p>
    </div>
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin-bottom:24px;font-size:13px;line-height:1.7;color:#334155;">
      <strong style="color:#0f172a;">Fresh Homemade Delicacies Waiting For You:</strong><br>
      • <strong>Traditional Snacks:</strong> Crunchy Sakinalu, Murukulu, Hot Mixture, Chegodilu<br>
      • <strong>Homemade Pickles:</strong> Authentic Chicken Pickle &amp; Mutton Pickle<br>
      • <strong>Pure Ghee Sweets:</strong> Potharekulu, Sunnundallu, Laddu, Gujiya<br>
      • <strong>Scheduled 2–3 Days Delivery:</strong> Hayathnagar ➔ LB Nagar ➔ Chaitanyapuri ➔ Dilsukhnagar ➔ Ibrahimpatnam
    </div>
    <div style="text-align:center;margin-bottom:20px;">
      <a href="https://pjrswagrooha.in" style="display:inline-block;background:#dc2626;color:#fff;text-decoration:none;font-size:15px;font-weight:800;padding:14px 34px;border-radius:50px;box-shadow:0 4px 14px rgba(220,38,38,.4);">Use Coupon Before It Expires ➔</a>
    </div>
  </div>
  <div style="background:#f1f5f9;padding:16px 24px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">
    <p style="margin:0 0 4px;font-weight:700;color:#334155;">PJR Swagruha Foods Team</p>
    <p style="margin:0;">📞 Phone: +91 8125154114 • ✉️ Email: vishwa81251@gmail.com</p>
  </div>
</div>
</body></html>`;

    const res = await dispatchEmail(
      [email],
      `🚨 Final 48 Hours! Your 5% OFF coupon expires in 2 days - PJR Swagruha Foods`,
      html,
      text
    );
    return res && res.success;
  } catch (err) {
    console.error(`❌ Failed sending 2-day coupon reminder to ${email}:`, err.message);
    return false;
  }
}

// ── Automated Coupon Expiry Check & Reminder Job (10-Day & 2-Day Fully Automated) ──
async function checkAndSendCouponReminders() {
  try {
    console.log('🔍 Checking for coupons expiring in 10 days and 2 days...');
    const now = new Date();
    let pendingCoupons = [];

    if (isMongoConnected) {
      pendingCoupons = await Coupon.find({
        isActive: true,
        isUsed: false,
        $or: [
          { reminder10DaysSent: { $ne: true } },
          { reminder2DaysSent: { $ne: true } }
        ],
        expiresAt: { $exists: true, $ne: null }
      });
    } else {
      pendingCoupons = coupons.filter(c => c.isActive && !c.isUsed && (!c.reminder10DaysSent || !c.reminder2DaysSent) && c.expiresAt);
    }

    let sent10Day = 0;
    let sent2Day = 0;

    for (const c of pendingCoupons) {
      const expDate = new Date(c.expiresAt);
      const diffMs = expDate.getTime() - now.getTime();
      const diffDays = diffMs / (1000 * 60 * 60 * 24);

      if (diffDays <= 0) continue; // Already expired

      let recipientEmail = (c.createdForEmail || '').trim();
      let recipientName = (c.createdForName || '').trim();

      // If email is missing on coupon, look up customer from the associated order
      if (!recipientEmail && c.createdForOrderId) {
        try {
          const ord = isMongoConnected
            ? await Order.findOne({ orderId: c.createdForOrderId }).lean()
            : orders.find(o => o.orderId === c.createdForOrderId);
          if (ord?.customer?.email) {
            recipientEmail = ord.customer.email.trim();
            recipientName = recipientName || ord.customer.name || '';
          }
        } catch (e) { }
      }

      if (!recipientEmail) continue;

      // 1) 10-Day Reminder: sent when between 2.5 and 10.5 days remaining
      if (diffDays > 2.5 && diffDays <= 10.5 && !c.reminder10DaysSent) {
        const sent = await send10DayExpiryReminderEmail({
          name: recipientName,
          email: recipientEmail,
          couponCode: c.code,
          discountValue: c.discountValue,
          discountType: c.discountType,
          minOrderValue: c.minOrderValue,
          expiresAt: c.expiresAt,
        });

        if (sent) {
          sent10Day++;
          if (isMongoConnected) {
            await Coupon.updateOne(
              { _id: c._id },
              { $set: { reminder10DaysSent: true, reminder10DaysSentAt: new Date() } }
            );
          } else {
            c.reminder10DaysSent = true;
            c.reminder10DaysSentAt = new Date();
          }
        }
      }

      // 2) 2-Day Urgent Final Reminder: sent when between 0 and 2.5 days remaining
      if (diffDays > 0 && diffDays <= 2.5 && !c.reminder2DaysSent) {
        const sent = await send2DayExpiryReminderEmail({
          name: recipientName,
          email: recipientEmail,
          couponCode: c.code,
          discountValue: c.discountValue,
          discountType: c.discountType,
          minOrderValue: c.minOrderValue,
          expiresAt: c.expiresAt,
        });

        if (sent) {
          sent2Day++;
          if (isMongoConnected) {
            await Coupon.updateOne(
              { _id: c._id },
              { $set: { reminder2DaysSent: true, reminder2DaysSentAt: new Date() } }
            );
          } else {
            c.reminder2DaysSent = true;
            c.reminder2DaysSentAt = new Date();
          }
        }
      }
    }

    const totalSent = sent10Day + sent2Day;
    console.log(`✅ Automated coupon reminders complete. Sent: ${sent10Day} (10-day) + ${sent2Day} (2-day) = ${totalSent} total.`);
    return { sent10Day, sent2Day, totalSent };
  } catch (err) {
    console.error('❌ Error during coupon reminder check:', err.message);
    return { sent10Day: 0, sent2Day: 0, totalSent: 0 };
  }
}

// ── Multi-tier Automatic Trigger (Runs completely in background, 100% automated) ──
let lastCouponCheckTime = 0;
const COUPON_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // Auto-check every 6 hours

async function autoTriggerCouponCheck() {
  const now = Date.now();
  if (now - lastCouponCheckTime < COUPON_CHECK_INTERVAL_MS) {
    return;
  }
  lastCouponCheckTime = now;
  try {
    await checkAndSendCouponReminders();
  } catch (e) {
    console.error('Auto coupon check error:', e.message);
  }
}

const dns = require('dns');
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (e) { }

// Helper: returns true if a coupon can be used unlimited times
function isUnlimitedCoupon(coupon) {
  if (!coupon) return false;
  const code = String(coupon.code || '').trim().toUpperCase();
  return coupon.isSingleUse === false || code === 'MEGHANAPJR';
}

if (mongoUri) {
  mongoose.connection.on('connected', () => { isMongoConnected = true; });
  mongoose.connection.on('reconnected', () => {
    isMongoConnected = true;
    console.log('🔄 MongoDB Database reconnected');
  });
  mongoose.connection.on('disconnected', () => {
    isMongoConnected = false;
    console.warn('⚠️ MongoDB Database disconnected');
  });

  mongoose.connect(mongoUri)
    .then(() => {
      isMongoConnected = true;
      console.log('✅ MongoDB Database connected and orders collection ready');
      // Ensure default WELCOME10 1-time coupon exists in DB
      Coupon.findOneAndUpdate(
        { code: 'WELCOME10' },
        {
          $setOnInsert: {
            code: 'WELCOME10',
            discountType: 'percent',
            discountValue: 5,
            minOrderValue: 200,
            isActive: true,
            isUsed: false,
            isSingleUse: true,
            createdAt: new Date(),
          }
        },
        { upsert: true, new: true }
      ).catch(e => console.warn('WELCOME10 seed notice:', e.message));

      // Ensure MEGHANAPJR is configured as an unlimited reusable coupon
      Coupon.updateOne(
        { code: 'MEGHANAPJR' },
        { $set: { isSingleUse: false, isUsed: false } }
      ).catch(e => console.warn('MEGHANAPJR update notice:', e.message));
    })
    .catch((err) => {
      console.error('❌ MongoDB connection error:', err.message);
    });
} else {
  console.log('ℹ️ MONGODB_URI not detected. Falling back to in-memory order store.');
}

// ── Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'PJR Swagrooha Foods API is running successfully',
    database: isMongoConnected ? 'MongoDB Connected' : 'In-Memory Mode'
  });
});

// ── Track & Client Route Redirects
// When users click tracking links sent via WhatsApp or emails, redirect them to the live frontend
app.get('/track', (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://pjrswagrooha.in';
  const queryStr = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const targetUrl = `${frontendUrl}/track${queryStr}`;
  res.setHeader('Location', targetUrl);
  return res.status(302).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0; url=${targetUrl}">
  <title>Redirecting to Order Tracking - PJR Swagruha Foods</title>
</head>
<body style="font-family: sans-serif; text-align: center; padding: 40px; background: #FFFBF5;">
  <p style="font-size: 16px; color: #333;">Redirecting to live order tracking...</p>
  <p><a href="${targetUrl}" style="color: #EA580C; font-weight: bold;">Click here if you are not redirected automatically</a></p>
  <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
</body>
</html>`);
});

app.get('/admin', (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://pjrswagrooha.in';
  const queryStr = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const delimiter = queryStr ? '&' : '?';
  const targetUrl = `${frontendUrl}${queryStr}${delimiter}admin=true`;
  res.setHeader('Location', targetUrl);
  return res.status(302).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0; url=${targetUrl}">
  <title>Redirecting to Admin Dashboard - PJR Swagruha Foods</title>
</head>
<body style="font-family: sans-serif; text-align: center; padding: 40px; background: #FFFBF5;">
  <p style="font-size: 16px; color: #333;">Redirecting to Admin Dashboard...</p>
  <p><a href="${targetUrl}" style="color: #EA580C; font-weight: bold;">Click here if you are not redirected automatically</a></p>
  <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
</body>
</html>`);
});

// ── Admin credentials (from env)
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'vishwa81251@gmail.com';
const ADMIN_PASS = process.env.ADMIN_PASS || '8121347549';

// ── POST /api/admin/login — Secure admin authentication
app.post('/api/admin/login', (req, res) => {
  const { email, pass } = req.body;
  const inputEmail = (email || '').trim().toLowerCase();
  if (
    inputEmail &&
    inputEmail === ADMIN_EMAIL.trim().toLowerCase() &&
    pass === ADMIN_PASS
  ) {
    const token = 'jwt_owner_session_' + Date.now();
    return res.json({ success: true, token, email: ADMIN_EMAIL });
  }
  return res.status(401).json({ success: false, message: 'Invalid credentials' });
});

// ── Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'PJR Swagrooha Foods API',
    db: isMongoConnected ? 'mongodb' : 'in-memory',
    emailConfigured: !!(process.env.GMAIL_USER || process.env.SMTP_USER)
  });
});

// ── Test Email Endpoint
app.get('/api/test-email', async (req, res) => {
  const targetEmail = req.query.to;

  // Require the ?to= parameter — never default to owner email
  if (!targetEmail || !targetEmail.includes('@')) {
    return res.status(400).json({
      error: 'Missing or invalid ?to= query parameter. Provide the customer email to test. Example: /api/test-email?to=customer@gmail.com'
    });
  }

  const testOrder = {
    orderId: 'TEST-101',
    customer: { name: 'Test Customer', phone: '8125154114', email: targetEmail, address: 'Test Address, Hyderabad' },
    area: { name: 'Hyderabad' },
    items: [{ name: 'Mutton Pickle (250g)', quantity: 1, unitPrice: 450 }],
    subtotal: 450,
    deliveryCharge: 50,
    totalAmount: 500,
    utrNumber: '123456789012',
    deliveryDate: { dayOfWeekName: 'Saturday', formattedDate: 'Upcoming Saturday' }
  };

  const result = await sendCustomerEmailReceipt(testOrder);
  return res.json({
    recipient: targetEmail,
    gmailUserDetected: !!(process.env.GMAIL_USER || process.env.SMTP_USER),
    gmailPassDetected: !!(process.env.GMAIL_PASS || process.env.SMTP_PASS),
    result: result
  });
});

// ── GET /api/test-whatsapp — Test WhatsApp alert to owner phone
app.get('/api/test-whatsapp', async (req, res) => {
  const testOrder = {
    orderId: 'TEST-' + Math.floor(100000 + Math.random() * 900000),
    customer: { name: 'PJR Swagruha Foods Owner', phone: '8125154114', email: 'vishwa81251@gmail.com', address: 'Hayathnagar, Hyderabad' },
    area: { name: 'Hayathnagar' },
    items: [{ product: { name: 'Mutton Pickle (250g)' }, selectedWeightLabel: '250g', quantity: 1, unitPrice: 450 }],
    subtotal: 450,
    deliveryCharge: 0,
    totalAmount: 450,
    utrNumber: 'VERIFIED_TEST_123',
    deliveryDate: { dayOfWeek: 'Saturday', formattedDate: 'Upcoming Weekend' }
  };

  const result = await sendWhatsAppNotification(testOrder);
  return res.json({
    phone: process.env.CALLMEBOT_PHONE || '918125154114',
    callmebotKeyConfigured: !!process.env.CALLMEBOT_APIKEY,
    result: result
  });
});

// ── DELETE /api/orders/all — Admin clears ALL orders (fresh start)
// Requires the admin token in the Authorization header for security.
app.delete('/api/orders/all', async (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace('Bearer ', '').trim();

  // Only allow if token starts with 'jwt_owner_session_' (set at login)
  if (!token.startsWith('jwt_owner_session_')) {
    return res.status(403).json({ error: 'Forbidden. Admin authentication required.' });
  }

  let mongoDeleted = 0;
  let memoryDeleted = 0;

  // Clear MongoDB
  if (isMongoConnected) {
    try {
      const existingAll = await Order.find({}, { orderId: 1, utrNumber: 1, razorpayOrderId: 1 }).lean();
      if (existingAll.length > 0) {
        await DeletedOrder.insertMany(existingAll.map(o => ({
          orderId: o.orderId,
          utrNumber: o.utrNumber,
          razorpayOrderId: o.razorpayOrderId,
          deletedAt: new Date(),
        }))).catch(() => {});
      }
      const result = await Order.deleteMany({});
      mongoDeleted = result.deletedCount;
    } catch (e) {
      console.error('Error clearing MongoDB orders:', e.message);
      return res.status(500).json({ error: 'Failed to clear MongoDB orders: ' + e.message });
    }
  }

  // Clear in-memory store
  orders.forEach(o => deletedOrderRefs.push({ orderId: o.orderId, utrNumber: o.utrNumber, razorpayOrderId: o.razorpayOrderId }));
  memoryDeleted = orders.length;
  orders = [];

  console.log(`🗑️  Admin cleared all orders. MongoDB: ${mongoDeleted} deleted, In-memory: ${memoryDeleted} deleted.`);
  return res.json({
    success: true,
    message: `All orders cleared successfully. Fresh start! 🚀`,
    mongoDeleted,
    memoryDeleted,
  });
});

// ── Fallback in-memory orders store
let orders = [];

// Helper function to check if UTR was already used for another order
async function isUtrDuplicate(utr, currentOrderId) {
  if (!utr) return false;
  const cleanUtr = utr.trim().toLowerCase();
  const utrPattern = /^\d{12,22}$/;
  if (!utrPattern.test(cleanUtr)) return false;

  // Check MongoDB DB if active
  if (isMongoConnected) {
    try {
      const match = await Order.findOne({
        utrNumber: { $regex: new RegExp(`^${cleanUtr}$`, 'i') },
        orderId: { $ne: currentOrderId }
      }).lean();
      if (match) {
        return true;
      }
    } catch (e) {
      console.error('Error checking duplicate UTR in MongoDB:', e);
    }
  }

  // Check in-memory store
  return orders.some(
    o => o.utrNumber &&
      o.utrNumber.trim().toLowerCase() === cleanUtr &&
      o.orderId !== currentOrderId
  );
}

// Helper function to insert/update order in MongoDB & Memory
async function persistOrder(order) {
  const phone = order.customer && order.customer.phone ? order.customer.phone.trim().toLowerCase() : '';
  const orderToSave = {
    ...order,
    phone: phone || order.phone || '',
    utrNumber: order.utrNumber || 'DIRECT_UPI_PAYMENT',
    status: order.status || 'PLACED',
    paymentStatus: order.paymentStatus || 'PAID_VIA_UPI',
    createdAt: order.createdAt || new Date()
  };

  if (isMongoConnected) {
    try {
      await Order.findOneAndUpdate(
        { orderId: order.orderId },
        { $set: orderToSave },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      console.log(`✅ Order ${order.orderId} saved to MongoDB`);
    } catch (e) {
      console.error('Error saving order to MongoDB:', e);
    }
  }

  orders = orders.filter(o => o.orderId !== order.orderId);
  orders.unshift(orderToSave);
}


// ── Razorpay credentials
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

// Mutex map to avoid duplicate concurrent order finalization (handler vs webhook vs auto-sync)
const inFlightFinalizations = new Map();

// Helper: find already-saved order by orderId, razorpayPaymentId, or razorpayOrderId
async function findExistingOrder({ orderId, razorpayOrderId, razorpayPaymentId }) {
  const orClauses = [];
  if (orderId) orClauses.push({ orderId });
  if (razorpayPaymentId) {
    orClauses.push({ utrNumber: razorpayPaymentId });
    orClauses.push({ razorpayPaymentId });
  }
  if (razorpayOrderId) orClauses.push({ razorpayOrderId });
  if (orClauses.length === 0) return null;

  if (isMongoConnected) {
    try {
      const found = await Order.findOne({ $or: orClauses }).lean();
      if (found) return found;
    } catch (e) {
      console.error('Error checking existing order in MongoDB:', e.message);
    }
  }
  return orders.find(o =>
    (orderId && o.orderId === orderId) ||
    (razorpayPaymentId && (o.utrNumber === razorpayPaymentId || o.razorpayPaymentId === razorpayPaymentId)) ||
    (razorpayOrderId && o.razorpayOrderId === razorpayOrderId)
  ) || null;
}

// Helper: check if an order/payment was intentionally deleted by admin
async function isOrderDeletedByAdmin({ orderId, razorpayPaymentId, razorpayOrderId }) {
  const orClauses = [];
  if (orderId) orClauses.push({ orderId });
  if (razorpayPaymentId) orClauses.push({ utrNumber: razorpayPaymentId });
  if (razorpayOrderId) orClauses.push({ razorpayOrderId });
  if (orClauses.length === 0) return false;

  if (isMongoConnected) {
    try {
      const deleted = await DeletedOrder.findOne({ $or: orClauses }).lean();
      if (deleted) return true;
    } catch (e) { }
  }
  return deletedOrderRefs.some(d =>
    (orderId && d.orderId === orderId) ||
    (razorpayPaymentId && d.utrNumber === razorpayPaymentId) ||
    (razorpayOrderId && d.razorpayOrderId === razorpayOrderId)
  );
}

// Helper: save pending checkout payload before Razorpay Checkout opens
async function savePendingOrder({ orderId, razorpayOrderId, orderData }) {
  if (!orderId && !razorpayOrderId) return;
  const doc = {
    orderId: orderId || ('PJR-' + Date.now()),
    razorpayOrderId,
    orderData,
    finalized: false,
    createdAt: new Date(),
  };
  if (isMongoConnected) {
    try {
      const query = razorpayOrderId ? { razorpayOrderId } : { orderId: doc.orderId };
      await PendingOrder.findOneAndUpdate(query, { $set: doc }, { upsert: true, new: true });
    } catch (e) {
      console.error('Error saving PendingOrder to MongoDB:', e.message);
    }
  }
  pendingOrders = pendingOrders.filter(p =>
    p.orderId !== doc.orderId && (!razorpayOrderId || p.razorpayOrderId !== razorpayOrderId)
  );
  pendingOrders.unshift(doc);
  if (pendingOrders.length > 200) pendingOrders = pendingOrders.slice(0, 200);
}

// Helper: retrieve PendingOrder by razorpayOrderId or orderId
async function findPendingOrder({ orderId, razorpayOrderId }) {
  const orClauses = [];
  if (razorpayOrderId) orClauses.push({ razorpayOrderId });
  if (orderId) orClauses.push({ orderId });
  if (orClauses.length === 0) return null;

  if (isMongoConnected) {
    try {
      const found = await PendingOrder.findOne({ $or: orClauses }).lean();
      if (found) return found;
    } catch (e) { }
  }
  return pendingOrders.find(p =>
    (razorpayOrderId && p.razorpayOrderId === razorpayOrderId) ||
    (orderId && p.orderId === orderId)
  ) || null;
}

// Helper: idempotently finalize a paid order (persists to DB, updates coupon, sends WhatsApp & Email ONCE)
async function finalizePaidOrder({
  orderData,
  orderId,
  razorpayOrderId,
  razorpayPaymentId,
  paymentMethod,
  createdAt,
  skipNotifications = false,
}) {
  const lockKey = razorpayPaymentId || razorpayOrderId || orderId;
  if (lockKey && inFlightFinalizations.has(lockKey)) {
    return inFlightFinalizations.get(lockKey);
  }

  const runPromise = (async () => {
    const existing = await findExistingOrder({ orderId, razorpayOrderId, razorpayPaymentId });
    if (existing) {
      return {
        alreadyExists: true,
        order: existing,
        rewardCouponCode: existing.rewardCouponCode || null,
        notificationResults: null,
      };
    }

    let baseOrder = orderData && typeof orderData === 'object' ? { ...orderData } : null;
    if (!baseOrder || !baseOrder.items || baseOrder.items.length === 0) {
      const pending = await findPendingOrder({ orderId, razorpayOrderId });
      if (pending && pending.orderData) {
        baseOrder = { ...pending.orderData, ...(baseOrder || {}) };
      }
    }

    const resolvedOrderId = baseOrder?.orderId || orderId || ('PJR-' + Math.floor(100000 + Math.random() * 900000));

    const finalOrder = {
      ...(baseOrder || {}),
      orderId: resolvedOrderId,
      status: baseOrder?.status || 'PLACED',
      paymentStatus: baseOrder?.paymentStatus || 'VERIFIED_PAID',
      paymentMethod: paymentMethod || baseOrder?.paymentMethod || 'Razorpay (UPI/Card/NetBanking)',
      utrNumber: razorpayPaymentId || baseOrder?.utrNumber || 'DIRECT_UPI_PAYMENT',
      razorpayOrderId: razorpayOrderId || baseOrder?.razorpayOrderId,
      razorpayPaymentId: razorpayPaymentId || baseOrder?.razorpayPaymentId,
      createdAt: createdAt || baseOrder?.createdAt || new Date().toISOString(),
    };

    await persistOrder(finalOrder);

    // Mark PendingOrder as finalized
    if (isMongoConnected && (razorpayOrderId || resolvedOrderId)) {
      try {
        const pQuery = razorpayOrderId ? { razorpayOrderId } : { orderId: resolvedOrderId };
        await PendingOrder.updateOne(pQuery, {
          $set: { finalized: true, finalizedAt: new Date(), razorpayPaymentId: razorpayPaymentId || undefined }
        });
      } catch (e) { }
    }
    pendingOrders = pendingOrders.map(p =>
      (p.orderId === resolvedOrderId || (razorpayOrderId && p.razorpayOrderId === razorpayOrderId))
        ? { ...p, finalized: true }
        : p
    );

    // Handle applied coupon usage (single-use coupons marked used; unlimited coupons remain reusable)
    if (finalOrder.couponCode) {
      const cleanCode = finalOrder.couponCode.trim().toUpperCase();
      if (isMongoConnected) {
        try {
          const existingCoupon = await Coupon.findOne({ code: cleanCode }).lean();
          if (isUnlimitedCoupon(existingCoupon || { code: cleanCode })) {
            await Coupon.findOneAndUpdate(
              { code: cleanCode },
              {
                $set: { isUsed: false, isSingleUse: false, lastUsedAt: new Date(), lastUsedInOrderId: finalOrder.orderId },
                $inc: { usageCount: 1 },
              }
            );
            console.log(`♾️ Unlimited coupon ${cleanCode} applied for order ${finalOrder.orderId} (kept active)`);
          } else {
            await Coupon.findOneAndUpdate(
              { code: cleanCode },
              { $set: { isUsed: true, usedInOrderId: finalOrder.orderId, usedAt: new Date() } }
            );
            console.log(`✅ Coupon ${cleanCode} marked as used for order ${finalOrder.orderId}`);
          }
        } catch (e) {
          console.error('❌ Failed to update coupon usage:', e.message);
        }
      } else {
        const c = coupons.find(c => c.code === cleanCode);
        if (c) {
          if (isUnlimitedCoupon(c)) {
            c.isUsed = false;
            c.isSingleUse = false;
            c.usageCount = (c.usageCount || 0) + 1;
            c.lastUsedAt = new Date();
            c.lastUsedInOrderId = finalOrder.orderId;
          } else {
            c.isUsed = true; c.usedInOrderId = finalOrder.orderId; c.usedAt = new Date();
          }
        }
      }
    }

    // Generate a 5% coupon for the customer's next order (with duplicate guard)
    let nextOrderCoupon = null;
    if (isMongoConnected) {
      try {
        nextOrderCoupon = await Coupon.findOne({ createdForOrderId: finalOrder.orderId }).lean();
      } catch (e) { }
    } else {
      nextOrderCoupon = coupons.find(c => c.createdForOrderId === finalOrder.orderId) || null;
    }
    if (!nextOrderCoupon) {
      nextOrderCoupon = await generateNewOrderCoupon(finalOrder);
    }
    if (nextOrderCoupon) {
      finalOrder.rewardCouponCode = nextOrderCoupon.code;
    }

    let notificationResults = null;
    if (!skipNotifications) {
      const [ownerWhatsappResult, customerWhatsappResult, emailResult] = await Promise.allSettled([
        sendWhatsAppNotification(finalOrder),
        sendCustomerWhatsAppReceipt(finalOrder),
        sendCustomerEmailReceipt(finalOrder),
      ]);

      const emailVal = emailResult.value || { success: false, message: emailResult.reason?.message };
      const customerWaVal = customerWhatsappResult.value || { success: false, message: customerWhatsappResult.reason?.message };
      finalOrder.placedEmailSent = !!emailVal?.success;
      finalOrder.placedEmailStatus = emailVal?.success ? 'SENT' : 'FAILED';
      finalOrder.placedEmailSentAt = emailVal?.success ? new Date().toISOString() : null;
      finalOrder.placedEmailError = emailVal?.success ? null : (emailVal?.error || emailVal?.message || null);
      finalOrder.customerWhatsappSent = !!customerWaVal?.success;
      finalOrder.customerWhatsappStatus = customerWaVal?.success ? 'SENT' : 'FAILED';

      notificationResults = {
        ownerWhatsapp: ownerWhatsappResult.value || ownerWhatsappResult.reason?.message,
        customerWhatsapp: customerWaVal,
        email: emailVal,
      };
    }

    // Update persisted order with rewardCouponCode & email delivery status
    await persistOrder(finalOrder);

    return {
      alreadyExists: false,
      order: finalOrder,
      rewardCouponCode: nextOrderCoupon ? nextOrderCoupon.code : null,
      notificationResults,
    };
  })();

  if (lockKey) inFlightFinalizations.set(lockKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (lockKey) inFlightFinalizations.delete(lockKey);
  }
}

// Helper: build fallback order payload when only Razorpay payment/order objects exist
function buildFallbackOrderFromRazorpay(payment, rzpOrder) {
  const notes = { ...(rzpOrder?.notes || {}), ...(payment?.notes || {}) };
  const resolvedOrderId = rzpOrder?.receipt || notes.order_id || ('PJR-' + payment.id.slice(-6).toUpperCase());
  const amountRs = Math.round(Number(payment.amount || 0) / 100);
  const rawContact = (payment.contact || notes.phone || '').toString().replace(/^\+?91/, '').trim();
  const createdIso = payment.created_at ? new Date(payment.created_at * 1000).toISOString() : new Date().toISOString();

  return {
    orderId: resolvedOrderId,
    customer: {
      name: notes.customer_name || 'Razorpay Customer',
      phone: rawContact || 'Check Razorpay Dashboard',
      email: (payment.email || notes.email || '').trim(),
      areaId: notes.area_id || 'synced',
      address: notes.address || 'Check Razorpay / Call Customer for Delivery Address',
    },
    area: {
      id: notes.area_id || 'synced',
      name: notes.area_name || 'Synced from Razorpay',
      tier: 'Far',
      charge: 0,
      estimatedDeliveryText: 'Scheduled Delivery • 2–3 Days',
    },
    items: [
      {
        cartItemId: 'razorpay-recovered-' + payment.id,
        product: {
          id: 'razorpay-recovered',
          name: `Paid via Razorpay (${payment.method ? payment.method.toUpperCase() : 'Online'}) — Check Razorpay / Customer`,
          category: 'Sweet',
        },
        selectedWeightLabel: 'Auto-Recovered Order',
        unitPrice: amountRs,
        quantity: 1,
      },
    ],
    subtotal: amountRs,
    deliveryCharge: 0,
    couponDiscount: 0,
    totalAmount: amountRs,
    deliveryDate: {
      dayOfWeekName: 'Scheduled',
      formattedDate: 'Next Available Delivery (2–3 Days)',
    },
    status: 'PLACED',
    paymentStatus: 'VERIFIED_PAID',
    paymentMethod: `Razorpay (${payment.method ? payment.method.toUpperCase() : 'UPI/Card/NetBanking'})`,
    utrNumber: payment.id,
    razorpayOrderId: payment.order_id,
    razorpayPaymentId: payment.id,
    recoveredFromRazorpay: true,
    createdAt: createdIso,
  };
}

// Helper: auto-reconcile any captured Razorpay payments that missed the browser callback
let lastRazorpaySyncAt = 0;
let isRazorpaySyncRunning = false;

async function syncMissingRazorpayPayments({ force = false, lookbackDays = 7 } = {}) {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) return { synced: 0, checked: 0 };
  const nowMs = Date.now();
  if (!force && (isRazorpaySyncRunning || (nowMs - lastRazorpaySyncAt < 45 * 1000))) {
    return { synced: 0, checked: 0, skipped: true };
  }

  isRazorpaySyncRunning = true;
  lastRazorpaySyncAt = nowMs;

  try {
    const razorpay = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
    let synced = 0;

    // 1. Check any unfinalized PendingOrders from the last 48h directly
    const twoDaysAgo = new Date(nowMs - 48 * 60 * 60 * 1000);
    let recentPending = [];
    if (isMongoConnected) {
      recentPending = await PendingOrder.find({
        finalized: { $ne: true },
        razorpayOrderId: { $exists: true, $ne: null },
        createdAt: { $gte: twoDaysAgo },
      }).limit(25).lean().catch(() => []);
    } else {
      recentPending = pendingOrders.filter(p => !p.finalized && p.razorpayOrderId && new Date(p.createdAt) >= twoDaysAgo);
    }

    for (const pending of recentPending) {
      const existing = await findExistingOrder({
        orderId: pending.orderId,
        razorpayOrderId: pending.razorpayOrderId,
      });
      if (existing) {
        if (isMongoConnected && pending._id) {
          await PendingOrder.updateOne({ _id: pending._id }, { $set: { finalized: true } }).catch(() => {});
        }
        continue;
      }
      try {
        const payResp = await razorpay.orders.fetchPayments(pending.razorpayOrderId);
        const cap = Array.isArray(payResp?.items) ? payResp.items.find(it => it.status === 'captured') : null;
        if (cap) {
          const wasDeleted = await isOrderDeletedByAdmin({
            orderId: pending.orderId,
            razorpayPaymentId: cap.id,
            razorpayOrderId: pending.razorpayOrderId,
          });
          if (!wasDeleted) {
            const res = await finalizePaidOrder({
              orderData: pending.orderData,
              orderId: pending.orderId,
              razorpayOrderId: pending.razorpayOrderId,
              razorpayPaymentId: cap.id,
              paymentMethod: `Razorpay (${cap.method ? cap.method.toUpperCase() : 'UPI/Card/NetBanking'})`,
              createdAt: cap.created_at ? new Date(cap.created_at * 1000).toISOString() : undefined,
            });
            if (res && !res.alreadyExists) {
              synced++;
              console.log(`🔄 Recovered unfinalized PendingOrder ${pending.orderId} (${cap.id})`);
            }
          }
        }
      } catch (e) { }
    }

    // 2. Also scan recent captured Razorpay payments in case no PendingOrder existed
    const sinceUnix = Math.floor((nowMs - lookbackDays * 24 * 60 * 60 * 1000) / 1000);
    const listResp = await razorpay.payments.all({ count: 50, from: sinceUnix });
    const payments = Array.isArray(listResp?.items) ? listResp.items : [];

    for (const p of payments) {
      if (!p || p.status !== 'captured') continue;

      const existing = await findExistingOrder({
        orderId: p.notes?.order_id,
        razorpayOrderId: p.order_id,
        razorpayPaymentId: p.id,
      });
      if (existing) continue;

      let rzpOrder = null;
      let pending = await findPendingOrder({ orderId: p.notes?.order_id, razorpayOrderId: p.order_id });
      if (!pending && p.order_id) {
        try {
          rzpOrder = await razorpay.orders.fetch(p.order_id);
          if (rzpOrder?.receipt) {
            const byReceiptExisting = await findExistingOrder({ orderId: rzpOrder.receipt });
            if (byReceiptExisting) continue;
            pending = await findPendingOrder({ orderId: rzpOrder.receipt, razorpayOrderId: p.order_id });
          }
        } catch (e) { }
      }

      const candidateOrderId = pending?.orderId || rzpOrder?.receipt || p.notes?.order_id;
      const wasDeleted = await isOrderDeletedByAdmin({
        orderId: candidateOrderId,
        razorpayPaymentId: p.id,
        razorpayOrderId: p.order_id,
      });
      if (wasDeleted) continue;

      const orderPayload = pending?.orderData || buildFallbackOrderFromRazorpay(p, rzpOrder);
      const ageHours = (nowMs / 1000 - (p.created_at || nowMs / 1000)) / 3600;
      const shouldNotify = ageHours <= 48; // Notify automatically for payments within last 48h

      const res = await finalizePaidOrder({
        orderData: orderPayload,
        orderId: candidateOrderId,
        razorpayOrderId: p.order_id,
        razorpayPaymentId: p.id,
        paymentMethod: `Razorpay (${p.method ? p.method.toUpperCase() : 'UPI/Card/NetBanking'})`,
        createdAt: p.created_at ? new Date(p.created_at * 1000).toISOString() : undefined,
        skipNotifications: !shouldNotify,
      });

      if (res && !res.alreadyExists) {
        synced++;
        console.log(`🔄 Auto-synced missing Razorpay payment ${p.id} -> Order #${res.order.orderId}`);
      }
    }

    return { synced, checked: payments.length };
  } catch (e) {
    console.warn('⚠️ Razorpay auto-sync notice:', e.message);
    return { synced: 0, checked: 0, error: e.message };
  } finally {
    isRazorpaySyncRunning = false;
  }
}

// ── POST /api/create-razorpay-order ── create order server-side & persist PendingOrder draft
app.post('/api/create-razorpay-order', async (req, res) => {
  try {
    const { amount, orderId, orderData } = req.body;
    if (!amount || isNaN(Number(amount)) || Number(amount) < 1) {
      return res.status(400).json({ success: false, message: 'Invalid amount.' });
    }
    const resolvedOrderId = orderId || ('PJR-' + Math.floor(100000 + Math.random() * 900000));
    const customer = orderData?.customer || {};
    const area = orderData?.area || {};

    const razorpay = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
    const order = await razorpay.orders.create({
      amount: Math.round(Number(amount) * 100), // paise
      currency: 'INR',
      receipt: resolvedOrderId,
      notes: {
        business: 'PJR Swagruha Foods',
        order_id: String(resolvedOrderId).slice(0, 240),
        customer_name: String(customer.name || '').slice(0, 240),
        phone: String(customer.phone || '').slice(0, 240),
        email: String(customer.email || '').slice(0, 240),
        area_id: String(area.id || customer.areaId || '').slice(0, 100),
        area_name: String(area.name || '').slice(0, 240),
        address: String(customer.address || '').slice(0, 240),
      },
    });

    if (orderData) {
      await savePendingOrder({
        orderId: resolvedOrderId,
        razorpayOrderId: order.id,
        orderData: { ...orderData, orderId: resolvedOrderId, razorpayOrderId: order.id },
      });
    }

    return res.json({ success: true, order, keyId: RAZORPAY_KEY_ID });
  } catch (e) {
    console.error('Razorpay create order error:', e);
    return res.status(500).json({ success: false, message: e.error?.description || e.message || 'Could not create payment order.' });
  }
});

// ── POST /api/verify-razorpay-payment ── verify signature & atomically finalize order server-side
app.post('/api/verify-razorpay-payment', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, orderId, orderData } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment fields.' });
    }
    const expected = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    if (expected !== razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Payment signature invalid. Possible fraud attempt.' });
    }

    // Immediately save & notify server-side if orderData or PendingOrder is available
    let orderSaved = false;
    let savedResult = null;
    const pending = await findPendingOrder({ orderId, razorpayOrderId: razorpay_order_id });
    if (orderData || pending?.orderData) {
      savedResult = await finalizePaidOrder({
        orderData: orderData || pending?.orderData,
        orderId: orderId || pending?.orderId,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        paymentMethod: 'Razorpay (UPI/Card/NetBanking)',
      });
      orderSaved = true;
    }

    return res.json({
      success: true,
      message: 'Payment verified successfully.',
      orderSaved,
      orderId: savedResult?.order?.orderId || orderId || pending?.orderId || null,
      rewardCouponCode: savedResult?.rewardCouponCode || null,
      order: savedResult?.order || null,
    });
  } catch (e) {
    console.error('Razorpay verify error:', e);
    return res.status(500).json({ success: false, message: 'Verification failed.' });
  }
});

// ── GET /api/razorpay-order-status/:razorpayOrderId ── checks if a pending Razorpay order was paid (handles mobile tab reload/switch)
app.get('/api/razorpay-order-status/:razorpayOrderId', async (req, res) => {
  try {
    const { razorpayOrderId } = req.params;
    if (!razorpayOrderId) return res.status(400).json({ paid: false, error: 'razorpayOrderId required' });

    const existing = await findExistingOrder({ razorpayOrderId });
    if (existing) {
      return res.json({ paid: true, order: existing, rewardCouponCode: existing.rewardCouponCode || null });
    }

    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      return res.json({ paid: false });
    }

    const razorpay = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
    const paymentsResp = await razorpay.orders.fetchPayments(razorpayOrderId);
    const items = Array.isArray(paymentsResp?.items) ? paymentsResp.items : [];
    const captured = items.find(p => p.status === 'captured');

    if (!captured) {
      return res.json({ paid: false });
    }

    const pending = await findPendingOrder({ razorpayOrderId });
    let rzpOrder = null;
    if (!pending) {
      try { rzpOrder = await razorpay.orders.fetch(razorpayOrderId); } catch (e) { }
    }
    const orderPayload = pending?.orderData || buildFallbackOrderFromRazorpay(captured, rzpOrder);

    const finalized = await finalizePaidOrder({
      orderData: orderPayload,
      orderId: pending?.orderId || orderPayload.orderId,
      razorpayOrderId,
      razorpayPaymentId: captured.id,
      paymentMethod: `Razorpay (${captured.method ? captured.method.toUpperCase() : 'UPI/Card/NetBanking'})`,
    });

    return res.json({
      paid: true,
      order: finalized.order,
      rewardCouponCode: finalized.rewardCouponCode || null,
    });
  } catch (e) {
    console.error('Error checking Razorpay order status:', e.message);
    return res.status(500).json({ paid: false, error: e.message });
  }
});

// ── POST /api/razorpay-webhook ── server-to-server Razorpay payment capture webhook
app.post('/api/razorpay-webhook', async (req, res) => {
  try {
    if (RAZORPAY_WEBHOOK_SECRET) {
      const signature = req.headers['x-razorpay-signature'];
      const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
      const expected = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
      if (!signature || signature !== expected) {
        console.warn('⚠️ Invalid Razorpay webhook signature');
        return res.status(400).json({ success: false, message: 'Invalid signature' });
      }
    }

    const event = req.body?.event;
    if (event === 'payment.captured' || event === 'order.paid') {
      const payment = req.body?.payload?.payment?.entity;
      const rzpOrder = req.body?.payload?.order?.entity || null;
      if (payment && payment.id) {
        const pending = await findPendingOrder({
          orderId: rzpOrder?.receipt || payment.notes?.order_id,
          razorpayOrderId: payment.order_id,
        });
        const orderPayload = pending?.orderData || buildFallbackOrderFromRazorpay(payment, rzpOrder);
        await finalizePaidOrder({
          orderData: orderPayload,
          orderId: pending?.orderId || orderPayload.orderId,
          razorpayOrderId: payment.order_id,
          razorpayPaymentId: payment.id,
          paymentMethod: `Razorpay (${payment.method ? payment.method.toUpperCase() : 'UPI/Card/NetBanking'})`,
        });
        console.log(`✅ Razorpay webhook processed payment ${payment.id}`);
      }
    }
    return res.json({ status: 'ok' });
  } catch (e) {
    console.error('❌ Razorpay webhook error:', e.message);
    return res.status(500).json({ status: 'error', message: e.message });
  }
});

// ── POST /api/admin/sync-razorpay ── manually trigger Razorpay reconciliation
app.post('/api/admin/sync-razorpay', async (req, res) => {
  const result = await syncMissingRazorpayPayments({ force: true, lookbackDays: 14 });
  return res.json({ success: true, ...result });
});

// ── POST /api/orders — place new order (idempotent if already finalized by verify/webhook/sync)
app.post('/api/orders', orderLimiter, async (req, res) => {
  try {
    const order = req.body;
    if (!order || !order.orderId) {
      return res.status(400).json({ error: 'Invalid order data received' });
    }

    // Check for duplicate UTR only if an actual numeric UTR is provided
    const utrPattern = /^\d{12,22}$/;
    if (order.utrNumber && utrPattern.test(order.utrNumber.trim())) {
      const duplicate = await isUtrDuplicate(order.utrNumber, order.orderId);
      if (duplicate) {
        return res.status(400).json({ error: 'Duplicate UTR / Transaction ID detected. Each UTR must be unique.' });
      }
    }

    const result = await finalizePaidOrder({
      orderData: {
        ...order,
        status: order.status || 'PLACED',
        paymentStatus: order.paymentStatus || 'PAID_VIA_UPI',
        createdAt: order.createdAt || new Date().toISOString(),
      },
      orderId: order.orderId,
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: order.utrNumber && order.utrNumber.startsWith('pay_') ? order.utrNumber : order.razorpayPaymentId,
      paymentMethod: order.paymentMethod,
      createdAt: order.createdAt,
    });

    return res.status(result.alreadyExists ? 200 : 201).json({
      success: true,
      alreadySaved: !!result.alreadyExists,
      orderId: result.order.orderId,
      rewardCouponCode: result.rewardCouponCode || null,
      ownerWhatsapp: result.notificationResults?.ownerWhatsapp || null,
      customerWhatsapp: result.notificationResults?.customerWhatsapp || null,
      email: result.notificationResults?.email || null,
    });
  } catch (err) {
    console.error('❌ Error processing /api/orders:', err);
    return res.status(500).json({ error: 'Failed to process order on server: ' + err.message });
  }
});

// GET /api/orders — fetch all orders (also runs throttled Razorpay reconciliation)
app.get('/api/orders', async (req, res) => {
  await syncMissingRazorpayPayments().catch(() => {});
  if (isMongoConnected) {
    try {
      const mongoOrders = await Order.find().sort({ createdAt: -1 }).lean();
      return res.json(mongoOrders);
    } catch (e) {
      console.error('Error fetching orders from MongoDB:', e);
    }
  }
  return res.json(orders);
});

// Helper to safely escape special regex chars to avoid crashes
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// GET /api/orders/:query — track order by orderId / phone / UTR
app.get('/api/orders/:query', async (req, res) => {
  try {
    const q = (req.params.query || '').trim();
    if (!q) return res.status(400).json({ error: 'Search query is required' });

    const safeQ = escapeRegex(q);
    const qRegex = new RegExp(`^${safeQ}$`, 'i');

    if (isMongoConnected) {
      try {
        const mongoOrder = await Order.findOne({
          $or: [
            { orderId: { $regex: qRegex } },
            { phone: { $regex: qRegex } },
            { 'customer.phone': { $regex: qRegex } },
            { utrNumber: { $regex: qRegex } },
          ],
        }).lean();
        if (mongoOrder) {
          return res.json(mongoOrder);
        }
      } catch (e) {
        console.error('Error querying MongoDB:', e);
      }
    }

    const qLower = q.toLowerCase();
    const found = orders.find(o =>
      (o.orderId && o.orderId.toLowerCase() === qLower) ||
      (o.customer && o.customer.phone && o.customer.phone.toLowerCase() === qLower) ||
      (o.phone && o.phone.toLowerCase() === qLower) ||
      (o.utrNumber && o.utrNumber.toLowerCase() === qLower)
    );
    if (!found) return res.status(404).json({ error: 'Order not found' });
    return res.json(found);
  } catch (err) {
    console.error('Error in /api/orders/:query:', err);
    return res.status(500).json({ error: 'Server error processing order lookup' });
  }
});

// PUT /api/orders/:orderId/status — owner updates status, sends receipt email on DELIVERED
app.put('/api/orders/:orderId/status', async (req, res) => {
  const { orderId } = req.params;
  const { status, paymentStatus } = req.body;

  let orderObj = null;

  if (isMongoConnected) {
    try {
      orderObj = await Order.findOne({ orderId }).lean();
    } catch (e) {
      console.error('Error fetching order from MongoDB:', e);
    }
  }

  if (!orderObj) {
    orderObj = orders.find(o => o.orderId === orderId);
  }

  if (!orderObj) return res.status(404).json({ error: 'Order not found' });

  const wasAlreadyDelivered = orderObj.status === 'DELIVERED';
  const alreadySent = wasAlreadyDelivered && (orderObj.receiptEmailSent || false);
  if (status) orderObj.status = status;
  if (paymentStatus) orderObj.paymentStatus = paymentStatus;

  let emailFields = {};

  // Auto-send delivery receipt (Email + WhatsApp to phone number) when transitioning to DELIVERED
  if (status === 'DELIVERED') {
    // Send WhatsApp delivery receipt to customer's phone number
    sendCustomerDeliveredWhatsAppReceipt(orderObj).catch(err => {
      console.warn('⚠️ WhatsApp delivered receipt error:', err.message);
    });

    if (!alreadySent) {
      const emailResult = await sendDeliveredReceiptEmail(orderObj);
      if (emailResult.success) {
        emailFields = {
          receiptEmailSent: true,
          receiptEmailSentAt: new Date().toISOString(),
          receiptEmailStatus: 'SENT',
          receiptEmailError: null,
        };
      } else {
        emailFields = {
          receiptEmailSent: false,
          receiptEmailStatus: 'FAILED',
          receiptEmailError: emailResult.error || emailResult.message || 'Email delivery failed',
        };
      }
      Object.assign(orderObj, emailFields);
    }

    // 🎟️ Auto-generate a loyalty coupon reward for this customer
    generateLoyaltyCoupon(orderObj).catch(err => {
      console.warn('⚠️ Loyalty coupon generation error:', err.message);
    });
  }

  if (isMongoConnected) {
    try {
      await Order.findOneAndUpdate(
        { orderId },
        { $set: { ...orderObj, ...emailFields } },
        { new: true }
      );
    } catch (e) {
      console.error('Error updating status in MongoDB:', e);
    }
  }

  const idx = orders.findIndex(o => o.orderId === orderId);
  if (idx !== -1) {
    orders[idx] = { ...orders[idx], ...orderObj, ...emailFields };
  }

  res.json({ success: true, order: orderObj });
});

// POST /api/orders/:orderId/resend-receipt — admin manually sends/retries customer Gmail receipt for any order
app.post('/api/orders/:orderId/resend-receipt', async (req, res) => {
  const { orderId } = req.params;
  let orderObj = null;

  if (isMongoConnected) {
    try {
      orderObj = await Order.findOne({ orderId }).lean();
    } catch (e) {
      console.error('Error fetching order for resend in MongoDB:', e);
    }
  }

  if (!orderObj) {
    const found = orders.find(o => o.orderId === orderId);
    if (found) orderObj = found;
  }

  if (!orderObj) return res.status(404).json({ error: 'Order not found' });

  const isDelivered = orderObj.status === 'DELIVERED';
  const emailResult = isDelivered
    ? await sendDeliveredReceiptEmail(orderObj)
    : await sendCustomerEmailReceipt(orderObj);
  const newEmailStatus = emailResult.success ? 'SENT' : 'FAILED';
  const errorMsg = emailResult.success ? null : (emailResult.error || emailResult.message || 'Email delivery failed');

  const updateFields = isDelivered
    ? {
        receiptEmailSent: emailResult.success,
        receiptEmailStatus: newEmailStatus,
        receiptEmailError: errorMsg,
        ...(emailResult.success ? { receiptEmailSentAt: new Date().toISOString() } : {}),
      }
    : {
        placedEmailSent: emailResult.success,
        placedEmailStatus: newEmailStatus,
        placedEmailError: errorMsg,
        ...(emailResult.success ? { placedEmailSentAt: new Date().toISOString() } : {}),
      };

  Object.assign(orderObj, updateFields);

  if (isMongoConnected) {
    try {
      await Order.findOneAndUpdate({ orderId }, { $set: updateFields });
    } catch (e) {
      console.error('Error persisting resend result in MongoDB:', e);
    }
  }

  // Sync in-memory store
  const memIdx = orders.findIndex(o => o.orderId === orderId);
  if (memIdx !== -1) orders[memIdx] = orderObj;

  if (emailResult.success) {
    return res.json({
      success: true,
      message: `${isDelivered ? 'Delivery' : 'Order'} receipt email sent successfully to ${orderObj.customer?.email || 'customer'}`,
      receiptEmailSentAt: orderObj.receiptEmailSentAt || orderObj.placedEmailSentAt,
    });
  } else {
    return res.status(500).json({
      success: false,
      error: `Failed to resend receipt email: ${errorMsg}`,
    });
  }
});

// POST /api/orders/:orderId/resend-whatsapp — admin sends automatic customer WhatsApp receipt via Fonnte
app.post('/api/orders/:orderId/resend-whatsapp', async (req, res) => {
  const { orderId } = req.params;
  let orderObj = isMongoConnected ? await Order.findOne({ orderId }).lean().catch(() => null) : null;
  if (!orderObj) orderObj = orders.find(o => o.orderId === orderId);
  if (!orderObj) return res.status(404).json({ success: false, error: 'Order not found' });

  const waResult = orderObj.status === 'DELIVERED'
    ? await sendCustomerDeliveredWhatsAppReceipt(orderObj)
    : await sendCustomerWhatsAppReceipt(orderObj);

  return res.json({ success: !!waResult?.success, ...waResult });
});

// ── POST /api/orders/:orderId/review — Customer submits star rating + comment
app.post('/api/orders/:orderId/review', async (req, res) => {
  const { orderId } = req.params;
  const { rating, comment } = req.body;

  if (!rating || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
  }

  const review = { rating: parseInt(rating), comment: (comment || '').trim(), submittedAt: new Date().toISOString() };

  if (isMongoConnected) {
    try {
      const updated = await Order.findOneAndUpdate(
        { orderId },
        { $set: { review } },
        { new: true }
      );
      if (!updated) {
        return res.status(404).json({ error: 'Order not found.' });
      }
    } catch (e) {
      console.error('Error saving review in MongoDB:', e);
      return res.status(500).json({ error: 'Failed to save review.' });
    }
  }

  // Sync in-memory store
  const idx = orders.findIndex(o => o.orderId === orderId);
  if (idx !== -1) {
    orders[idx].review = review;
  } else if (!isMongoConnected) {
    return res.status(404).json({ error: 'Order not found.' });
  }

  return res.json({ success: true, review });
});

// ── GET /api/stats/rating — Returns average star rating + review count
app.get('/api/stats/rating', async (req, res) => {
  let reviews = [];

  if (isMongoConnected) {
    try {
      const ordersWithReview = await Order.find({ 'review.rating': { $exists: true, $ne: null } }, { review: 1 }).lean();
      reviews = ordersWithReview.map(o => o.review).filter(Boolean);
    } catch (e) {
      console.error('Error fetching ratings from MongoDB:', e);
    }
  } else {
    reviews = orders.filter(o => o.review && o.review.rating).map(o => o.review);
  }

  if (reviews.length === 0) {
    return res.json({ averageRating: 4.9, count: 500, hasRealData: false });
  }

  const avg = reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length;
  return res.json({
    averageRating: Math.round(avg * 10) / 10,
    count: reviews.length,
    hasRealData: true,
    reviews: reviews.slice(-10).reverse()
  });
});

// ── GET /api/stats/analytics — Admin analytics data
app.get('/api/stats/analytics', async (req, res) => {
  let allData = [];

  if (isMongoConnected) {
    try {
      allData = await Order.find().sort({ createdAt: -1 }).lean();
    } catch (e) {
      console.error('Error fetching analytics from MongoDB:', e);
    }
  } else {
    allData = orders;
  }

  const delivered = allData.filter(o => o.status === 'DELIVERED');
  const totalRevenue = delivered.reduce((sum, o) => sum + (o.totalAmount || 0), 0);

  // Today & this week
  const now = new Date();
  const todayStr = now.toDateString();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const ordersToday = allData.filter(o => new Date(o.createdAt).toDateString() === todayStr).length;
  const ordersThisWeek = allData.filter(o => new Date(o.createdAt) >= weekAgo).length;

  // Top products
  const productCount = {};
  allData.forEach(o => {
    (o.items || []).forEach(item => {
      const name = item.product?.name || item.productName || 'Unknown';
      productCount[name] = (productCount[name] || 0) + (item.quantity || 1);
    });
  });
  const topProducts = Object.entries(productCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, qty]) => ({ name, qty }));

  // Area breakdown
  const areaCount = {};
  allData.forEach(o => {
    const area = o.area?.name || o.deliveryArea || 'Unknown';
    areaCount[area] = (areaCount[area] || 0) + 1;
  });
  const areaBreakdown = Object.entries(areaCount)
    .sort((a, b) => b[1] - a[1])
    .map(([area, count]) => ({ area, count }));

  // Payment method breakdown
  const paymentBreakdown = {
    utr: allData.filter(o => o.paymentMethod && o.paymentMethod.includes('UTR')).length,
    screenshot: allData.filter(o => o.paymentMethod && o.paymentMethod.includes('Screenshot')).length,
  };

  // Average rating
  const ratedOrders = allData.filter(o => o.review && o.review.rating);
  const avgRating = ratedOrders.length > 0
    ? Math.round(ratedOrders.reduce((s, o) => s + o.review.rating, 0) / ratedOrders.length * 10) / 10
    : null;

  return res.json({
    totalOrders: allData.length,
    deliveredOrders: delivered.length,
    totalRevenue,
    ordersToday,
    ordersThisWeek,
    topProducts,
    areaBreakdown,
    paymentBreakdown,
    avgRating,
    ratingCount: ratedOrders.length,
  });
});

// DELETE /api/orders/:orderId or /api/admin/orders/:orderId — owner deletes a single wrong/test order
const handleDeleteOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!orderId) return res.status(400).json({ error: 'Order ID is required' });

    const memTarget = orders.find(o => o.orderId === orderId);
    if (isMongoConnected) {
      const dbTarget = await Order.findOne({ orderId }).lean();
      if (dbTarget) {
        await DeletedOrder.create({
          orderId: dbTarget.orderId,
          utrNumber: dbTarget.utrNumber,
          razorpayOrderId: dbTarget.razorpayOrderId,
        }).catch(() => {});
      }
      await Order.deleteOne({ orderId });
      console.log(`🗑️ Removed order #${orderId} from MongoDB`);
    }
    deletedOrderRefs.push({
      orderId,
      utrNumber: memTarget?.utrNumber,
      razorpayOrderId: memTarget?.razorpayOrderId,
    });
    orders = orders.filter(o => o.orderId !== orderId);
    return res.json({ success: true, message: `Order #${orderId} removed successfully` });
  } catch (e) {
    console.error(`Error deleting order #${req.params.orderId}:`, e);
    return res.status(500).json({ error: 'Failed to delete order: ' + e.message });
  }
};

app.delete('/api/orders/:orderId', handleDeleteOrder);
app.delete('/api/admin/orders/:orderId', handleDeleteOrder);

// DELETE /api/admin/reset-orders — owner resets all orders to start fresh
app.delete('/api/admin/reset-orders', async (req, res) => {
  try {
    if (isMongoConnected) {
      const existingAll = await Order.find({}, { orderId: 1, utrNumber: 1, razorpayOrderId: 1 }).lean();
      if (existingAll.length > 0) {
        await DeletedOrder.insertMany(existingAll.map(o => ({
          orderId: o.orderId,
          utrNumber: o.utrNumber,
          razorpayOrderId: o.razorpayOrderId,
          deletedAt: new Date(),
        }))).catch(() => {});
      }
      await Order.deleteMany({});
      console.log('🧹 MongoDB orders collection cleared');
    }
    orders.forEach(o => deletedOrderRefs.push({ orderId: o.orderId, utrNumber: o.utrNumber, razorpayOrderId: o.razorpayOrderId }));
    orders = [];
    return res.json({ success: true, message: 'All order history has been deleted' });
  } catch (e) {
    console.error('Error clearing MongoDB orders:', e);
    return res.status(500).json({ error: 'Failed to clear orders: ' + e.message });
  }
});

// GET /api/admin/orders — owner fetches all orders (auto-syncs any missed Razorpay payments first)
app.get('/api/admin/orders', async (req, res) => {
  await syncMissingRazorpayPayments().catch(() => {});
  if (isMongoConnected) {
    try {
      const mongoOrders = await Order.find().sort({ createdAt: -1 }).lean();
      return res.json(mongoOrders);
    } catch (e) {
      console.error('Error fetching orders from MongoDB:', e);
    }
  }
  res.json(orders);
});

// ── COUPON ROUTES ──────────────────────────────────────────────

// POST /api/coupons/validate — Customer validates a coupon code against their order total
app.post('/api/coupons/validate', async (req, res) => {
  try {
    const { code, orderTotal } = req.body;
    if (!code) return res.status(400).json({ success: false, error: 'Coupon code is required.' });

    // Strict minimum bill check: If below 200, not allowed
    if (!orderTotal || orderTotal < 200) {
      return res.status(400).json({
        success: false,
        error: 'Coupons are not allowed for bills below ₹200. Minimum bill of ₹200 is required.'
      });
    }

    const cleanCode = code.trim().toUpperCase();
    let coupon = null;

    if (isMongoConnected) {
      coupon = await Coupon.findOne({ code: cleanCode }).lean();
    } else {
      coupon = coupons.find(c => c.code === cleanCode) || null;
    }

    if ((cleanCode === 'WELCOME10' || cleanCode === 'WELCOME15') && !coupon) {
      coupon = { ...WELCOME_COUPON, code: cleanCode };
    }

    if (!coupon) return res.status(404).json({ success: false, error: 'Invalid coupon code. Please check and try again.' });
    if (!coupon.isActive) return res.status(400).json({ success: false, error: 'This coupon is no longer active.' });

    // Strict one-time use enforcement (skip for unlimited coupons such as MEGHANAPJR)
    const unlimited = isUnlimitedCoupon(coupon);
    if (coupon.isUsed && !unlimited) {
      return res.status(400).json({
        success: false,
        error: 'This coupon has already been used. Each coupon is valid for one-time use only.'
      });
    }

    if (coupon.expiresAt && new Date() > new Date(coupon.expiresAt)) {
      return res.status(400).json({ success: false, error: 'This coupon has expired.' });
    }
    if (coupon.minOrderValue && orderTotal < coupon.minOrderValue) {
      return res.status(400).json({ success: false, error: `This coupon requires a minimum bill of ₹${coupon.minOrderValue}.` });
    }

    const discountAmount = coupon.discountType === 'percent'
      ? Math.round((orderTotal * coupon.discountValue) / 100)
      : Math.min(coupon.discountValue, orderTotal);

    return res.json({
      success: true,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountAmount,
      isSingleUse: !unlimited,
      isUnlimited: unlimited,
      message: `Coupon applied! You save ₹${discountAmount}.`,
    });
  } catch (e) {
    console.error('Coupon validate error:', e);
    return res.status(500).json({ success: false, error: 'Server error validating coupon.' });
  }
});

// GET /api/coupons — Admin: list all coupons
app.get('/api/coupons', async (req, res) => {
  if (isMongoConnected) {
    try {
      const all = await Coupon.find().sort({ createdAt: -1 }).lean();
      return res.json(all);
    } catch (e) {
      console.error('Error fetching coupons:', e);
    }
  }
  return res.json(coupons);
});

// POST /api/coupons — Admin: manually create a coupon
app.post('/api/coupons', async (req, res) => {
  try {
    const { code, discountType, discountValue, minOrderValue, expiresAt, isSingleUse } = req.body;
    if (!code || !discountValue) return res.status(400).json({ error: 'code and discountValue are required.' });
    const cleanCode = code.trim().toUpperCase();
    const singleUseFlag = cleanCode === 'MEGHANAPJR' ? false : (isSingleUse === false || isSingleUse === 'false' ? false : true);
    const newCoupon = {
      code: cleanCode,
      discountType: discountType || 'flat',
      discountValue: Number(discountValue),
      minOrderValue: Number(minOrderValue) || 0,
      isActive: true,
      isUsed: false,
      isSingleUse: singleUseFlag,
      expiresAt: expiresAt ? new Date(expiresAt) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
    };
    if (isMongoConnected) {
      const created = await Coupon.create(newCoupon);
      return res.status(201).json({ success: true, coupon: created });
    }
    coupons.unshift(newCoupon);
    return res.status(201).json({ success: true, coupon: newCoupon });
  } catch (e) {
    console.error('Error creating coupon:', e);
    return res.status(500).json({ error: 'Failed to create coupon: ' + e.message });
  }
});

// PUT /api/coupons/:code/toggle-unlimited — Admin: switch coupon between 1-time use and unlimited uses
app.put('/api/coupons/:code/toggle-unlimited', async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    if (isMongoConnected) {
      const coupon = await Coupon.findOne({ code: cleanCode });
      if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });
      coupon.isSingleUse = !(coupon.isSingleUse !== false);
      if (coupon.isSingleUse === false) coupon.isUsed = false;
      await coupon.save();
      return res.json({ success: true, isSingleUse: coupon.isSingleUse });
    }
    const c = coupons.find(c => c.code === cleanCode);
    if (!c) return res.status(404).json({ error: 'Coupon not found.' });
    c.isSingleUse = !(c.isSingleUse !== false);
    if (c.isSingleUse === false) c.isUsed = false;
    return res.json({ success: true, isSingleUse: c.isSingleUse });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to update coupon usage type: ' + e.message });
  }
});

// PUT /api/coupons/:code/toggle — Admin: enable / disable coupon
app.put('/api/coupons/:code/toggle', async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    if (isMongoConnected) {
      const coupon = await Coupon.findOne({ code: cleanCode });
      if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });
      coupon.isActive = !coupon.isActive;
      await coupon.save();
      return res.json({ success: true, isActive: coupon.isActive });
    }
    const c = coupons.find(c => c.code === cleanCode);
    if (!c) return res.status(404).json({ error: 'Coupon not found.' });
    c.isActive = !c.isActive;
    return res.json({ success: true, isActive: c.isActive });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to toggle coupon: ' + e.message });
  }
});

// DELETE /api/coupons/:code — Admin: delete coupon
app.delete('/api/coupons/:code', async (req, res) => {
  try {
    const cleanCode = req.params.code.trim().toUpperCase();
    if (isMongoConnected) {
      await Coupon.deleteOne({ code: cleanCode });
    } else {
      coupons = coupons.filter(c => c.code !== cleanCode);
    }
    return res.json({ success: true, message: `Coupon ${cleanCode} deleted.` });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to delete coupon: ' + e.message });
  }
});

// ── END COUPON ROUTES ──────────────────────────────────────────

// POST & GET /api/coupons/send-reminders — Automated 10-day & 2-day reminder check
app.all(['/api/coupons/send-reminders', '/api/coupons/send-10day-reminders'], async (req, res) => {
  try {
    const result = await checkAndSendCouponReminders();
    return res.json({
      success: true,
      message: `Checked coupons: Sent ${result.sent10Day} (10-day) and ${result.sent2Day} (2-day) reminders via Email.`,
      ...result,
      sentCount: result.totalSent
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`PJR Swagrooha Foods API running on port ${PORT}`);

  // 100% Autonomous Coupon Expiry Reminder Schedule (Runs without any human action)
  setTimeout(() => {
    autoTriggerCouponCheck().catch(err => console.error('Startup reminder check error:', err));
  }, 15 * 1000);

  setInterval(() => {
    autoTriggerCouponCheck().catch(err => console.error('Scheduled reminder check error:', err));
  }, 6 * 60 * 60 * 1000);

  // Autonomous Razorpay Payment Reconciliation (Recovers any missed mobile/tab-closed payments every 3 min)
  setTimeout(() => {
    syncMissingRazorpayPayments({ force: true, lookbackDays: 7 }).catch(err =>
      console.error('Startup Razorpay sync error:', err)
    );
  }, 10 * 1000);

  setInterval(() => {
    syncMissingRazorpayPayments({ lookbackDays: 7 }).catch(err =>
      console.error('Scheduled Razorpay sync error:', err)
    );
  }, 3 * 60 * 1000);
});