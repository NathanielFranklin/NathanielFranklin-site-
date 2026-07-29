/**
 * netlify/functions/lib/send-order-notification.mts
 *
 * Shared notification module for original art orders AND print orders.
 * Not an HTTP-triggered function itself — imported by:
 *   - store-art-order.mts        (calls sendOrderNotification, orderType: 'art')
 *   - stripe-webhook-prints.mts  (calls sendOrderNotification, orderType: 'print')
 *   - charge-art-shipping.mts    (calls sendShippingFailureAlert on a failed charge)
 *
 * Mirrors the SendGrid call shape used in send-booking-confirmation.mts —
 * same auth header, same error handling/logging pattern — so there's only
 * ever one place that knows how to talk to SendGrid.
 *
 * Required env vars (same ones already in use):
 *   SENDGRID_API_KEY
 *   ART_SELLER_ALERT_EMAIL   -> defaults to art@nathanielfranklin.com if unset
 *
 * ASSUMPTIONS — flagging these since I haven't seen create-art-order.mts:
 * the OrderItem/OrderDetails shapes below are my best guess at what the
 * stored order object looks like. If field names differ, this is the one
 * file to adjust — everything else just passes the order object through.
 */

const FROM_EMAIL = 'art@nathanielfranklin.com';
const FROM_NAME  = 'Nathaniel Franklin · Original Art';
const SELLER_ALERT_EMAIL = process.env.ART_SELLER_ALERT_EMAIL || 'art@nathanielfranklin.com';

export interface OrderItem {
  name: string;
  price?: number;
}

export interface ShippingAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country?: string;
}

export interface OrderNotificationParams {
  orderType: 'art' | 'print';
  orderId: string;
  buyerName: string;
  buyerEmail: string;
  items: OrderItem[];
  amount: number;
  currency?: string;
  shippingAddress?: ShippingAddress;
  /** Art: the crating/freight disclosure text. Print: framing/shipping note. Optional. */
  shippingNote?: string;
}

export interface ShippingFailureAlertParams {
  orderId: string;
  buyerName: string;
  buyerEmail: string;
  pieceName: string;
  attemptedAmount: number;
  currency?: string;
  stripeError: string;
}

function money(amt: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency, minimumFractionDigits: 0,
  }).format(amt);
}

function addressBlock(addr?: ShippingAddress): string {
  if (!addr) return '';
  const line2 = addr.line2 ? `<br>${addr.line2}` : '';
  return `${addr.line1}${line2}<br>${addr.city}, ${addr.state} ${addr.postalCode}`;
}

function itemsListHTML(items: OrderItem[]): string {
  return items
    .map((i) => `${i.name}${i.price != null ? ` — ${money(i.price)}` : ''}`)
    .join('<br>');
}

/** Shared header/footer shell, matching the Stay in the West email design tokens. */
function emailShell(eyebrow: string, bodyHTML: string): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background:#f5f2ee;font-family:Georgia,serif;-webkit-text-size-adjust:100%;">
  <div style="max-width:560px;margin:24px auto;background:#ffffff;border:1px solid #e8e0d4;">
    <div style="background:#1C1714;padding:28px 24px 22px;text-align:center;">
      <img src="https://nathanielfranklin.com/nf-signature-white.png"
           alt="Nathaniel Franklin"
           width="280"
           style="width:250px;max-width:85%;height:auto;display:block;margin:0 auto 12px;border:0;" />
      <p style="margin:0;font-size:8px;letter-spacing:0.18em;text-transform:uppercase;color:#C4956A;font-family:Arial,sans-serif;font-weight:400;">
        ${eyebrow}
      </p>
    </div>
    <div style="padding:28px 20px 24px;background:#ffffff;">
      ${bodyHTML}
    </div>
    <div style="padding:16px 20px;border-top:1px solid #e8e0d4;background:#faf8f5;text-align:center;">
      <p style="margin:0;font-size:11px;color:#999999;line-height:1.7;font-family:Arial,sans-serif;">
        © 2026 Nathaniel Franklin · Northeastern New Mexico<br>
        <a href="https://nathanielfranklin.com" style="color:#6b4c38;text-decoration:none;">nathanielfranklin.com</a>
      </p>
    </div>
  </div>
</body>
</html>`;
}

async function sendViaSendGrid(opts: {
  to: { email: string; name?: string };
  subject: string;
  html: string;
  logTag: string;
}): Promise<boolean> {
  try {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [opts.to] }],
        from: { email: FROM_EMAIL, name: FROM_NAME },
        reply_to: { email: FROM_EMAIL, name: FROM_NAME },
        subject: opts.subject,
        content: [{ type: 'text/html', value: opts.html }],
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error(`[${opts.logTag}] SendGrid error:`, res.status, err);
      return false;
    }

    console.log(`[${opts.logTag}] Sent to ${opts.to.email}`);
    return true;
  } catch (err) {
    console.error(`[${opts.logTag}] Error:`, err);
    return false;
  }
}

/**
 * Sends both the buyer confirmation and the seller "you made a sale" alert.
 * Call this once, right after payment is server-verified.
 */
export async function sendOrderNotification(params: OrderNotificationParams): Promise<void> {
  const {
    orderType, orderId, buyerName, buyerEmail,
    items, amount, currency = 'USD', shippingAddress, shippingNote,
  } = params;

  const kindLabel = orderType === 'art' ? 'Original artwork' : 'Print order';
  const eyebrow   = orderType === 'art' ? 'Original Art' : 'Limited Edition Print';
  const emoji     = orderType === 'art' ? '\u{1F3A8}' : '\u{1F5BC}\u{FE0F}';

  // --- Buyer confirmation ---
  const buyerBody = `
    <p style="margin:0 0 22px;font-size:22px;font-weight:300;color:#1C1714;text-align:center;letter-spacing:0.02em;font-family:Georgia,serif;">
      Your order is confirmed.
    </p>
    <p style="color:#444444;line-height:1.7;margin:0 0 10px;font-size:15px;">Hi ${buyerName},</p>
    <p style="color:#444444;line-height:1.7;font-size:15px;margin:0 0 22px;">
      Thank you for your ${kindLabel.toLowerCase()} purchase. Here's a summary of your order.
    </p>
    <table width="100%" style="border-collapse:collapse;font-size:14px;margin:0 0 22px;">
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;border-top:1px solid #e8e0d4;">
          Item${items.length > 1 ? 's' : ''}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-weight:600;border-bottom:1px solid #e8e0d4;">
          ${itemsListHTML(items)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Charged today
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0;color:#1C1714;font-size:18px;font-weight:600;">
          ${money(amount, currency)}
        </td>
      </tr>
    </table>
    ${shippingAddress ? `
    <p style="color:#555555;line-height:1.8;font-size:14px;margin:0 0 10px;">
      <strong>Shipping to:</strong><br>${addressBlock(shippingAddress)}
    </p>` : ''}
    ${shippingNote ? `
    <div style="margin:0 0 22px;padding:14px 16px;background:#faf8f5;border-left:3px solid #6b4c38;font-size:14px;color:#555;line-height:1.8;">
      ${shippingNote}
    </div>` : ''}
    <p style="color:#555555;line-height:1.8;font-size:14px;margin:0 0 10px;">
      Questions? Reply to this email or reach us at
      <a href="mailto:art@nathanielfranklin.com" style="color:#6b4c38;text-decoration:none;">art@nathanielfranklin.com</a>.
    </p>
    <p style="color:#444444;font-size:14px;margin:22px 0 0;">— Nathaniel</p>
  `;

  await sendViaSendGrid({
    to: { email: buyerEmail, name: buyerName },
    subject: `Your order is confirmed — ${items.map((i) => i.name).join(', ')}`,
    html: emailShell(eyebrow, buyerBody),
    logTag: 'send-order-notification:buyer',
  });

  // --- Seller alert ---
  const sellerBody = `
    <p style="margin:0 0 22px;font-size:22px;font-weight:300;color:#1C1714;text-align:center;letter-spacing:0.02em;font-family:Georgia,serif;">
      ${emoji} New ${orderType === 'art' ? 'art' : 'print'} sale
    </p>
    <table width="100%" style="border-collapse:collapse;font-size:14px;margin:0 0 22px;">
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;border-top:1px solid #e8e0d4;">
          Item${items.length > 1 ? 's' : ''}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-weight:600;border-bottom:1px solid #e8e0d4;">
          ${itemsListHTML(items)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Amount
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-weight:600;border-bottom:1px solid #e8e0d4;">
          ${money(amount, currency)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Buyer
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;border-bottom:1px solid #e8e0d4;">
          ${buyerName} — ${buyerEmail}
        </td>
      </tr>
      ${shippingAddress ? `
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Shipping address
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;">
          ${addressBlock(shippingAddress)}
        </td>
      </tr>` : ''}
    </table>
    <p style="color:#888888;font-size:12px;margin:0;">Order ID: ${orderId}</p>
  `;

  await sendViaSendGrid({
    to: { email: SELLER_ALERT_EMAIL },
    subject: `${emoji} New ${orderType} sale: ${items.map((i) => i.name).join(', ')}`,
    html: emailShell('Order Alert', sellerBody),
    logTag: 'send-order-notification:seller',
  });
}

/**
 * Seller-only, urgent-flagged alert for a failed shipping/freight charge.
 * Deliberately never blends in with the routine "new sale" subject line.
 */
export async function sendShippingFailureAlert(params: ShippingFailureAlertParams): Promise<void> {
  const { orderId, buyerName, buyerEmail, pieceName, attemptedAmount, currency = 'USD', stripeError } = params;

  const body = `
    <p style="margin:0 0 22px;font-size:22px;font-weight:300;color:#791F1F;text-align:center;letter-spacing:0.02em;font-family:Georgia,serif;">
      \u{26A0}\u{FE0F} Shipping charge failed
    </p>
    <p style="color:#444444;line-height:1.7;font-size:15px;margin:0 0 18px;">
      The freight/crating charge for <strong>${pieceName}</strong> did not go through.
    </p>
    <table width="100%" style="border-collapse:collapse;font-size:14px;margin:0 0 22px;">
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;border-top:1px solid #e8e0d4;">
          Attempted amount
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-weight:600;border-bottom:1px solid #e8e0d4;">
          ${money(attemptedAmount, currency)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Buyer
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;border-bottom:1px solid #e8e0d4;">
          ${buyerName} — ${buyerEmail}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
          Stripe error
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0;color:#1C1714;">
          ${stripeError}
        </td>
      </tr>
    </table>
    <p style="color:#555555;line-height:1.8;font-size:14px;margin:0 0 10px;">
      Follow up with the buyer directly to collect payment another way — their saved card was declined or otherwise failed off-session.
    </p>
    <p style="color:#888888;font-size:12px;margin:0;">Order ID: ${orderId}</p>
  `;

  await sendViaSendGrid({
    to: { email: SELLER_ALERT_EMAIL },
    subject: `\u{26A0}\u{FE0F} ACTION NEEDED: Shipping charge failed — ${pieceName}`,
    html: emailShell('Urgent — Payment Alert', body),
    logTag: 'send-order-notification:shipping-failure',
  });
}
