import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { Product, PRODUCTS } from '../data/products';
import { DELIVERY_AREAS, DeliveryArea } from '../data/deliveryAreas';
import { getNextDeliverySaturday, CalculatedDeliveryDate } from '../utils/deliveryCalculator';


const API_BASE = (import.meta.env.VITE_API_BASE as string) || 'https://swagrroha-foods.onrender.com';

export interface CartItem {
  cartItemId: string;
  product: Product;
  selectedWeightLabel: string;
  unitPrice: number;
  quantity: number;
}

export interface CustomerDetails {
  name: string;
  phone: string;
  email: string;
  areaId: string;
  address: string;
}

export type OrderStageStatus = 'PLACED' | 'CONFIRMED' | 'PREPARING' | 'READY' | 'OUT_FOR_DELIVERY' | 'DELIVERED';
export type PaymentVerificationStatus = 'PENDING_VERIFICATION' | 'VERIFIED_PAID' | 'PAID_VIA_UPI' | 'REJECTED';

export interface PlacedOrder {
  orderId: string;
  customer: CustomerDetails;
  area: DeliveryArea;
  items: CartItem[];
  subtotal: number;
  deliveryCharge: number;
  couponCode?: string;
  couponDiscount?: number;
  totalAmount: number;
  deliveryDate: CalculatedDeliveryDate;
  status: OrderStageStatus;
  paymentStatus: PaymentVerificationStatus;
  utrNumber?: string;
  paymentProof?: string;
  paymentMethod?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  paidAt?: string;
  createdAt: string;
  receiptEmailSent?: boolean;
  receiptEmailSentAt?: string | null;
  receiptEmailStatus?: string | null;
  receiptEmailError?: string | null;
  rewardCouponCode?: string;
  review?: { rating: number; comment?: string; submittedAt?: string };
}



interface CartContextType {
  cart: CartItem[];
  addToCart: (product: Product, weightLabel: string, qty?: number) => void;
  removeFromCart: (cartItemId: string) => void;
  updateQuantity: (cartItemId: string, newQty: number) => void;
  clearCart: () => void;
  
  selectedArea: DeliveryArea;
  setSelectedAreaById: (areaId: string) => void;


  
  subtotal: number;
  deliveryCharge: number;
  originalDeliveryCharge: number;
  isFreeDelivery: boolean;
  grandTotal: number;

  // Coupon
  appliedCoupon: { code: string; discountAmount: number; discountType: string; discountValue: number; isSingleUse?: boolean } | null;
  couponDiscount: number;
  couponInput: string;
  setCouponInput: (v: string) => void;
  couponError: string;
  couponLoading: boolean;
  applyCoupon: () => Promise<void>;
  removeCoupon: () => void;
  earnedCouponCode: string | null;
  setEarnedCouponCode: (c: string | null) => void;
  
  activeTab: 'home' | 'products' | 'cart' | 'checkout' | 'payment' | 'confirmation' | 'track' | 'admin';
  setActiveTab: (tab: 'home' | 'products' | 'cart' | 'checkout' | 'payment' | 'confirmation' | 'track' | 'admin') => void;
  
  customerDetails: CustomerDetails;
  setCustomerDetails: React.Dispatch<React.SetStateAction<CustomerDetails>>;
  
  currentOrder: PlacedOrder | null;
  setCurrentOrder: (order: PlacedOrder | null) => void;
  
  // All Orders Store (Shared between Customer & Owner)
  allOrders: PlacedOrder[];
  addOrder: (order: PlacedOrder, options?: { alreadySavedOnServer?: boolean; rewardCouponCode?: string | null }) => Promise<{ success: boolean; message?: string }>;
  deleteOrder: (orderId: string, adminToken?: string) => Promise<{ success: boolean; message: string }>;
  clearAllOrders: (adminToken?: string) => Promise<{ success: boolean; message: string }>;

  deliveryDateInfo: CalculatedDeliveryDate;
  
  // Owner Auth & Security
  adminToken: string | null;
  adminEmail: string | null;
  loginAdmin: (email: string, pass: string) => Promise<boolean>;
  logoutAdmin: () => void;
  updateOrderStatus: (orderId: string, newStatus: OrderStageStatus, newPaymentStatus?: PaymentVerificationStatus) => Promise<boolean>;
  
  resendReceiptEmail: (orderId: string) => Promise<{ success: boolean; message: string }>;
  submitReview: (orderId: string, rating: number, comment?: string) => Promise<{ success: boolean; message: string }>;
  fetchLiveRating: () => Promise<{ averageRating: number; count: number; hasRealData: boolean }>;

  // Live Tracking Lookup
  trackedOrder: PlacedOrder | null;
  fetchOrderForTracking: (query: string) => Promise<PlacedOrder | null>;

  toastMessage: string | null;
  isCartToast: boolean;
  showToast: (msg: string, isCartAction?: boolean) => void;
  clearToast: () => void;
}

const CartContext = createContext<CartContextType | undefined>(undefined);

// Helper to re-sync cart items to current PRODUCTS prices
function syncCartItemWithProducts(item: CartItem): CartItem {
  const liveProd = PRODUCTS.find(p => p.id === item.product?.id || p.name.toLowerCase() === item.product?.name?.toLowerCase());
  if (!liveProd) return item;
  const weightOpt = liveProd.weightOptions.find(w => w.label === item.selectedWeightLabel) || liveProd.weightOptions[0];
  const multiplier = weightOpt ? weightOpt.multiplier : 1;
  const newUnitPrice = Math.round(liveProd.basePrice * multiplier);
  return {
    ...item,
    product: liveProd,
    unitPrice: newUnitPrice,
  };
}

// Helper to re-sync order items and recalculate total
function syncOrderWithProducts(order: PlacedOrder): PlacedOrder {
  if (!order || !Array.isArray(order.items)) return order;
  let subtotal = 0;
  const syncedItems = order.items.map(item => {
    const pName = item.product?.name || (item as any).name || (item as any).productName || '';
    const liveProd = PRODUCTS.find(p => p.id === item.product?.id || p.name.toLowerCase() === pName.toLowerCase());
    const weightOpt = liveProd?.weightOptions?.find(w => w.label === item.selectedWeightLabel) || liveProd?.weightOptions?.[0];
    const multiplier = weightOpt ? weightOpt.multiplier : 1;
    const unitPrice = liveProd ? Math.round(liveProd.basePrice * multiplier) : (item.unitPrice || 0);
    const qty = item.quantity || 1;
    subtotal += unitPrice * qty;
    return {
      ...item,
      product: liveProd || item.product,
      unitPrice,
    };
  });
  const deliveryCharge = order.deliveryCharge || 0;
  const couponDiscount = order.couponDiscount || 0;
  const totalAmount = Math.max(0, subtotal + deliveryCharge - couponDiscount);
  return {
    ...order,
    items: syncedItems,
    subtotal,
    totalAmount,
  };
}

export const CartProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [cart, setCart] = useState<CartItem[]>(() => {
    const saved = localStorage.getItem('swagrooha_cart');
    if (!saved) return [];
    try {
      const parsed: CartItem[] = JSON.parse(saved);
      return parsed.map(syncCartItemWithProducts);
    } catch {
      return [];
    }
  });

  const [selectedArea, setSelectedArea] = useState<DeliveryArea>(() => {
    const savedId = localStorage.getItem('swagrooha_area');
    const found = DELIVERY_AREAS.find(a => a.id === savedId);
    return found || DELIVERY_AREAS[4]; // Default LB Nagar
  });

  const [activeTab, setActiveTabState] = useState<'home' | 'products' | 'cart' | 'checkout' | 'payment' | 'confirmation' | 'track' | 'admin'>(() => {
    if (typeof window !== 'undefined') {
      const path = window.location.pathname.toLowerCase();
      const p = window.location.search.toLowerCase();
      const h = window.location.hash.toLowerCase();
      if (path.includes('admin') || p.includes('admin') || p.includes('owner') || h.includes('admin') || h.includes('owner')) {
        return 'admin';
      }
      if (path.includes('track') || p.includes('orderid') || p.includes('track') || h.includes('track')) {
        return 'track';
      }
      if (path.includes('cart') || h.includes('cart')) {
        return 'cart';
      }
      if (path.includes('products') || path.includes('menu') || h.includes('products') || h.includes('menu')) {
        return 'products';
      }
    }
    return 'home';
  });

  useEffect(() => {
    const handleLocationChange = () => {
      const path = window.location.pathname.toLowerCase();
      const p = window.location.search.toLowerCase();
      const h = window.location.hash.toLowerCase();
      if (path.includes('admin') || p.includes('admin') || p.includes('owner') || h.includes('admin') || h.includes('owner')) {
        setActiveTabState('admin');
      } else if (path.includes('track') || p.includes('orderid') || p.includes('track') || h.includes('track')) {
        setActiveTabState('track');
      } else if (path.includes('cart') || h.includes('cart')) {
        setActiveTabState('cart');
      } else if (path.includes('products') || path.includes('menu') || h.includes('products') || h.includes('menu')) {
        setActiveTabState('products');
      }
    };
    window.addEventListener('popstate', handleLocationChange);
    return () => window.removeEventListener('popstate', handleLocationChange);
  }, []);

  const setActiveTab = useCallback((tab: 'home' | 'products' | 'cart' | 'checkout' | 'payment' | 'confirmation' | 'track' | 'admin') => {
    setActiveTabState(tab);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  }, []);

  const [customerDetails, setCustomerDetails] = useState<CustomerDetails>(() => {
    const saved = localStorage.getItem('swagrooha_customer');
    return saved ? JSON.parse(saved) : { name: '', phone: '', email: '', areaId: selectedArea.id, address: '' };
  });

  const [currentOrder, setCurrentOrder] = useState<PlacedOrder | null>(null);

  // Persistent Store for All Placed Orders
  const [allOrders, setAllOrders] = useState<PlacedOrder[]>(() => {
    const saved = localStorage.getItem('swagrooha_all_orders');
    if (!saved) return [];
    try {
      const parsed: PlacedOrder[] = JSON.parse(saved);
      return parsed.map(syncOrderWithProducts);
    } catch {
      return [];
    }
  });

  const [trackedOrder, setTrackedOrder] = useState<PlacedOrder | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isCartToast, setIsCartToast] = useState<boolean>(false);



  // Calculation of Subtotal & Delivery
  const subtotal = cart.reduce((acc, item) => acc + (item.unitPrice * item.quantity), 0);
  const totalItemCount = cart.reduce((acc, item) => acc + item.quantity, 0);
  const isFreeDelivery = totalItemCount >= 3; // Free delivery when 3 or more items are ordered
  const originalDeliveryCharge = cart.length > 0 ? selectedArea.charge : 0;
  const deliveryCharge = isFreeDelivery ? 0 : (cart.length > 0 ? selectedArea.charge : 0);

  // Coupon state
  const [appliedCoupon, setAppliedCoupon] = useState<{ code: string; discountAmount: number; discountType: string; discountValue: number; isSingleUse?: boolean } | null>(null);
  const [couponInput, setCouponInput] = useState('');
  const [couponError, setCouponError] = useState('');
  const [couponLoading, setCouponLoading] = useState(false);
  const [earnedCouponCode, setEarnedCouponCode] = useState<string | null>(() => localStorage.getItem('swagrooha_earned_coupon'));

  // Dynamic discount calculation based on total WITH delivery charge (not individual items only)
  const billTotalWithDelivery = subtotal + deliveryCharge;
  const couponDiscount = appliedCoupon
    ? (appliedCoupon.discountType === 'percent'
        ? Math.round((billTotalWithDelivery * appliedCoupon.discountValue) / 100)
        : Math.min(appliedCoupon.discountAmount, billTotalWithDelivery))
    : 0;

  const grandTotal = Math.max(0, billTotalWithDelivery - couponDiscount);

  // Owner Auth State
  const [adminToken, setAdminToken] = useState<string | null>(() => localStorage.getItem('swagrooha_admin_token'));
  const [adminEmail, setAdminEmail] = useState<string | null>(() => localStorage.getItem('swagrooha_admin_email'));

  const deliveryDateInfo = getNextDeliverySaturday();

  useEffect(() => {
    localStorage.setItem('swagrooha_cart', JSON.stringify(cart));
  }, [cart]);

  useEffect(() => {
    localStorage.setItem('swagrooha_area', selectedArea.id);
  }, [selectedArea]);

  useEffect(() => {
    localStorage.setItem('swagrooha_customer', JSON.stringify(customerDetails));
  }, [customerDetails]);

  useEffect(() => {
    localStorage.setItem('swagrooha_all_orders', JSON.stringify(allOrders));
  }, [allOrders]);

  // Auto-remove coupon if total bill (with delivery charge) drops below minimum requirement (₹200)
  useEffect(() => {
    const totalWithDelivery = subtotal + deliveryCharge;
    if (appliedCoupon && totalWithDelivery > 0 && totalWithDelivery < 200) {
      setAppliedCoupon(null);
      setCouponError('Coupon removed: Minimum bill of ₹200 (including delivery) is required.');
      showToast('Coupon removed: Minimum bill of ₹200 required');
    }
  }, [subtotal, deliveryCharge, appliedCoupon]);

  // Secret keyboard shortcut (Ctrl + Shift + A) to open Owner Panel
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        setActiveTab('admin');
        showToast('🔑 Owner Access Triggered');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const showToast = (msg: string, isCartAction: boolean = false) => {
    setToastMessage(msg);
    setIsCartToast(isCartAction);
    setTimeout(() => {
      setToastMessage(prev => (prev === msg ? null : prev));
    }, 3800);
  };

  const clearToast = () => {
    setToastMessage(null);
    setIsCartToast(false);
  };

  const setSelectedAreaById = (areaId: string) => {
    const found = DELIVERY_AREAS.find(a => a.id === areaId);
    if (found) {
      setSelectedArea(found);
      setCustomerDetails(prev => ({ ...prev, areaId: found.id }));
    }
  };

  const addToCart = (product: Product, weightLabel: string, qty: number = 1) => {
    const liveProd = PRODUCTS.find(p => p.id === product.id) || product;
    const weightOpt = liveProd.weightOptions.find(w => w.label === weightLabel) || liveProd.weightOptions[0];
    const unitPrice = Math.round(liveProd.basePrice * weightOpt.multiplier);
    const cartItemId = `${liveProd.id}-${weightLabel}`;

    setCart(prev => {
      const existingIndex = prev.findIndex(item => item.cartItemId === cartItemId);
      if (existingIndex > -1) {
        const updated = [...prev];
        updated[existingIndex].quantity += qty;
        updated[existingIndex].unitPrice = unitPrice;
        updated[existingIndex].product = liveProd;
        return updated;
      } else {
        return [...prev, {
          cartItemId,
          product: liveProd,
          selectedWeightLabel: weightLabel,
          unitPrice,
          quantity: qty,
        }];
      }
    });

    showToast('Item added to cart', true);
  };

  const removeFromCart = (cartItemId: string) => {
    setCart(prev => prev.filter(item => item.cartItemId !== cartItemId));
  };

  const updateQuantity = (cartItemId: string, newQty: number) => {
    if (newQty <= 0) {
      removeFromCart(cartItemId);
      return;
    }
    setCart(prev => prev.map(item => item.cartItemId === cartItemId ? { ...item, quantity: newQty } : item));
  };

  const clearCart = () => {
    setCart([]);
    // Also remove coupon when cart is cleared
    setAppliedCoupon(null);
    setCouponInput('');
    setCouponError('');
  };

  // Coupon functions
  const applyCoupon = async () => {
    const cleanCode = couponInput.trim().toUpperCase();
    if (!cleanCode) {
      setCouponError('Please enter a coupon code.');
      return;
    }
    const billTotal = subtotal + deliveryCharge;
    // Minimum bill of ₹200 required for coupons (with delivery charge included, not individual)
    if (billTotal < 200) {
      setCouponError(`Coupons are not allowed for bills below ₹200. Please add ₹${200 - billTotal} more!`);
      return;
    }

    // Strict one-time use client guard (skip for unlimited coupons like MEGHANAPJR)
    const usedList: string[] = JSON.parse(localStorage.getItem('swagrooha_used_coupons') || '[]');
    if (cleanCode !== 'MEGHANAPJR' && usedList.includes(cleanCode)) {
      setCouponError('This coupon has already been used. Each coupon is valid for one-time use only.');
      return;
    }

    setCouponLoading(true);
    setCouponError('');
    try {
      const res = await fetch(`${API_BASE}/api/coupons/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: cleanCode, orderTotal: billTotal }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setAppliedCoupon({
          code: data.code,
          discountAmount: data.discountAmount,
          discountType: data.discountType,
          discountValue: data.discountValue,
          isSingleUse: data.isSingleUse !== false,
        });
        setCouponError('');
        showToast(`🎟️ Coupon applied! ${data.discountType === 'percent' ? data.discountValue : 5}% OFF (−₹${data.discountAmount})`);
      } else {
        setCouponError(data.error || 'Invalid or expired coupon code.');
        setAppliedCoupon(null);
      }
    } catch {
      // Local fallback in case backend is offline or sleeping
      if (cleanCode === 'MEGHANAPJR' || cleanCode === 'WELCOME10' || cleanCode === 'WELCOME15' || cleanCode.startsWith('PJR5-') || cleanCode.startsWith('PJR10-') || cleanCode.startsWith('PJR15-') || cleanCode.startsWith('THANK')) {
        const discountAmount = Math.round((billTotal * 5) / 100);
        setAppliedCoupon({
          code: cleanCode,
          discountAmount,
          discountType: 'percent',
          discountValue: 5,
          isSingleUse: cleanCode !== 'MEGHANAPJR',
        });
        setCouponError('');
        showToast(`🎟️ Coupon applied! 5% OFF (−₹${discountAmount})`);
      } else {
        setCouponError('Could not validate coupon. Please try again.');
      }
    } finally {
      setCouponLoading(false);
    }
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponInput('');
    setCouponError('');
    showToast('Coupon removed.');
  };

  // UTR Duplicate Check (Prevents fraud & duplicate submissions)
  const isUtrUsed = (utr: string): boolean => {
    if (!utr) return false;
    const clean = utr.trim().toLowerCase();
    const utrPattern = /^\d{12,22}$/;
    if (!utrPattern.test(clean)) return false;
    return allOrders.some(o => o.utrNumber && o.utrNumber.trim().toLowerCase() === clean);
  };

  const addOrder = async (
    order: PlacedOrder,
    options?: { alreadySavedOnServer?: boolean; rewardCouponCode?: string | null }
  ): Promise<{ success: boolean; message?: string }> => {
    if (!options?.alreadySavedOnServer && order.utrNumber && isUtrUsed(order.utrNumber)) {
      return { 
        success: false, 
        message: 'This UTR / Transaction ID has already been submitted for another order. Reusing UTR numbers is strictly prohibited.' 
      };
    }

    const fullOrder: PlacedOrder = {
      ...order,
      status: order.status || 'PLACED',
      paymentStatus: order.paymentStatus || 'PENDING_VERIFICATION'
    };

    let savedBackendOrder: { orderId?: string; rewardCouponCode?: string | null } | null = null;

    if (options?.alreadySavedOnServer) {
      savedBackendOrder = {
        orderId: fullOrder.orderId,
        rewardCouponCode: options.rewardCouponCode ?? fullOrder.rewardCouponCode ?? null,
      };
    } else {
      let lastErr: string | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`${API_BASE}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fullOrder),
          });

          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            return {
              success: false,
              message: errData.error || 'Unable to place your order. Please try again.'
            };
          }

          savedBackendOrder = await res.json().catch(() => null);
          lastErr = null;
          break;
        } catch (e) {
          console.error(`Backend order save attempt ${attempt} failed:`, e);
          lastErr = 'Unable to place your order. Unable to connect to server. Please try again.';
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }

      if (lastErr) {
        return { success: false, message: lastErr };
      }
    }

    const rewardCouponCode = savedBackendOrder?.rewardCouponCode || options?.rewardCouponCode || null;

    // Mark single-use applied coupon as used locally so this device cannot reuse it (skip unlimited coupons)
    if (fullOrder.couponCode) {
      const usedCode = fullOrder.couponCode.toUpperCase();
      const isUnlimited = appliedCoupon?.isSingleUse === false || usedCode === 'MEGHANAPJR';
      if (!isUnlimited) {
        const usedList: string[] = JSON.parse(localStorage.getItem('swagrooha_used_coupons') || '[]');
        if (!usedList.includes(usedCode)) {
          usedList.push(usedCode);
          localStorage.setItem('swagrooha_used_coupons', JSON.stringify(usedList));
        }
      }
    }

    // If a new coupon was earned for the next order, store it
    if (rewardCouponCode) {
      localStorage.setItem('swagrooha_earned_coupon', rewardCouponCode);
      setEarnedCouponCode(rewardCouponCode);
    }

    const finalSavedOrder = savedBackendOrder && savedBackendOrder.orderId ? {
      ...fullOrder,
      orderId: savedBackendOrder.orderId,
      rewardCouponCode: rewardCouponCode || undefined
    } : {
      ...fullOrder,
      rewardCouponCode: rewardCouponCode || undefined
    };

    setCurrentOrder(finalSavedOrder);
    setAllOrders(prev => {
      const filtered = prev.filter(o => o.orderId !== finalSavedOrder.orderId);
      return [finalSavedOrder, ...filtered];
    });

    return { success: true };
  };




  // Owner Auth Functions
  const loginAdmin = async (email: string, pass: string): Promise<boolean> => {
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = (pass || '').trim();

    try {
      const res = await fetch(`${API_BASE}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, pass: cleanPass }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const token = data.token || 'jwt_owner_session_' + Date.now();
        setAdminToken(token);
        setAdminEmail(data.email || cleanEmail);
        localStorage.setItem('swagrooha_admin_token', token);
        localStorage.setItem('swagrooha_admin_email', data.email || cleanEmail);
        showToast('Welcome back Owner Vishwa!');
        return true;
      }
    } catch (e) {
      console.warn('Backend admin login request failed, checking client fallback...', e);
    }

    // Client-side fallback if backend is unreachable / starting up
    if (cleanEmail === 'vishwa81251@gmail.com' && cleanPass === '9247467111') {
      const token = 'jwt_owner_session_' + Date.now();
      setAdminToken(token);
      setAdminEmail(cleanEmail);
      localStorage.setItem('swagrooha_admin_token', token);
      localStorage.setItem('swagrooha_admin_email', cleanEmail);
      showToast('Welcome back Owner Vishwa!');
      return true;
    }

    return false;
  };

  const logoutAdmin = () => {
    setAdminToken(null);
    setAdminEmail(null);
    localStorage.removeItem('swagrooha_admin_token');
    localStorage.removeItem('swagrooha_admin_email');
    showToast('Logged out of Admin Control Panel');
  };

  // Owner Status Update (Confirms stage and updates payment verification)
  const updateOrderStatus = async (
    orderId: string, 
    newStatus: OrderStageStatus, 
    newPaymentStatus?: PaymentVerificationStatus
  ): Promise<boolean> => {
    const payStatus = newPaymentStatus || (newStatus === 'CONFIRMED' ? 'VERIFIED_PAID' : undefined);

    setAllOrders(prev => {
      const updated = prev.map(o => {
        if (o.orderId === orderId) {
          return {
            ...o,
            status: newStatus,
            paymentStatus: payStatus || o.paymentStatus
          };
        }
        return o;
      });
      try {
        localStorage.setItem('swagrooha_all_orders', JSON.stringify(updated));
      } catch (err) {
        console.error('LocalStorage write error', err);
      }
      return updated;
    });

    if (currentOrder && currentOrder.orderId === orderId) {
      setCurrentOrder(prev => prev ? { 
        ...prev, 
        status: newStatus,
        paymentStatus: payStatus || prev.paymentStatus 
      } : null);
    }
    if (trackedOrder && trackedOrder.orderId === orderId) {
      setTrackedOrder(prev => prev ? { 
        ...prev, 
        status: newStatus,
        paymentStatus: payStatus || prev.paymentStatus 
      } : null);
    }

    try {
      const res = await fetch(`${API_BASE}/api/orders/${orderId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          status: newStatus,
          paymentStatus: payStatus
        }),
      });
      if (!res.ok) {
        console.error('Backend status update failed:', res.status, res.statusText);
        return false;
      }
      // If the backend returned receipt email status in the response, update local state
      const respData = await res.json().catch(() => null);
      if (respData && newStatus === 'DELIVERED') {
        const orderData = respData.order || respData;
        setAllOrders(prev => prev.map(o => o.orderId === orderId ? {
          ...o,
          receiptEmailSent: orderData.receiptEmailSent ?? o.receiptEmailSent,
          receiptEmailSentAt: orderData.receiptEmailSentAt ?? o.receiptEmailSentAt,
          receiptEmailStatus: orderData.receiptEmailStatus ?? o.receiptEmailStatus,
          receiptEmailError: orderData.receiptEmailError ?? o.receiptEmailError,
        } : o));
      }
      return true;
    } catch (e) {
      console.error('Network error updating order status:', e);
      return false;
    }
  };

  // Admin manually retries sending receipt email for a DELIVERED order
  const resendReceiptEmail = async (orderId: string): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch(`${API_BASE}/api/orders/${orderId}/resend-receipt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setAllOrders(prev => prev.map(o => o.orderId === orderId ? {
          ...o,
          receiptEmailSent: true,
          receiptEmailSentAt: data.receiptEmailSentAt || new Date().toISOString(),
          receiptEmailStatus: 'SENT',
          receiptEmailError: null,
        } : o));
        return { success: true, message: data.message || 'Receipt email sent successfully' };
      }
      return { success: false, message: data.error || 'Failed to resend receipt email' };
    } catch (e) {
      console.error('Network error resending receipt email:', e);
      return { success: false, message: 'Network error. Please check your connection and try again.' };
    }
  };

  // Customer submits a star rating + comment for a DELIVERED order
  const submitReview = async (orderId: string, rating: number, comment?: string): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch(`${API_BASE}/api/orders/${orderId}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating, comment }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const review = data.review;
        setAllOrders(prev => prev.map(o => o.orderId === orderId ? { ...o, review } : o));
        if (currentOrder?.orderId === orderId) setCurrentOrder(prev => prev ? { ...prev, review } : null);
        if (trackedOrder?.orderId === orderId) setTrackedOrder(prev => prev ? { ...prev, review } : null);
        return { success: true, message: 'Thank you for your review!' };
      }
      return { success: false, message: data.error || 'Failed to submit review.' };
    } catch (e) {
      console.error('Error submitting review:', e);
      return { success: false, message: 'Network error. Please try again.' };
    }
  };

  // Fetch live average rating from backend
  const fetchLiveRating = async (): Promise<{ averageRating: number; count: number; hasRealData: boolean }> => {
    try {
      const res = await fetch(`${API_BASE}/api/stats/rating`);
      if (res.ok) return await res.json();
    } catch (e) {
      console.log('Rating fetch failed, using default');
    }
    return { averageRating: 4.9, count: 500, hasRealData: false };
  };

  const fetchOrderForTracking = async (query: string): Promise<PlacedOrder | null> => {
    const q = query.trim().toLowerCase();
    if (!q) return null;

    // 1. Try fetching freshest live order from MongoDB backend first
    try {
      const res = await fetch(`${API_BASE}/api/orders/${encodeURIComponent(query)}`, {
        headers: { 'Cache-Control': 'no-cache' }
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.orderId) {
          const synced = syncOrderWithProducts(data);
          setTrackedOrder(synced);
          // Sync with local allOrders
          setAllOrders(prev => {
            const filtered = prev.filter(o => o.orderId !== synced.orderId);
            return [synced, ...filtered];
          });
          return synced;
        }
      }
    } catch (e) {
      console.log('Live backend tracking search failed, checking local store:', e);
    }

    // 2. Fallback to local / cached orders
    const foundLocal = allOrders.find(o => 
      (o.orderId && o.orderId.toLowerCase() === q) || 
      (o.customer && o.customer.phone && o.customer.phone.toLowerCase() === q) ||
      ((o as any).phone && String((o as any).phone).toLowerCase() === q) ||
      (o.utrNumber && o.utrNumber.toLowerCase() === q)
    );

    if (foundLocal) {
      const synced = syncOrderWithProducts(foundLocal);
      setTrackedOrder(synced);
      return synced;
    }

    if (currentOrder && (
      (currentOrder.orderId && currentOrder.orderId.toLowerCase() === q) || 
      (currentOrder.customer && currentOrder.customer.phone && currentOrder.customer.phone.toLowerCase() === q)
    )) {
      const synced = syncOrderWithProducts(currentOrder);
      setTrackedOrder(synced);
      return synced;
    }
    return null;
  };

  const deleteOrder = async (orderId: string, adminToken?: string): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch(`${API_BASE}/api/orders/${orderId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { 'Authorization': `Bearer ${adminToken}` } : {}),
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { success: false, message: data.error || 'Failed to delete order on server.' };
      }
      setAllOrders(prev => {
        const next = prev.filter(o => o.orderId !== orderId);
        localStorage.setItem('swagrooha_all_orders', JSON.stringify(next));
        return next;
      });
      return { success: true, message: data.message || `Order #${orderId} deleted successfully.` };
    } catch (e) {
      console.error(`Delete order ${orderId} failed:`, e);
      // Fallback: delete locally even if offline
      setAllOrders(prev => {
        const next = prev.filter(o => o.orderId !== orderId);
        localStorage.setItem('swagrooha_all_orders', JSON.stringify(next));
        return next;
      });
      return { success: true, message: `Order #${orderId} removed locally.` };
    }
  };

  const clearAllOrders = async (adminToken?: string): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch(`${API_BASE}/api/orders/all`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { 'Authorization': `Bearer ${adminToken}` } : {}),
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { success: false, message: data.error || 'Failed to clear orders on server.' };
      }
      // Clear local state
      setAllOrders([]);
      setCurrentOrder(null);
      setTrackedOrder(null);
      localStorage.removeItem('swagrooha_all_orders');
      localStorage.removeItem('swagrooha_cart');
      localStorage.setItem('swagrooha_orders_version', 'v_' + Date.now());
      return { success: true, message: data.message || 'All orders cleared. Fresh start!' };
    } catch (e) {
      console.error('Clear all orders failed:', e);
      return { success: false, message: 'Network error. Could not connect to server.' };
    }
  };



  return (
    <CartContext.Provider value={{
      cart,
      addToCart,
      removeFromCart,
      updateQuantity,
      clearCart,
      selectedArea,
      setSelectedAreaById,

      subtotal,
      deliveryCharge,
      originalDeliveryCharge,
      isFreeDelivery,
      grandTotal,
      appliedCoupon,
      couponDiscount,
      couponInput,
      setCouponInput,
      couponError,
      couponLoading,
      applyCoupon,
      removeCoupon,
      earnedCouponCode,
      setEarnedCouponCode,
      activeTab,
      setActiveTab,
      customerDetails,
      setCustomerDetails,
      currentOrder,
      setCurrentOrder,
      allOrders,
      addOrder,
      deleteOrder,
      clearAllOrders,
      deliveryDateInfo,
      adminToken,
      adminEmail,
      loginAdmin,
      logoutAdmin,
      updateOrderStatus,
      resendReceiptEmail,
      submitReview,
      fetchLiveRating,
      trackedOrder,
      fetchOrderForTracking,
      toastMessage,
      isCartToast,
      showToast,
      clearToast,
    }}>
      {children}
    </CartContext.Provider>
  );
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return context;
};
