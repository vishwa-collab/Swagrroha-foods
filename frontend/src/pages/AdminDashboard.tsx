import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useCart, PlacedOrder, OrderStageStatus } from '../context/CartContext';
import { AdminLoginPage } from './AdminLoginPage';
import { DELIVERY_AREAS } from '../data/deliveryAreas';
import { PRODUCTS } from '../data/products';
import { OrderPipeline } from '../components/OrderPipeline';
import {
  Truck,
  ChefHat,
  Package,
  CheckCircle2,
  RefreshCw,
  LogOut,
  ShieldCheck,
  PackageCheck,
  AlertCircle,
  Eye,
  X,
  XCircle,
  Trash2,
  FileCheck,
  Image as ImageIcon,
  Mail,
  RotateCcw,
  TrendingUp,
  BarChart3,
  Star,
  DollarSign,
  ShoppingBag,
  Award,
  MessageSquare
} from 'lucide-react';
import { getWhatsAppDeliveredReceiptLink, getWhatsAppPlacedReceiptLink } from '../utils/whatsappReceipt';

const API_BASE = (import.meta.env.VITE_API_BASE as string) || 'https://swagrroha-foods.onrender.com';
const POLL_INTERVAL_MS = 10000;


// ── Normalize flat backend Order into the nested PlacedOrder shape ──
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeOrder(raw: any): PlacedOrder {
  let computedSubtotal = 0;
  const normItems = (raw.items || []).map((it: any) => {
    const pName = it.product?.name || it.productName || it.name || 'Food Item';
    const wLabel = it.selectedWeightLabel || it.weightLabel || (it.product?.weightOptions?.[0]?.label) || 'Standard';
    const liveProd = PRODUCTS.find(p => p.id === it.product?.id || p.name.toLowerCase() === pName.toLowerCase());
    const weightOpt = liveProd?.weightOptions?.find(w => w.label === wLabel) || liveProd?.weightOptions?.[0];
    const multiplier = weightOpt ? weightOpt.multiplier : 1;
    const unitPrice = liveProd ? Math.round(liveProd.basePrice * multiplier) : (it.unitPrice || it.product?.basePrice || 0);
    const qty = it.quantity || 1;
    computedSubtotal += unitPrice * qty;

    return {
      cartItemId: String(it.cartItemId || it.id || pName),
      product: liveProd || {
        id: String(it.product?.id || it.id || pName),
        name: pName,
        basePrice: unitPrice,
        weightOptions: [{ label: wLabel, multiplier: 1 }],
        category: it.product?.category || '',
        image: it.product?.image || '',
        description: it.product?.description || '',
      },
      selectedWeightLabel: wLabel,
      unitPrice,
      quantity: qty,
    };
  });

  const cust = typeof raw.customer === 'object' && raw.customer !== null ? raw.customer : {};
  const deliveryCharge = raw.deliveryCharge || 0;
  const subtotal = computedSubtotal > 0 ? computedSubtotal : (raw.subtotal || 0);
  const couponDiscount = raw.couponDiscount || 0;
  const totalAmount = computedSubtotal > 0
    ? Math.max(0, computedSubtotal + deliveryCharge - couponDiscount)
    : (raw.totalAmount || subtotal + deliveryCharge);

  return {
    orderId: raw.orderId || '',
    customer: {
      name: cust.name || raw.customerName || 'Customer',
      phone: cust.phone || raw.customerPhone || raw.phone || '',
      email: cust.email || raw.customerEmail || '',
      areaId: cust.areaId || raw.deliveryArea || '',
      address: cust.address || raw.customerAddress || '',
    },
    area: typeof raw.area === 'object' && raw.area !== null ? raw.area : {
      id: raw.deliveryArea || '',
      name: raw.deliveryArea || 'Standard Area',
      tier: 'Near',
      charge: deliveryCharge,
      estimatedDeliveryText: '',
    },
    items: normItems,
    subtotal,
    deliveryCharge,
    totalAmount,
    deliveryDate: raw.deliveryDate
      ? (typeof raw.deliveryDate === 'string'
        ? { formattedDate: raw.deliveryDate, dayName: 'Saturday', daysUntil: 0, dayOfWeekName: 'Saturday', isSameWeekend: false, orderDayName: '' }
        : raw.deliveryDate)
      : { formattedDate: 'Upcoming Saturday', dayName: 'Saturday', daysUntil: 0, dayOfWeekName: 'Saturday', isSameWeekend: false, orderDayName: '' },
    status: raw.status || 'PLACED',
    paymentStatus: raw.paymentStatus || 'PENDING_VERIFICATION',
    utrNumber: raw.utrNumber || '',
    paymentProof: raw.paymentProof || '',
    createdAt: raw.createdAt || new Date().toISOString(),
    receiptEmailSent: raw.receiptEmailSent ?? false,
    receiptEmailSentAt: raw.receiptEmailSentAt ?? null,
    receiptEmailStatus: raw.receiptEmailStatus ?? null,
    receiptEmailError: raw.receiptEmailError ?? null,
    review: raw.review ? (typeof raw.review === 'string' ? JSON.parse(raw.review) : raw.review) : undefined,
  };
}

export const AdminDashboard: React.FC = () => {
  const { adminToken, logoutAdmin, updateOrderStatus, resendReceiptEmail, allOrders, showToast, deleteOrder, clearAllOrders } = useCart();
  const [orders, setOrders] = useState<PlacedOrder[]>([]);
  const [activeTabSection, setActiveTabSection] = useState<'new' | 'active' | 'history' | 'route-grouping' | 'analytics' | 'coupons'>('new');
  const [loading, setLoading] = useState(false);
  const [backendOnline, setBackendOnline] = useState(true);
  const [orderToDelete, setOrderToDelete] = useState<PlacedOrder | null>(null);
  const [isDeletingOrder, setIsDeletingOrder] = useState(false);
  const [showClearConfirmModal, setShowClearConfirmModal] = useState(false);
  const [isClearingAll, setIsClearingAll] = useState(false);

  // Coupon state
  const [coupons, setCoupons] = useState<any[]>([]);
  const [couponsLoading, setCouponsLoading] = useState(false);
  const [couponForm, setCouponForm] = useState({ code: '', discountValue: '15', discountType: 'percent', minOrderValue: '200', expiresAt: '', isSingleUse: true });
  const [couponFormLoading, setCouponFormLoading] = useState(false);

  // Track which orders are currently being updated so we can show loading
  const [updatingOrders, setUpdatingOrders] = useState<Set<string>>(new Set());

  // Track which orders have receipt email retry in progress
  const [resendingReceipt, setResendingReceipt] = useState<Set<string>>(new Set());

  // Screenshot Lightbox Modal State
  const [activeScreenshot, setActiveScreenshot] = useState<{ orderId: string; proofUrl: string } | null>(null);

  // Use a ref to control polling — we pause it during status updates
  const pollPausedRef = useRef(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const handleClearAllData = async () => {
    setIsClearingAll(true);
    const result = await clearAllOrders(adminToken || undefined);
    setIsClearingAll(false);
    setShowClearConfirmModal(false);
    if (result.success) {
      setOrders([]);
      showToast('🧹 All orders cleared. Fresh start!');
    } else {
      showToast(`❌ ${result.message}`);
    }
  };

  const handleDeleteSingleOrder = async (orderId: string) => {
    setIsDeletingOrder(true);
    const result = await deleteOrder(orderId, adminToken || undefined);
    setIsDeletingOrder(false);
    setOrderToDelete(null);
    if (result.success) {
      setOrders(prev => prev.filter(o => o.orderId !== orderId));
      showToast(`🗑️ Order #${orderId} marked as wrong & removed.`);
    } else {
      showToast(`❌ ${result.message}`);
    }
  };

  const fetchOrders = useCallback(async () => {
    // Don't overwrite UI while a status update is in flight
    if (pollPausedRef.current) return;
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/admin/orders`, {
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (res.ok) {
        const rawData: unknown[] = await res.json();
        const normalized = rawData.map(normalizeOrder).sort(
          (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
        );
        setOrders(normalized);
        setBackendOnline(true);
        setLoading(false);
        return;
      }
      setBackendOnline(false);
    } catch (e) {
      console.error('Backend unreachable — falling back to local store', e);
      setBackendOnline(false);
    }

    // Fallback: use context/localStorage if Render is sleeping
    const savedLocal = localStorage.getItem('swagrooha_all_orders');
    const localList: PlacedOrder[] = savedLocal ? JSON.parse(savedLocal) : [];
    const map = new Map<string, PlacedOrder>();
    allOrders.forEach(o => map.set(o.orderId, o));
    localList.forEach(o => { if (!map.has(o.orderId)) map.set(o.orderId, o); });
    const merged = Array.from(map.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
    setOrders(merged);
    setLoading(false);
  }, [allOrders]);

  // ── Auto-poll every 10 s while logged in
  useEffect(() => {
    if (!adminToken) return;
    fetchOrders();
    intervalRef.current = setInterval(fetchOrders, POLL_INTERVAL_MS);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [adminToken, fetchOrders]);

  // ── Status Updater with optimistic UI + pause/resume polling ──
  const applyStatusChange = async (
    orderId: string,
    newStatus: OrderStageStatus,
    newPaymentStatus?: 'VERIFIED_PAID' | undefined
  ) => {
    // 1. Mark order as updating
    setUpdatingOrders(prev => new Set(prev).add(orderId));

    // 2. Pause polling so the next tick doesn't overwrite our optimistic update
    pollPausedRef.current = true;

    // 3. Optimistically update local state immediately
    setOrders(prev =>
      prev.map(o =>
        o.orderId === orderId
          ? { ...o, status: newStatus, ...(newPaymentStatus ? { paymentStatus: newPaymentStatus } : {}) }
          : o
      )
    );

    // 4. Call backend
    const success = await updateOrderStatus(
      orderId,
      newStatus,
      newPaymentStatus
    );

    // 5. Unmark updating
    setUpdatingOrders(prev => {
      const next = new Set(prev);
      next.delete(orderId);
      return next;
    });

    if (success) {
      showToast(`✅ Order ${orderId} → ${newStatus.replace(/_/g, ' ')}`);
    } else {
      // Revert optimistic update if backend failed
      showToast(`❌ Failed to update order ${orderId}. Please try again.`);
      pollPausedRef.current = false;
      await fetchOrders();
      return;
    }

    // 6. Resume polling after 3 seconds
    setTimeout(() => {
      pollPausedRef.current = false;
      fetchOrders();
    }, 3000);
  };

  const handleVerifyAndConfirm = (orderId: string) =>
    applyStatusChange(orderId, 'CONFIRMED', 'VERIFIED_PAID');

  const handleStatusChange = (orderId: string, newStatus: OrderStageStatus) =>
    applyStatusChange(orderId, newStatus);

  // ── Receipt Email Retry Handler ──
  const handleResendReceipt = async (orderId: string) => {
    setResendingReceipt(prev => new Set(prev).add(orderId));
    const result = await resendReceiptEmail(orderId);
    setResendingReceipt(prev => { const s = new Set(prev); s.delete(orderId); return s; });
    if (result.success) {
      showToast(`📧 Receipt email sent successfully for Order ${orderId}!`);
      setOrders(prev => prev.map(o => (o.orderId === orderId && o.status === 'DELIVERED')
        ? { ...o, receiptEmailSent: true, receiptEmailStatus: 'SENT', receiptEmailError: null, receiptEmailSentAt: new Date().toISOString() }
        : o
      ));
    } else {
      showToast(`❌ Email send failed: ${result.message}`);
      setOrders(prev => prev.map(o => (o.orderId === orderId && o.status === 'DELIVERED')
        ? { ...o, receiptEmailSent: false, receiptEmailStatus: 'FAILED', receiptEmailError: result.message }
        : o
      ));
    }
  };

  // Filter orders strictly by status
  const newOrders = orders.filter(o => !o.status || o.status === 'PLACED');
  const activeOrders = orders.filter(o => ['CONFIRMED', 'PAYMENT_VERIFIED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'].includes(o.status));
  const historyOrders = orders.filter(o => o.status === 'DELIVERED');

  // ── Dashboard overview computations ──
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const yesterdayStart = new Date(todayStart); yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const todayOrders = orders.filter(o => new Date(o.createdAt || 0) >= todayStart);
  const yesterdayOrders = orders.filter(o => {
    const d = new Date(o.createdAt || 0);
    return d >= yesterdayStart && d < todayStart;
  });
  const todayRevenue = todayOrders.reduce((s, o) => s + (o.totalAmount || 0), 0);
  const yesterdayRevenue = yesterdayOrders.reduce((s, o) => s + (o.totalAmount || 0), 0);
  const todayCustomers = new Set(todayOrders.map(o => o.customer?.phone || o.orderId)).size;
  const yesterdayCustomers = new Set(yesterdayOrders.map(o => o.customer?.phone || o.orderId)).size;
  const avgOrderToday = todayOrders.length > 0 ? Math.round(todayRevenue / todayOrders.length) : 0;
  const avgOrderYesterday = yesterdayOrders.length > 0 ? Math.round(yesterdayRevenue / yesterdayOrders.length) : 0;
  const pctChange = (curr: number, prev: number) => {
    if (prev === 0) return curr > 0 ? 100 : 0;
    return Math.round(((curr - prev) / prev) * 100);
  };

  // Build hourly buckets for SVG line chart (0..23)
  const buildHourlyBuckets = (orderList: typeof orders) => {
    const buckets = new Array(24).fill(0);
    orderList.forEach(o => {
      const h = new Date(o.createdAt || 0).getHours();
      buckets[h] += o.totalAmount || 0;
    });
    return buckets;
  };
  const todayBuckets = buildHourlyBuckets(todayOrders);
  const yesterdayBuckets = buildHourlyBuckets(yesterdayOrders);
  const maxBucketVal = Math.max(...todayBuckets, ...yesterdayBuckets, 1);
  const chartW = 340; const chartH = 100;
  const bucketToPoint = (buckets: number[], idx: number) => ({
    x: (idx / 23) * chartW,
    y: chartH - (buckets[idx] / maxBucketVal) * chartH,
  });
  const buildPath = (buckets: number[]) =>
    buckets.map((_, i) => { const p = bucketToPoint(buckets, i); return `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`; }).join(' ');
  const todayPath = buildPath(todayBuckets);
  const yesterdayPath = buildPath(yesterdayBuckets);

  if (!adminToken) return <AdminLoginPage />;

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">

      {/* ── Screenshot Lightbox Modal ── */}
      {activeScreenshot && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-lg w-full space-y-4 shadow-2xl relative animate-in fade-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <span className="font-extrabold text-slate-900 text-sm flex items-center gap-1.5">
                <FileCheck className="w-4 h-4 text-emerald-600" />
                Payment Screenshot Proof — Order #{activeScreenshot.orderId}
              </span>
              <button
                onClick={() => setActiveScreenshot(null)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-xl hover:bg-slate-100 transition-all"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="bg-slate-100 rounded-2xl overflow-hidden max-h-[70vh] flex items-center justify-center border border-slate-200">
              <img
                src={activeScreenshot.proofUrl}
                alt="Payment Screenshot Proof"
                className="object-contain max-h-[70vh] w-full"
              />
            </div>
            <p className="text-xs text-slate-500 text-center font-medium">
              Verify payment in PhonePe / GPay / Bank Account before accepting.
            </p>
          </div>
        </div>
      )}

      {/* ── Owner Header ── */}
      <div className="bg-slate-900 text-white p-6 sm:p-8 rounded-3xl shadow-xl flex flex-col md:flex-row items-start md:items-center justify-between gap-6 border border-slate-800">
        <div>
          <div className="flex items-center gap-2 text-amber-400 text-xs font-extrabold uppercase tracking-wider mb-1">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            Authenticated Owner Admin Panel • PJR Swagruha Foods
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-white">Owner Order Dashboard</h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Manage incoming orders, verify PhonePe/GPay screenshots, and update live tracking.
          </p>
          <div className="flex items-center gap-3 mt-2">
            {loading && (
              <div className="flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5 text-amber-400 animate-spin" />
                <span className="text-xs text-slate-400 font-semibold">Syncing…</span>
              </div>
            )}
            {!backendOnline && (
              <div className="flex items-center gap-1.5 text-amber-400 text-xs font-bold">
                <AlertCircle className="w-3.5 h-3.5" />
                Offline mode — showing local orders
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowClearConfirmModal(true)}
            className="flex items-center gap-1.5 bg-slate-800 hover:bg-red-950 text-red-300 hover:text-red-200 border border-red-800/40 hover:border-red-600 font-bold text-xs px-3.5 py-2.5 rounded-xl transition-all shadow-sm"
            title="Clear all orders for a fresh start"
          >
            <Trash2 className="w-3.5 h-3.5 text-red-400" />
            Clear All Orders
          </button>
          <button
            onClick={logoutAdmin}
            className="flex items-center gap-1.5 bg-red-600 hover:bg-red-500 text-white font-bold text-xs px-4 py-2.5 rounded-xl shadow transition-all"
          >
            <LogOut className="w-3.5 h-3.5" />
            Logout
          </button>
        </div>
      </div>

      {/* ── Clear All Confirmation Modal ── */}
      {showClearConfirmModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 sm:p-7 max-w-sm w-full space-y-4 shadow-2xl border border-red-100 animate-scale-up">
            <div className="w-14 h-14 rounded-2xl bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <Trash2 className="w-7 h-7" />
            </div>
            <div className="text-center space-y-1.5">
              <h3 className="text-xl font-black text-slate-900">Start Fresh?</h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                This will delete all past orders from MongoDB database and local storage. This action cannot be undone.
              </p>
            </div>
            <div className="flex items-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowClearConfirmModal(false)}
                disabled={isClearingAll}
                className="flex-1 py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition-all"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleClearAllData}
                disabled={isClearingAll}
                className="flex-1 py-3 px-4 bg-red-600 hover:bg-red-500 text-white font-black text-xs rounded-xl shadow-lg shadow-red-600/30 transition-all flex items-center justify-center gap-1.5"
              >
                {isClearingAll ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                <span>{isClearingAll ? 'Clearing…' : 'Yes, Delete All'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════
           DASHBOARD OVERVIEW  (Crusant-style)
      ══════════════════════════════════════════════════ */}
      <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">

        {/* ── 4 KPI Cards ── */}
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-y sm:divide-y-0 divide-slate-100">
          {/* Customers */}
          <div className="p-5 space-y-0.5">
            <div className="flex items-center gap-1.5 mb-1">
              <span className="text-2xl">👥</span>
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Customers</span>
            </div>
            <p className="text-2xl font-black text-slate-900">{todayCustomers}</p>
            <p className={`text-xs font-bold flex items-center gap-0.5 ${pctChange(todayCustomers, yesterdayCustomers) >= 0 ? 'text-emerald-600' : 'text-red-500'
              }`}>
              {pctChange(todayCustomers, yesterdayCustomers) >= 0 ? '↑' : '↓'}
              {Math.abs(pctChange(todayCustomers, yesterdayCustomers))}% vs yesterday
            </p>
          </div>

          {/* Orders */}
          <div className="p-5 space-y-0.5">
            <div className="flex items-center gap-1.5 mb-1">
              <span className="text-2xl">🛍️</span>
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Orders</span>
            </div>
            <p className="text-2xl font-black text-slate-900">{todayOrders.length}</p>
            <p className={`text-xs font-bold flex items-center gap-0.5 ${pctChange(todayOrders.length, yesterdayOrders.length) >= 0 ? 'text-emerald-600' : 'text-red-500'
              }`}>
              {pctChange(todayOrders.length, yesterdayOrders.length) >= 0 ? '↑' : '↓'}
              {Math.abs(pctChange(todayOrders.length, yesterdayOrders.length))}% vs yesterday
            </p>
          </div>

          {/* Avg Order Value */}
          <div className="p-5 space-y-0.5">
            <div className="flex items-center gap-1.5 mb-1">
              <span className="text-2xl">📈</span>
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Avg Order</span>
            </div>
            <p className="text-2xl font-black text-slate-900">₹{avgOrderToday}</p>
            <p className={`text-xs font-bold flex items-center gap-0.5 ${pctChange(avgOrderToday, avgOrderYesterday) >= 0 ? 'text-emerald-600' : 'text-red-500'
              }`}>
              {pctChange(avgOrderToday, avgOrderYesterday) >= 0 ? '↑' : '↓'}
              {Math.abs(pctChange(avgOrderToday, avgOrderYesterday))}% vs yesterday
            </p>
          </div>

          {/* Revenue */}
          <div className="p-5 space-y-0.5">
            <div className="flex items-center gap-1.5 mb-1">
              <span className="text-2xl">💰</span>
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Revenue</span>
            </div>
            <p className="text-2xl font-black text-slate-900">
              {todayRevenue >= 1000 ? `₹${(todayRevenue / 1000).toFixed(1)}K` : `₹${todayRevenue}`}
            </p>
            <p className={`text-xs font-bold flex items-center gap-0.5 ${pctChange(todayRevenue, yesterdayRevenue) >= 0 ? 'text-emerald-600' : 'text-red-500'
              }`}>
              {pctChange(todayRevenue, yesterdayRevenue) >= 0 ? '↑' : '↓'}
              {Math.abs(pctChange(todayRevenue, yesterdayRevenue))}% vs yesterday
            </p>
          </div>
        </div>

        {/* ── Website URL strip ── */}
        <div className="flex items-center gap-3 px-5 py-3 border-t border-slate-100 bg-slate-50">
          <span className="text-lg">🏪</span>
          <a href="https://pjrswagrooha.in" target="_blank" rel="noopener noreferrer"
            className="text-sm font-bold text-blue-600 hover:underline flex-1">www.pjrswagrooha.in</a>
          <a href="https://pjrswagrooha.in" target="_blank" rel="noopener noreferrer"
            className="text-xs bg-white border border-slate-200 text-slate-600 font-bold px-3 py-1 rounded-xl hover:bg-slate-100 transition-all">↗ Open Site</a>
        </div>

        {/* ── Total Sales Chart ── */}
        <div className="p-5 border-t border-slate-100">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h3 className="font-black text-slate-900 text-sm">Total Sales</h3>
              <p className="text-2xl font-black text-slate-900 mt-0.5">
                {todayRevenue >= 1000 ? `₹${(todayRevenue / 1000).toFixed(1)}K` : `₹${todayRevenue}`}
                {yesterdayRevenue > 0 && (
                  <span className={`text-sm font-bold ml-2 ${pctChange(todayRevenue, yesterdayRevenue) >= 0 ? 'text-emerald-600' : 'text-red-500'
                    }`}>
                    {pctChange(todayRevenue, yesterdayRevenue) >= 0 ? '↑' : '↓'} +{Math.abs(pctChange(todayRevenue, yesterdayRevenue))}% vs yesterday
                  </span>
                )}
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs font-bold text-slate-500">
              <span className="flex items-center gap-1.5"><span className="inline-block w-6 h-0.5 bg-blue-600 rounded"></span>Today</span>
              <span className="flex items-center gap-1.5"><span className="inline-block w-6 h-0.5 border-t-2 border-dashed border-slate-400"></span>Yesterday</span>
            </div>
          </div>

          {/* SVG Line Chart */}
          <div className="w-full overflow-x-auto">
            <svg viewBox={`0 0 ${chartW} ${chartH + 20}`} className="w-full" style={{ minWidth: 260, height: 130 }}>
              {/* Grid lines */}
              {[0, 0.25, 0.5, 0.75, 1].map(t => (
                <line key={t} x1={0} y1={chartH * (1 - t)} x2={chartW} y2={chartH * (1 - t)}
                  stroke="#f1f5f9" strokeWidth="1" />
              ))}
              {/* Yesterday dashed line */}
              <path d={yesterdayPath} fill="none" stroke="#cbd5e1" strokeWidth="1.5" strokeDasharray="4 3" />
              {/* Today solid line */}
              <path d={todayPath} fill="none" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              {/* X-axis labels */}
              {[0, 4, 8, 12, 16, 20, 23].map(h => {
                const p = bucketToPoint(todayBuckets, h);
                const label = h === 0 ? '12AM' : h === 12 ? '12PM' : h > 12 ? `${h - 12}PM` : `${h}AM`;
                return <text key={h} x={p.x} y={chartH + 15} textAnchor="middle" fontSize="8" fill="#94a3b8" fontWeight="600">{label}</text>;
              })}
            </svg>
          </div>
        </div>



      </div>
      {/* ══ END DASHBOARD OVERVIEW ══ */}

      {/* ── Navigation Tabs ── */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">

        <button
          onClick={() => setActiveTabSection('new')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'new'
            ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>📦 Start with Fresh Orders</span>
          {newOrders.length > 0 && (
            <span className="bg-amber-400 text-slate-950 text-xs px-2 py-0.5 rounded-full font-black animate-pulse">
              {newOrders.length} NEW
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTabSection('active')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'active'
            ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>🔄 Active Orders</span>
          {activeOrders.length > 0 && (
            <span className="bg-emerald-400 text-slate-950 text-xs px-2 py-0.5 rounded-full font-black">
              {activeOrders.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTabSection('history')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'history'
            ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>📜 History / Completed ({historyOrders.length})</span>
        </button>

        <button
          onClick={() => setActiveTabSection('route-grouping')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'route-grouping'
            ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>🗺️ Route Planning</span>
        </button>

        <button
          onClick={() => setActiveTabSection('analytics')}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'analytics'
            ? 'bg-brand-500 text-white shadow-md shadow-brand-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>📊 Analytics &amp; Reviews</span>
        </button>

        <button
          onClick={() => {
            setActiveTabSection('coupons');
            // Fetch coupons when tab is opened
            setCouponsLoading(true);
            fetch(`${API_BASE}/api/coupons`)
              .then(r => r.json())
              .then(data => { setCoupons(Array.isArray(data) ? data : []); setCouponsLoading(false); })
              .catch(() => setCouponsLoading(false));
          }}
          className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition-all ${activeTabSection === 'coupons'
            ? 'bg-amber-500 text-white shadow-md shadow-amber-500/20'
            : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
            }`}
        >
          <span>🎟️ Coupons</span>
          {coupons.filter(c => !c.isUsed && c.isActive).length > 0 && (
            <span className="bg-amber-400 text-slate-950 text-xs px-2 py-0.5 rounded-full font-black">
              {coupons.filter(c => !c.isUsed && c.isActive).length}
            </span>
          )}
        </button>

      </div>

      {/* ── SECTION 1: NEW INCOMING ORDERS ── */}
      {activeTabSection === 'new' && (
        <div className="space-y-6">
          <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
            <span>📦 Start with Fresh Orders</span>
            <span className="text-xs bg-amber-100 text-amber-900 font-bold px-3 py-1 rounded-full">
              Review and Start Fresh Orders
            </span>
          </h2>

          {loading && orders.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center text-slate-400 space-y-2 border border-slate-100 shadow-sm">
              <RefreshCw className="w-10 h-10 mx-auto text-amber-400 animate-spin" />
              <p className="font-extrabold text-slate-700 text-base">Loading orders from server…</p>
            </div>
          ) : newOrders.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center text-slate-400 space-y-2 border border-slate-100 shadow-sm">
              <PackageCheck className="w-12 h-12 mx-auto text-slate-300" />
              <p className="font-extrabold text-slate-700 text-base">No Fresh Orders Pending</p>
              <p className="text-xs">All incoming fresh orders accepted. Auto-refreshing every 10 s.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {newOrders.map(order => {
                const isUpdating = updatingOrders.has(order.orderId);
                return (
                  <div key={order.orderId} className={`bg-white rounded-3xl p-6 shadow-swiggy border-2 border-brand-500/40 space-y-4 transition-opacity ${isUpdating ? 'opacity-60' : ''}`}>

                    {/* Order Header */}
                    <div className="flex justify-between items-start border-b border-slate-100 pb-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="bg-brand-100 text-brand-700 text-[10px] font-black uppercase px-2.5 py-0.5 rounded">
                            FRESH ORDER #{order.orderId}
                          </span>
                          <button
                            type="button"
                            onClick={() => setOrderToDelete(order)}
                            disabled={isUpdating}
                            className="text-[11px] font-bold text-red-600 hover:text-red-800 bg-red-50 hover:bg-red-100 border border-red-200 rounded-md px-2 py-0.5 flex items-center gap-1 transition-all"
                            title="Mark as wrong order and remove"
                          >
                            <XCircle className="w-3 h-3 text-red-500" />
                            <span>Wrong</span>
                          </button>
                        </div>
                        <h3 className="font-extrabold text-slate-900 text-lg mt-1">{order.customer.name}</h3>
                        <p className="text-xs text-slate-500 font-semibold">📞 {order.customer.phone}</p>
                      </div>
                      <div className="text-right">
                        <span className="text-2xl font-black text-brand-600">₹{order.totalAmount}</span>
                        <span className="text-[10px] text-slate-400 block font-bold">{order.area?.name || 'Standard'} Zone</span>
                      </div>
                    </div>

                    {/* Delivery Address */}
                    <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 text-xs space-y-1">
                      <span className="text-slate-400 font-medium block">Delivery Address:</span>
                      <p className="font-bold text-slate-800 leading-snug">{order.customer.address}</p>
                    </div>

                    {/* Items List */}
                    <div className="space-y-1 text-xs">
                      <span className="font-extrabold text-slate-400 uppercase tracking-wider text-[10px]">Items Ordered:</span>
                      <ul className="divide-y divide-slate-100">
                        {order.items.map((item, idx) => (
                          <li key={item.cartItemId || idx} className="py-1.5 flex justify-between font-bold text-slate-800">
                            <span>• {item.product.name} ({item.selectedWeightLabel})</span>
                            <span>x{item.quantity}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {/* Payment Details & Screenshot Proof Button */}
                    <div className="bg-emerald-900 text-white p-4 rounded-2xl border border-emerald-800 space-y-3 shadow-md">
                      <div className="flex items-center justify-between border-b border-emerald-800 pb-2">
                        <span className="text-[11px] font-black text-emerald-400 uppercase tracking-wider flex items-center gap-1">
                          <ShieldCheck className="w-4 h-4 text-emerald-400" /> Payment Submitted
                        </span>
                        <span className="text-emerald-300 bg-emerald-400/20 border border-emerald-400/30 text-[10px] font-extrabold px-2 py-0.5 rounded">
                          {order.paymentProof ? 'SCREENSHOT UPLOADED' : 'UPI PAID'}
                        </span>
                      </div>

                      <div className="flex items-center justify-between gap-3 bg-emerald-950 p-2.5 rounded-xl border border-emerald-800">
                        <div className="flex flex-col">
                          <span className="text-[10px] text-emerald-400 font-bold">Payment Method:</span>
                          <span className="font-mono font-black text-sm text-white tracking-wider">
                            {order.paymentMethod || 'Direct UPI'}
                          </span>
                        </div>
                        <span className="text-emerald-400 font-black text-lg">₹{order.totalAmount}</span>
                      </div>

                      {/* View Screenshot Proof Button (Option 2) */}
                      {order.paymentProof && (
                        <button
                          type="button"
                          onClick={() => setActiveScreenshot({ orderId: order.orderId, proofUrl: order.paymentProof! })}
                          className="w-full flex items-center justify-center gap-2 bg-emerald-700 hover:bg-emerald-600 text-white font-extrabold py-2 px-3 rounded-xl transition-all text-xs border border-emerald-500 shadow"
                        >
                          <ImageIcon className="w-4 h-4 text-amber-300" />
                          <span>View Uploaded Payment Screenshot</span>
                          <Eye className="w-3.5 h-3.5 text-emerald-300" />
                        </button>
                      )}
                    </div>

                    {/* Receipt Quick Actions (WhatsApp & Gmail to Customer) */}
                    {(order.customer.phone || order.customer.email) && (
                      <div className="flex flex-wrap items-center gap-2">
                        {order.customer.phone && order.customer.phone !== 'Check Razorpay Dashboard' && (
                          <a
                            href={getWhatsAppPlacedReceiptLink(order)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 bg-green-500 hover:bg-green-400 text-white text-[11px] font-bold px-3 py-1.5 rounded-full transition-all shadow-sm"
                            title={`Send WhatsApp receipt to ${order.customer.phone}`}
                          >
                            <MessageSquare className="w-3 h-3" />
                            📱 WhatsApp Receipt
                          </a>
                        )}
                        {order.customer.email && (
                          <button
                            type="button"
                            onClick={() => handleResendReceipt(order.orderId)}
                            disabled={resendingReceipt.has(order.orderId)}
                            className="inline-flex items-center gap-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-[11px] font-bold px-3 py-1.5 rounded-full transition-all shadow-sm"
                          >
                            <Mail className="w-3 h-3" />
                            {resendingReceipt.has(order.orderId) ? 'Sending…' : '📧 Send Gmail Receipt'}
                          </button>
                        )}
                      </div>
                    )}

                    {/* Action Buttons: Accept & Small Wrong Order */}
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        onClick={() => handleVerifyAndConfirm(order.orderId)}
                        disabled={isUpdating}
                        className="flex-1 flex items-center justify-center gap-2 bg-brand-600 hover:bg-brand-500 disabled:bg-slate-400 text-white font-black py-3.5 px-4 rounded-2xl shadow-md transition-all text-xs uppercase tracking-wider"
                      >
                        {isUpdating
                          ? <><RefreshCw className="w-4 h-4 animate-spin" /><span>Saving…</span></>
                          : <><CheckCircle2 className="w-4 h-4" /><span>Accept &amp; Start with Fresh Order</span></>
                        }
                      </button>

                      <button
                        type="button"
                        onClick={() => setOrderToDelete(order)}
                        disabled={isUpdating}
                        className="px-3.5 py-3.5 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-2xl font-bold text-xs flex items-center gap-1.5 transition-all active:scale-95 shrink-0"
                        title="Mark as wrong / fake order and remove"
                      >
                        <XCircle className="w-4 h-4 text-red-600" />
                        <span>Wrong</span>
                      </button>
                    </div>

                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── SECTION 2: ACTIVE ORDERS IN PROGRESS ── */}
      {activeTabSection === 'active' && (
        <div className="space-y-6">
          <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
            <span>🔄 Active Orders in Progress</span>
            <span className="text-xs bg-emerald-100 text-emerald-900 font-bold px-3 py-1 rounded-full">
              Click stage buttons to update live tracking
            </span>
          </h2>

          {activeOrders.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center text-slate-400 space-y-2 border border-slate-100 shadow-sm">
              <ChefHat className="w-12 h-12 mx-auto text-slate-300" />
              <p className="font-extrabold text-slate-700 text-base">No Active Orders in Progress</p>
              <p className="text-xs">Accept a new order to see it here.</p>
            </div>
          ) : (
            <div className="space-y-6">
              {activeOrders.map(order => {
                const isUpdating = updatingOrders.has(order.orderId);
                return (
                  <div key={order.orderId} className={`bg-white rounded-3xl p-6 shadow-swiggy border border-slate-100 space-y-5 transition-opacity ${isUpdating ? 'opacity-60' : ''}`}>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-black text-slate-900 text-lg">#{order.orderId}</span>
                          <span className="bg-emerald-600 text-white font-extrabold text-xs px-3 py-0.5 rounded-full uppercase">
                            {order.status.replace(/_/g, ' ')}
                          </span>
                          {order.utrNumber && !['CUSTOMER_CONFIRMED', 'DIRECT_UPI_PAYMENT', 'SCREENSHOT_PROVED'].includes(order.utrNumber) && (
                            <span className="bg-slate-100 text-slate-600 font-bold text-xs px-2 py-0.5 rounded-full">
                              Ref: {order.utrNumber}
                            </span>
                          )}
                          {order.paymentProof && (
                            <button
                              type="button"
                              onClick={() => setActiveScreenshot({ orderId: order.orderId, proofUrl: order.paymentProof! })}
                              className="bg-emerald-100 text-emerald-800 hover:bg-emerald-200 font-bold text-xs px-2.5 py-0.5 rounded-full flex items-center gap-1"
                            >
                              <ImageIcon className="w-3 h-3 text-emerald-600" /> View Screenshot
                            </button>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 font-bold mt-1">
                          Customer: <strong className="text-slate-900">{order.customer.name}</strong> •
                          📞 {order.customer.phone} •
                          📍 Zone: <strong className="text-brand-600">{order.area?.name || 'Standard'}</strong>
                        </p>
                      </div>
                      <div className="text-right">
                        <span className="text-2xl font-black text-slate-900">₹{order.totalAmount}</span>
                        <span className="text-xs text-slate-400 font-semibold block">Scheduled Delivery</span>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 space-y-1">
                        <span className="text-slate-400 font-medium block">Address:</span>
                        <p className="font-bold text-slate-800 leading-snug">{order.customer.address}</p>
                      </div>
                      <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 space-y-1">
                        <span className="text-slate-400 font-medium block">Items:</span>
                        <p className="font-bold text-slate-800">
                          {order.items.map(i => `${i.product.name} (${i.selectedWeightLabel}) x${i.quantity}`).join(', ')}
                        </p>
                      </div>
                    </div>

                    {/* Customer Receipt Quick Actions (WhatsApp & Gmail) */}
                    {(order.customer.phone || order.customer.email) && (
                      <div className="flex flex-wrap items-center gap-2">
                        {order.customer.phone && order.customer.phone !== 'Check Razorpay Dashboard' && (
                          <a
                            href={getWhatsAppPlacedReceiptLink(order)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 bg-green-500 hover:bg-green-400 text-white text-[11px] font-bold px-3 py-1.5 rounded-full transition-all shadow-sm"
                          >
                            <MessageSquare className="w-3 h-3" />
                            📱 WhatsApp Receipt
                          </a>
                        )}
                        {order.customer.email && (
                          <button
                            type="button"
                            onClick={() => handleResendReceipt(order.orderId)}
                            disabled={resendingReceipt.has(order.orderId)}
                            className="inline-flex items-center gap-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-[11px] font-bold px-3 py-1.5 rounded-full transition-all shadow-sm"
                          >
                            <Mail className="w-3 h-3" />
                            {resendingReceipt.has(order.orderId) ? 'Sending…' : '📧 Send Gmail Receipt'}
                          </button>
                        )}
                      </div>
                    )}

                    {/* SIMPLE CENTERED ORDER PIPELINE */}
                    <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200">
                      <OrderPipeline
                        currentStatus={order.status}
                        interactive={true}
                        disabled={isUpdating}
                        compact={true}
                        onSelectStage={(newStatus) => handleStatusChange(order.orderId, newStatus)}
                      />
                    </div>

                    <div className="space-y-2 pt-1">
                      <label className="text-[11px] font-black uppercase tracking-wider text-slate-400 block">
                        Quick Stage Actions:
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                        {(
                          [
                            { status: 'PREPARING', label: 'Preparing', icon: <ChefHat className="w-4 h-4" />, activeClass: 'bg-amber-500 text-slate-950 border-amber-600' },
                            { status: 'READY', label: 'Ready & Packed', icon: <Package className="w-4 h-4" />, activeClass: 'bg-blue-600 text-white border-blue-700' },
                            { status: 'OUT_FOR_DELIVERY', label: 'Out for Delivery', icon: <Truck className="w-4 h-4" />, activeClass: 'bg-purple-600 text-white border-purple-700' },
                            { status: 'DELIVERED', label: 'Mark Delivered', icon: <CheckCircle2 className="w-4 h-4" />, activeClass: 'bg-emerald-600 text-white border-emerald-700' },
                          ] as { status: OrderStageStatus; label: string; icon: React.ReactNode; activeClass: string }[]
                        ).map(({ status, label, icon, activeClass }) => (
                          <button
                            key={status}
                            onClick={() => handleStatusChange(order.orderId, status)}
                            disabled={isUpdating}
                            className={`p-3 rounded-2xl font-black flex items-center justify-center gap-1.5 transition-all border ${order.status === status
                              ? `${activeClass} shadow-md scale-105`
                              : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 disabled:opacity-50'
                              }`}
                          >
                            {isUpdating && order.status === status
                              ? <RefreshCw className="w-4 h-4 animate-spin" />
                              : icon
                            }
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── SECTION 3: COMPLETED ORDER HISTORY (DELIVERED TERMINAL STATUS) ── */}
      {activeTabSection === 'history' && (
        <div className="bg-white rounded-3xl p-6 shadow-swiggy border border-slate-100 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-xl font-black text-slate-900">📜 Completed Order History</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Delivered orders are permanently archived here. Status is terminal and cannot be moved backward.
              </p>
            </div>
            <span className="bg-emerald-100 text-emerald-800 font-extrabold text-xs px-3 py-1 rounded-full">
              {historyOrders.length} Delivered
            </span>
          </div>

          {historyOrders.length === 0 ? (
            <p className="text-xs text-slate-400 italic py-8 text-center">No completed orders archived yet.</p>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {historyOrders.map(order => {
                const isResending = resendingReceipt.has(order.orderId);
                const emailSent = order.receiptEmailSent === true || order.receiptEmailStatus === 'SENT';
                const emailFailed = order.receiptEmailStatus === 'FAILED';

                return (
                  <div key={order.orderId} className="py-4 flex flex-col gap-3">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-black text-slate-900 text-sm">#{order.orderId} — {order.customer.name}</span>
                          <span className="text-slate-500 font-medium">(Phone: {order.customer.phone})</span>
                          {order.utrNumber && !['CUSTOMER_CONFIRMED', 'DIRECT_UPI_PAYMENT', 'SCREENSHOT_PROVED'].includes(order.utrNumber) && (
                            <span className="bg-slate-100 text-slate-600 font-mono text-[10px] px-2 py-0.5 rounded">
                              Ref: {order.utrNumber}
                            </span>
                          )}
                          {order.paymentProof && (
                            <button
                              type="button"
                              onClick={() => setActiveScreenshot({ orderId: order.orderId, proofUrl: order.paymentProof! })}
                              className="text-emerald-700 hover:text-emerald-900 underline text-[11px] font-bold flex items-center gap-0.5"
                            >
                              <ImageIcon className="w-3 h-3" /> Screenshot Proof
                            </button>
                          )}
                        </div>
                        <p className="text-slate-600 text-xs font-medium">
                          Address: {order.customer.address}
                        </p>
                        <p className="text-slate-400 text-[11px]">
                          Items: {order.items.map(i => `${i.product.name} (${i.selectedWeightLabel})`).join(', ')}
                        </p>
                        {order.customer.email && (
                          <p className="text-slate-400 text-[11px] flex items-center gap-1">
                            <Mail className="w-3 h-3" />
                            {order.customer.email}
                          </p>
                        )}
                      </div>

                      <div className="text-right shrink-0 space-y-2">
                        <span className="font-black text-emerald-600 text-lg block">₹{order.totalAmount}</span>
                        <span className="bg-emerald-600 text-white text-[10px] font-extrabold px-3 py-0.5 rounded-full inline-block uppercase tracking-wider">
                          ✅ DELIVERED
                        </span>
                      </div>
                    </div>

                    {/* ── Receipt Email Status Badge ── */}
                    <div className="flex items-center gap-2 flex-wrap">
                      {emailSent ? (
                        <span className="inline-flex items-center gap-1.5 bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-bold px-3 py-1 rounded-full">
                          <Mail className="w-3 h-3" />
                          📧 Receipt Sent
                          {order.receiptEmailSentAt && (
                            <span className="text-emerald-500 font-normal ml-0.5">
                              · {new Date(order.receiptEmailSentAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'short' })}
                            </span>
                          )}
                        </span>
                      ) : emailFailed ? (
                        <>
                          <span className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 text-red-700 text-[11px] font-bold px-3 py-1 rounded-full">
                            <AlertCircle className="w-3 h-3" />
                            📧 Receipt Failed
                            {order.receiptEmailError && (
                              <span className="text-red-400 font-normal ml-0.5 max-w-[180px] truncate" title={order.receiptEmailError}>
                                · {order.receiptEmailError}
                              </span>
                            )}
                          </span>
                          <button
                            onClick={() => handleResendReceipt(order.orderId)}
                            disabled={isResending}
                            className="inline-flex items-center gap-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-white text-[11px] font-bold px-3 py-1 rounded-full transition-all"
                          >
                            {isResending
                              ? <RefreshCw className="w-3 h-3 animate-spin" />
                              : <RotateCcw className="w-3 h-3" />
                            }
                            {isResending ? 'Sending…' : '🔄 Retry Receipt'}
                          </button>
                        </>
                      ) : (
                        <>
                          <span className="inline-flex items-center gap-1.5 bg-slate-100 border border-slate-200 text-slate-500 text-[11px] font-semibold px-3 py-1 rounded-full">
                            <Mail className="w-3 h-3" />
                            Receipt Not Sent
                          </span>
                          {order.customer.email && (
                            <button
                              onClick={() => handleResendReceipt(order.orderId)}
                              disabled={isResending}
                              className="inline-flex items-center gap-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-[11px] font-bold px-3 py-1 rounded-full transition-all"
                            >
                              {isResending
                                ? <RefreshCw className="w-3 h-3 animate-spin" />
                                : <Mail className="w-3 h-3" />
                              }
                              {isResending ? 'Sending…' : '📧 Send Receipt'}
                            </button>
                          )}
                        </>
                      )}

                      {/* ── WhatsApp Receipt Button — 1-click sends receipt to customer's phone ── */}
                      {order.customer.phone && (
                        <a
                          href={getWhatsAppDeliveredReceiptLink(order)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 bg-green-500 hover:bg-green-400 text-white text-[11px] font-bold px-3 py-1 rounded-full transition-all"
                          title={`Send delivery receipt to ${order.customer.phone} via WhatsApp`}
                        >
                          <MessageSquare className="w-3 h-3" />
                          📱 WhatsApp Receipt
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── SECTION 4: ROUTE GROUPING ── */}
      {activeTabSection === 'route-grouping' && (
        <div className="space-y-6">
          <h2 className="text-xl font-black text-slate-900">🗺️ Route Delivery Grouping (Hayathnagar ➔ IBPM)</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {DELIVERY_AREAS.map(area => {
              const areaOrders = orders.filter(o => o.area?.name === area.name);
              return (
                <div key={area.id} className="bg-white p-5 rounded-3xl border border-slate-100 shadow-sm space-y-3">
                  <div className="flex justify-between items-center border-b border-slate-100 pb-2">
                    <span className="font-extrabold text-slate-900 text-sm">{area.name} Zone</span>
                    <span className="text-xs font-black bg-brand-500 text-white px-2.5 py-0.5 rounded-full">
                      {areaOrders.length}
                    </span>
                  </div>
                  {areaOrders.length === 0 ? (
                    <p className="text-[11px] text-slate-400 italic">No orders for this area.</p>
                  ) : (
                    <div className="space-y-2 text-xs">
                      {areaOrders.map(o => (
                        <div key={o.orderId} className="bg-slate-50 p-2.5 rounded-xl border border-slate-100 flex justify-between items-center">
                          <div>
                            <span className="font-bold text-slate-800 block">{o.customer.name} (#{o.orderId})</span>
                            <span className="text-[10px] text-slate-500 font-semibold">{o.status}</span>
                          </div>
                          <span className="text-brand-600 font-bold">₹{o.totalAmount}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── SECTION 5: ANALYTICS & REVIEWS ── */}
      {activeTabSection === 'analytics' && (() => {
        const deliveredOrders = orders.filter(o => o.status === 'DELIVERED');
        const totalDeliveredRevenue = deliveredOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
        const totalGrossOrdersValue = orders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);

        // Product leaderboard
        const productStats: Record<string, { qty: number; revenue: number }> = {};
        orders.forEach(o => {
          (o.items || []).forEach(it => {
            const name = it.product?.name || 'Item';
            if (!productStats[name]) productStats[name] = { qty: 0, revenue: 0 };
            productStats[name].qty += it.quantity || 1;
            productStats[name].revenue += (it.unitPrice || 0) * (it.quantity || 1);
          });
        });
        const topProducts = Object.entries(productStats)
          .sort((a, b) => b[1].qty - a[1].qty)
          .slice(0, 6);

        // Area distribution
        const areaStats: Record<string, number> = {};
        orders.forEach(o => {
          const a = o.area?.name || 'Unknown';
          areaStats[a] = (areaStats[a] || 0) + 1;
        });
        const sortedAreas = Object.entries(areaStats).sort((a, b) => b[1] - a[1]);

        // Customer Reviews
        const reviews = orders
          .filter(o => o.review && o.review.rating)
          .map(o => ({
            orderId: o.orderId,
            customerName: o.customer.name,
            rating: o.review!.rating,
            comment: o.review!.comment,
            date: o.review!.submittedAt || o.createdAt,
          }));

        const avgRating = reviews.length > 0
          ? (reviews.reduce((s, r) => s + r.rating, 0) / reviews.length).toFixed(1)
          : '4.9';

        return (
          <div className="space-y-8">
            <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
              <BarChart3 className="w-5 h-5 text-brand-500" />
              <span>Business Performance &amp; Customer Ratings</span>
            </h2>

            {/* Stat Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-gradient-to-br from-emerald-50 to-teal-50 border border-emerald-200 rounded-3xl p-5 shadow-sm space-y-1">
                <span className="text-[11px] font-bold text-emerald-800 uppercase tracking-wider block">Delivered Revenue</span>
                <p className="text-2xl sm:text-3xl font-black text-emerald-950">₹{totalDeliveredRevenue}</p>
                <p className="text-[11px] text-emerald-700 font-medium">From {deliveredOrders.length} completed orders</p>
              </div>

              <div className="bg-gradient-to-br from-orange-50 to-amber-50 border border-orange-200 rounded-3xl p-5 shadow-sm space-y-1">
                <span className="text-[11px] font-bold text-orange-800 uppercase tracking-wider block">Total Orders</span>
                <p className="text-2xl sm:text-3xl font-black text-orange-950">{orders.length}</p>
                <p className="text-[11px] text-orange-700 font-medium">₹{totalGrossOrdersValue} total pipeline</p>
              </div>

              <div className="bg-gradient-to-br from-blue-50 to-indigo-50 border border-blue-200 rounded-3xl p-5 shadow-sm space-y-1">
                <span className="text-[11px] font-bold text-blue-800 uppercase tracking-wider block">Active Pipeline</span>
                <p className="text-2xl sm:text-3xl font-black text-blue-950">{newOrders.length + activeOrders.length}</p>
                <p className="text-[11px] text-blue-700 font-medium">{newOrders.length} new · {activeOrders.length} in cooking</p>
              </div>

              <div className="bg-gradient-to-br from-amber-50 to-yellow-50 border border-amber-200 rounded-3xl p-5 shadow-sm space-y-1">
                <span className="text-[11px] font-bold text-amber-800 uppercase tracking-wider block">Customer Satisfaction</span>
                <div className="flex items-center gap-1.5 py-0.5">
                  <p className="text-2xl sm:text-3xl font-black text-amber-950">{avgRating}</p>
                  <Star className="w-6 h-6 text-amber-500 fill-amber-400" />
                </div>
                <p className="text-[11px] text-amber-700 font-medium">{reviews.length} customer review{reviews.length === 1 ? '' : 's'}</p>
              </div>
            </div>

            {/* Middle Section: Top Products & Area Distribution */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">

              {/* Top Products */}
              <div className="bg-white rounded-3xl p-6 shadow-swiggy border border-slate-100 space-y-4">
                <h3 className="font-extrabold text-slate-900 text-sm flex items-center gap-2 border-b border-slate-100 pb-3">
                  <Award className="w-4 h-4 text-amber-500" />
                  Top Best-Selling Products
                </h3>
                {topProducts.length === 0 ? (
                  <p className="text-xs text-slate-400 italic">No product sales data yet.</p>
                ) : (
                  <div className="space-y-3">
                    {topProducts.map(([name, data], idx) => (
                      <div key={name} className="flex items-center justify-between text-xs p-3 rounded-2xl bg-slate-50 border border-slate-100">
                        <div className="flex items-center gap-3">
                          <span className={`w-6 h-6 rounded-full flex items-center justify-center font-black text-xs ${idx === 0 ? 'bg-amber-400 text-slate-950' : idx === 1 ? 'bg-slate-300 text-slate-900' : 'bg-orange-100 text-orange-900'
                            }`}>
                            #{idx + 1}
                          </span>
                          <div>
                            <span className="font-bold text-slate-900 text-sm block">{name}</span>
                            <span className="text-[10px] text-slate-500">{data.qty} units sold</span>
                          </div>
                        </div>
                        <span className="font-black text-emerald-700 text-sm">₹{data.revenue}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Area Distribution */}
              <div className="bg-white rounded-3xl p-6 shadow-swiggy border border-slate-100 space-y-4">
                <h3 className="font-extrabold text-slate-900 text-sm flex items-center gap-2 border-b border-slate-100 pb-3">
                  <TrendingUp className="w-4 h-4 text-brand-500" />
                  Delivery Volume by Area
                </h3>
                {sortedAreas.length === 0 ? (
                  <p className="text-xs text-slate-400 italic">No area data yet.</p>
                ) : (
                  <div className="space-y-2.5">
                    {sortedAreas.map(([area, count]) => {
                      const pct = Math.round((count / orders.length) * 100);
                      return (
                        <div key={area} className="space-y-1">
                          <div className="flex justify-between text-xs font-bold">
                            <span className="text-slate-800">{area}</span>
                            <span className="text-brand-600">{count} orders ({pct}%)</span>
                          </div>
                          <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                            <div className="bg-brand-500 h-full rounded-full transition-all" style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

            </div>

            {/* Customer Reviews Section */}
            <div className="bg-white rounded-3xl p-6 sm:p-8 shadow-swiggy border border-slate-100 space-y-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-4">
                <div>
                  <h3 className="font-extrabold text-slate-900 text-base flex items-center gap-2">
                    <MessageSquare className="w-5 h-5 text-amber-500" />
                    Customer Reviews &amp; Star Ratings
                  </h3>
                  <p className="text-xs text-slate-400">Ratings submitted by customers after order delivery</p>
                </div>
                <div className="flex items-center gap-1.5 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-2xl">
                  <Star className="w-4 h-4 text-amber-500 fill-amber-400" />
                  <span className="font-black text-amber-900 text-sm">{avgRating} / 5.0</span>
                </div>
              </div>

              {reviews.length === 0 ? (
                <div className="text-center py-10 text-slate-400 space-y-2">
                  <Star className="w-10 h-10 mx-auto text-slate-300" />
                  <p className="font-bold text-slate-700 text-sm">No Customer Reviews Yet</p>
                  <p className="text-xs text-slate-400">
                    When customers receive their DELIVERED orders, they can submit star ratings on the tracking page.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {reviews.map(r => (
                    <div key={r.orderId} className="p-4 rounded-2xl bg-amber-50/50 border border-amber-200/80 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-900 text-xs">{r.customerName}</span>
                        <span className="text-[10px] text-slate-400 font-mono">#{r.orderId}</span>
                      </div>
                      <div className="flex items-center gap-0.5">
                        {[1, 2, 3, 4, 5].map(s => (
                          <Star
                            key={s}
                            className={`w-4 h-4 ${s <= r.rating ? 'text-amber-400 fill-amber-400' : 'text-slate-300'
                              }`}
                          />
                        ))}
                      </div>
                      {r.comment && (
                        <p className="text-xs text-slate-700 italic bg-white/70 p-2.5 rounded-xl border border-amber-100">
                          "{r.comment}"
                        </p>
                      )}
                      <p className="text-[10px] text-slate-400">
                        {new Date(r.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>

          </div>
        );
      })()}

      {/* ── PAYMENT PROOF SCREENSHOT LIGHTBOX MODAL ── */}
      {activeScreenshot && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 transition-all"
          onClick={() => setActiveScreenshot(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-2xl w-full max-h-[90vh] overflow-hidden shadow-2xl border border-slate-200 flex flex-col animate-in fade-in zoom-in duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 sm:p-5 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center border border-emerald-500/30">
                  <ImageIcon className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-extrabold text-sm sm:text-base text-white flex items-center gap-2">
                    <span>Payment Proof Screenshot</span>
                    <span className="text-xs font-mono font-bold bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded-lg border border-emerald-500/30">
                      #{activeScreenshot.orderId}
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-400">Customer uploaded screenshot proof for verification</p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setActiveScreenshot(null)}
                className="w-9 h-9 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white flex items-center justify-center transition-all"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Image Body */}
            <div className="p-4 sm:p-6 bg-slate-100/70 overflow-auto max-h-[calc(90vh-140px)] flex items-center justify-center">
              <img
                src={activeScreenshot.proofUrl}
                alt={`Payment screenshot for order ${activeScreenshot.orderId}`}
                className="max-w-full max-h-[70vh] object-contain rounded-2xl shadow-lg border border-slate-200 bg-white"
              />
            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-white border-t border-slate-100 flex items-center justify-between gap-3">
              <a
                href={activeScreenshot.proofUrl}
                target="_blank"
                rel="noopener noreferrer"
                download={`payment-screenshot-${activeScreenshot.orderId}.jpg`}
                className="text-xs font-bold text-slate-700 hover:text-brand-600 flex items-center gap-1.5 px-3 py-2 rounded-xl hover:bg-slate-50 transition-all border border-slate-200"
              >
                <Eye className="w-4 h-4" />
                <span>Open Full Image</span>
              </a>

              <button
                type="button"
                onClick={() => setActiveScreenshot(null)}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-all shadow"
              >
                Close Preview
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── WRONG ORDER / REMOVE CONFIRMATION MODAL ── */}
      {orderToDelete && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 space-y-4 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150">
            <div className="w-12 h-12 rounded-2xl bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <XCircle className="w-7 h-7" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="text-lg font-black text-slate-900">Remove Wrong Order?</h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                Order <strong className="text-slate-800 font-mono">#{orderToDelete.orderId}</strong> from <strong className="text-slate-800">{orderToDelete.customer.name}</strong> (₹{orderToDelete.totalAmount}) will be removed.
              </p>
            </div>
            <div className="flex items-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => setOrderToDelete(null)}
                disabled={isDeletingOrder}
                className="flex-1 py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition-all"
              >
                Keep Order
              </button>
              <button
                type="button"
                onClick={() => handleDeleteSingleOrder(orderToDelete.orderId)}
                disabled={isDeletingOrder}
                className="flex-1 py-3 px-4 bg-red-600 hover:bg-red-500 text-white font-black text-xs rounded-xl shadow-lg shadow-red-600/30 transition-all flex items-center justify-center gap-1.5"
              >
                {isDeletingOrder ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                <span>{isDeletingOrder ? 'Removing…' : 'Yes, Wrong Order'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* ── COUPONS SECTION ── */}
      {activeTabSection === 'coupons' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
              <span>🎟️ Loyalty Coupons</span>
              <span className="text-xs bg-amber-100 text-amber-900 font-bold px-3 py-1 rounded-full">
                Auto-generated after 1 delivered order
              </span>
            </h2>
            <div className="flex items-center gap-2">
              <span className="hidden sm:inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg">
                ⚡ Auto Email Reminders Active (10d & 2d)
              </span>
              <button
                onClick={() => {
                  setCouponsLoading(true);
                  fetch(`${API_BASE}/api/coupons`)
                    .then(r => r.json())
                    .then(data => { setCoupons(Array.isArray(data) ? data : []); setCouponsLoading(false); })
                    .catch(() => setCouponsLoading(false));
                }}
                className="flex items-center gap-1.5 text-xs font-bold bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 px-3 py-2 rounded-xl transition-all"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${couponsLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          {/* How it works banner */}
          <div className="bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200 rounded-2xl p-4 text-xs text-amber-900 space-y-1">
            <p className="font-extrabold text-sm text-amber-950">🔄 How Loyalty Coupons Work</p>
            <p>When an order is marked as <strong>DELIVERED</strong>, the system automatically:</p>
            <ol className="list-decimal pl-4 space-y-0.5 font-semibold">
              <li>Generates a unique coupon code (e.g., <code className="font-mono bg-amber-100 px-1 rounded">THANK4114ABCD</code>)</li>
              <li>Sends it to the customer via email with instructions</li>
              <li>Gives <strong>5% off</strong> their next order (min bill ₹200) — single use only</li>
              <li>Expires in 1 month (30 days)</li>
            </ol>
          </div>

          {/* Manual Coupon Creation Form */}
          <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100 space-y-4">
            <h3 className="font-extrabold text-slate-900 text-sm border-b border-slate-100 pb-2">➕ Create Manual Coupon</h3>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Coupon Code *</label>
                <input
                  type="text"
                  placeholder="e.g. SPECIAL20"
                  value={couponForm.code}
                  onChange={e => setCouponForm(p => ({ ...p, code: e.target.value.toUpperCase() }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-mono font-bold focus:outline-none focus:border-brand-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Discount Type</label>
                <select
                  value={couponForm.discountType}
                  onChange={e => setCouponForm(p => ({ ...p, discountType: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-brand-500"
                >
                  <option value="percent">Percent (%)</option>
                  <option value="flat">Flat (₹)</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Discount Value *</label>
                <input
                  type="number"
                  placeholder="10"
                  value={couponForm.discountValue}
                  onChange={e => setCouponForm(p => ({ ...p, discountValue: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-brand-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Min Order (₹)</label>
                <input
                  type="number"
                  placeholder="0"
                  value={couponForm.minOrderValue}
                  onChange={e => setCouponForm(p => ({ ...p, minOrderValue: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-brand-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Expiry Date</label>
                <input
                  type="date"
                  value={couponForm.expiresAt}
                  onChange={e => setCouponForm(p => ({ ...p, expiresAt: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-brand-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Usage Limit</label>
                <select
                  value={couponForm.isSingleUse ? 'single' : 'unlimited'}
                  onChange={e => setCouponForm(p => ({ ...p, isSingleUse: e.target.value === 'single' }))}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-brand-500"
                >
                  <option value="single">1-Time Use</option>
                  <option value="unlimited">Unlimited Uses</option>
                </select>
              </div>
              <div className="flex items-end col-span-2 sm:col-span-3">
                <button
                  disabled={couponFormLoading || !couponForm.code.trim() || !couponForm.discountValue}
                  onClick={async () => {
                    setCouponFormLoading(true);
                    try {
                      const res = await fetch(`${API_BASE}/api/coupons`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(couponForm),
                      });
                      const data = await res.json();
                      if (res.ok && data.success) {
                        showToast(`🎟️ Coupon ${couponForm.code} created!`);
                        setCouponForm({ code: '', discountValue: '5', discountType: 'percent', minOrderValue: '0', expiresAt: '', isSingleUse: true });
                        // Refresh list
                        const r2 = await fetch(`${API_BASE}/api/coupons`);
                        setCoupons(await r2.json());
                      } else {
                        showToast(`❌ ${data.error || 'Failed to create coupon'}`);
                      }
                    } catch { showToast('❌ Network error'); }
                    setCouponFormLoading(false);
                  }}
                  className="w-full bg-brand-500 hover:bg-brand-600 disabled:opacity-50 text-white font-black text-xs py-2.5 px-4 rounded-xl transition-all"
                >
                  {couponFormLoading ? '...' : '+ Create'}
                </button>
              </div>
            </div>
          </div>

          {/* Coupons List */}
          <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100 space-y-3">
            <h3 className="font-extrabold text-slate-900 text-sm border-b border-slate-100 pb-2">
              All Coupons ({coupons.length})
            </h3>
            {couponsLoading ? (
              <div className="text-center py-8 text-slate-400">
                <RefreshCw className="w-8 h-8 mx-auto animate-spin text-amber-400 mb-2" />
                <p className="text-xs font-semibold">Loading coupons...</p>
              </div>
            ) : coupons.length === 0 ? (
              <div className="text-center py-10 space-y-2">
                <p className="text-3xl">🎟️</p>
                <p className="text-xs text-slate-500 font-semibold">No coupons yet. Mark an order as DELIVERED to auto-generate the first loyalty coupon!</p>
              </div>
            ) : (
              <div className="space-y-2">
                {coupons.map((c: any, i: number) => (
                  <div key={c.code || i} className={`flex items-center justify-between p-3 rounded-2xl border text-xs ${c.isUsed ? 'bg-slate-50 border-slate-100 opacity-60' :
                    !c.isActive ? 'bg-red-50 border-red-100' :
                      'bg-emerald-50 border-emerald-100'
                    }`}>
                    <div className="flex items-center gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-black font-mono text-sm text-slate-900 tracking-widest">{c.code}</p>
                          {(c.isSingleUse === false || c.code === 'MEGHANAPJR') && (
                            <span className="text-[10px] font-black bg-indigo-100 text-indigo-800 px-2 py-0.5 rounded-full">
                              ♾️ Unlimited{c.usageCount ? ` (${c.usageCount} used)` : ''}
                            </span>
                          )}
                        </div>
                        <p className="text-slate-500 font-semibold">
                          {c.discountType === 'percent' ? `${c.discountValue}% off` : `₹${c.discountValue} off`}
                          {c.minOrderValue > 0 ? ` • Min ₹${c.minOrderValue}` : ''}
                          {c.expiresAt ? ` • Exp: ${new Date(c.expiresAt).toLocaleDateString('en-IN')}` : ''}
                        </p>
                        {c.createdForPhone && (
                          <p className="text-slate-400 font-medium">For: {c.createdForPhone} {c.createdForOrderId ? `(Order #${c.createdForOrderId})` : ''}</p>
                        )}
                        {c.isUsed && c.usedInOrderId && (
                          <p className="text-slate-400 font-medium">Used in Order #{c.usedInOrderId}</p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {/* Status badge */}
                      <span className={`font-black px-2.5 py-1 rounded-full ${c.isUsed ? 'bg-slate-200 text-slate-600' :
                        !c.isActive ? 'bg-red-100 text-red-700' :
                          'bg-emerald-100 text-emerald-700'
                        }`}>
                        {c.isUsed ? '✓ Used' : c.isActive ? '● Active' : '○ Disabled'}
                      </span>
                      {/* Toggle enable/disable */}
                      {!c.isUsed && (
                        <button
                          onClick={async () => {
                            await fetch(`${API_BASE}/api/coupons/${c.code}/toggle`, { method: 'PUT' });
                            const r2 = await fetch(`${API_BASE}/api/coupons`);
                            setCoupons(await r2.json());
                            showToast(`Coupon ${c.code} ${c.isActive ? 'disabled' : 'enabled'}.`);
                          }}
                          className={`px-2.5 py-1 rounded-xl font-bold transition-all ${c.isActive
                            ? 'bg-orange-100 text-orange-700 hover:bg-orange-200'
                            : 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'
                            }`}
                        >
                          {c.isActive ? 'Disable' : 'Enable'}
                        </button>
                      )}
                      {/* Delete */}
                      <button
                        onClick={async () => {
                          if (!confirm(`Delete coupon ${c.code}?`)) return;
                          await fetch(`${API_BASE}/api/coupons/${c.code}`, { method: 'DELETE' });
                          const r2 = await fetch(`${API_BASE}/api/coupons`);
                          setCoupons(await r2.json());
                          showToast(`🗑️ Coupon ${c.code} deleted.`);
                        }}
                        className="p-1.5 text-slate-400 hover:text-red-500 transition-colors rounded-lg hover:bg-red-50"
                        title="Delete coupon"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

    </div>
  );
};
