import { PlacedOrder } from '../context/CartContext';

/**
 * Formats an Indian mobile number to 12-digit WhatsApp format (91 + 10 digits).
 * Handles 10-digit numbers that start with "91" (e.g. 9182780270 -> 919182780270).
 */
function formatIndianWhatsAppNumber(phoneInput?: string): string {
  const digits = String(phoneInput || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) return '';
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return `91${digits.slice(-10)}`;
}

/**
 * Generates an official WhatsApp delivery receipt text message for the customer.
 */
export function getWhatsAppDeliveredReceiptText(order: PlacedOrder): string {
  const customerName = order.customer?.name || 'Valued Customer';
  const items = order.items || [];

  const itemsList = items.map(item => {
    const name = item.product?.name || (item as any).name || 'Item';
    const weight = item.selectedWeightLabel ? ` (${item.selectedWeightLabel})` : '';
    const qty = item.quantity || 1;
    const price = item.unitPrice ? item.unitPrice * qty : 0;
    return `  • ${name}${weight} x${qty} — ₹${price}`;
  }).join('\n') || '  • Homemade Sweets / Pickles';

  const utr = order.utrNumber || 'Online UPI Verified';
  const address = order.customer?.address || 'Hyderabad';
  const areaName = order.area?.name || 'Hyderabad Zone';

  return `🎉 *Order Delivered — PJR Swagruha Foods*

Hi ${customerName}! Your delicious homemade food order has been successfully *DELIVERED*! 🚚✅

🧾 *Official Receipt #${order.orderId}*
━━━━━━━━━━━━━━━━━━━━━━━
📦 *Items Delivered:*
${itemsList}
━━━━━━━━━━━━━━━━━━━━━━━
💵 Subtotal: ₹${order.subtotal || 0}
🚚 Delivery Charge: ₹${order.deliveryCharge || 0}${order.couponDiscount && order.couponDiscount > 0 ? `\n🎟️ Coupon Discount: −₹${order.couponDiscount}` : ''}
💰 *Total Paid: ₹${order.totalAmount || 0} (PAID ✅)*
💳 Payment: Paid via UPI ✅

📍 Delivered To: ${address}, ${areaName}

⭐ *How was your experience?*
Please rate your food & leave feedback on our tracking page:
https://swagrroha-foods.vercel.app/track?orderId=${order.orderId}

For queries, call/WhatsApp us: +91 8125154114
 
_Thank you for choosing PJR Swagruha Foods! Enjoy your authentic Telugu homemade treats! 🙏_`;
}

/**
 * Generates the full wa.me link to send the delivery receipt to the customer's phone number.
 */
export function getWhatsAppDeliveredReceiptLink(order: PlacedOrder): string {
  const phone = formatIndianWhatsAppNumber(order.customer?.phone || (order as any).phone);
  const text = getWhatsAppDeliveredReceiptText(order);
  return phone
    ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}`
    : `https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`;
}

/**
 * Generates an order confirmation receipt text for PLACED / CONFIRMED orders.
 */
export function getWhatsAppPlacedReceiptLink(order: PlacedOrder): string {
  const customerName = order.customer?.name || 'Valued Customer';
  const items = order.items || [];

  const itemsList = items.map(item => {
    const name = item.product?.name || (item as any).name || 'Item';
    const weight = item.selectedWeightLabel ? ` (${item.selectedWeightLabel})` : '';
    const qty = item.quantity || 1;
    const price = item.unitPrice ? item.unitPrice * qty : 0;
    return `  • ${name}${weight} x${qty} — ₹${price}`;
  }).join('\n') || '  • Homemade Sweets / Pickles';

  const utr = order.utrNumber || 'Online UPI Verified';
  const address = order.customer?.address || 'Hyderabad';
  const areaName = order.area?.name || 'Hyderabad Zone';
  const deliveryDateStr = order.deliveryDate
    ? (typeof order.deliveryDate === 'object' && (order.deliveryDate as any).formattedDate
      ? `${(order.deliveryDate as any).dayOfWeekName || ''} (${(order.deliveryDate as any).formattedDate})`
      : String(order.deliveryDate))
    : 'Upcoming Saturday';

  const text = `✅ *Order Confirmed — PJR Swagruha Foods*

Hi ${customerName}! Your order has been confirmed! 🎉

🧾 *Order Receipt #${order.orderId}*
━━━━━━━━━━━━━━━━━━━━━━━
📦 *Items Ordered:*
${itemsList}
━━━━━━━━━━━━━━━━━━━━━━━
💵 Subtotal: ₹${order.subtotal || 0}
🚚 Delivery Charge: ₹${order.deliveryCharge || 0}${order.couponDiscount && order.couponDiscount > 0 ? `\n🎟️ Coupon Discount: −₹${order.couponDiscount}` : ''}
💰 *Total Paid: ₹${order.totalAmount || 0} (PAID ✅)*
💳 Payment: Paid via UPI ✅

📍 Delivery Address: ${address}, ${areaName}
📅 Scheduled Delivery: ${deliveryDateStr}
${order.rewardCouponCode ? `\n🎟️ *Your Next Order Gift:* Code *${order.rewardCouponCode}* for *5% OFF* (Min bill ₹200 • Valid for 1 month • 1-time use)` : ''}

Track your order anytime:
https://pjrswagrooha.in/track?orderId=${order.orderId}

For queries, call/WhatsApp us: +91 8125154114

_Thank you for ordering with PJR Swagruha Foods! 🙏_`;

  const phone = formatIndianWhatsAppNumber(order.customer?.phone || (order as any).phone);
  if (phone) {
    return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  }
  return `https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`;
}

/**
 * Generates the full wa.me link to send the order receipt to the STORE OWNER (+91 8125154114).
 */
export function getWhatsAppOwnerReceiptLink(order: PlacedOrder): string {
  const customerName = order.customer?.name || 'Valued Customer';
  const customerPhone = order.customer?.phone || 'N/A';
  const items = order.items || [];

  const itemsList = items.map(item => {
    const name = item.product?.name || (item as any).name || 'Item';
    const weight = item.selectedWeightLabel ? ` (${item.selectedWeightLabel})` : '';
    const qty = item.quantity || 1;
    const price = item.unitPrice ? item.unitPrice * qty : 0;
    return `  • ${name}${weight} x${qty} — ₹${price}`;
  }).join('\n') || '  • Homemade Sweets / Savouries';

  const utr = order.utrNumber || 'Online UPI Verified';
  const address = order.customer?.address || 'Hyderabad';
  const areaName = order.area?.name || 'Hyderabad Zone';
  const deliveryDateStr = order.deliveryDate
    ? (typeof order.deliveryDate === 'object' && (order.deliveryDate as any).formattedDate
      ? `${(order.deliveryDate as any).dayOfWeekName || ''} (${(order.deliveryDate as any).formattedDate})`
      : String(order.deliveryDate))
    : 'Upcoming Saturday';

  const text = `🚀 *New Order Alert — PJR Swagruha Foods*

*Order ID:* ${order.orderId}
*Customer:* ${customerName}
*Phone:* +91 ${customerPhone}
*Email:* ${order.customer?.email || 'N/A'}
*Delivery Area:* ${areaName}
*Address:* ${address}
*Scheduled Delivery:* ${deliveryDateStr}

━━━━━━━━━━━━━━━━━━━━━━━
📦 *Items Ordered:*
${itemsList}
━━━━━━━━━━━━━━━━━━━━━━━
💵 Subtotal: ₹${order.subtotal || 0}
🚚 Delivery Charge: ₹${order.deliveryCharge || 0}${order.couponDiscount && order.couponDiscount > 0 ? `\n🎟️ Coupon Discount: −₹${order.couponDiscount}` : ''}
💰 *Total Paid: ₹${order.totalAmount || 0} (PAID ✅)*
💳 Payment Method: ${order.paymentMethod || 'Online UPI'} (Ref: ${utr})

Track Order:
https://swagrroha-foods.vercel.app/track?orderId=${order.orderId}`;

  return `https://wa.me/918125154114?text=${encodeURIComponent(text)}`;
}
