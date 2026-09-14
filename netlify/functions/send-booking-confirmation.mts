/**
 * netlify/functions/send-booking-confirmation.mts
 * Sends a branded booking confirmation email via SendGrid
 * immediately after every successful direct booking.
 *
 * Required env vars:
 *   SENDGRID_API_KEY
 *   SENDGRID_FROM_EMAIL
 */

import type { Context } from '@netlify/functions';

const PROPERTY_NAMES: Record<string, string> = {
  'gallery-house':  'Gallery House',
  'carriage-house': 'Carriage House',
  'casita':         'The Casita',
  'bunkhouse':      'Capulin Volcano View',
};

const PROPERTY_LOCATIONS: Record<string, string> = {
  'gallery-house':  'Raton, New Mexico',
  'carriage-house': 'Raton, New Mexico',
  'casita':         'Raton, New Mexico',
  'bunkhouse':      'Des Moines, New Mexico',
};

export default async (req: Request, _ctx: Context) => {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  const {
    guestEmail, guestName, confirmationCode, propertySlug,
    checkIn, checkOut, nights, total, currency,
    isSplit, firstChargeAmt, secondChargeAmt, secondChargeDate,
  } = body as Record<string, any>;

  const propertyName     = PROPERTY_NAMES[propertySlug]     || propertySlug;
  const propertyLocation = PROPERTY_LOCATIONS[propertySlug] || 'Northeastern New Mexico';

  const fmt = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  });

  const money = (amt: number) => new Intl.NumberFormat('en-US', {
    style: 'currency', currency: currency || 'USD', minimumFractionDigits: 0,
  }).format(amt);

  const checkInFmt  = fmt(checkIn);
  const checkOutFmt = fmt(checkOut);

  // Payment rows — stacked label/value format for mobile
  const paymentHTML = isSplit
    ? `
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888;font-family:Arial,sans-serif;">
          Charged today (50% deposit)
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-size:16px;font-weight:600;border-bottom:1px solid #e8e0d4;">
          ${money(firstChargeAmt)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888;font-family:Arial,sans-serif;">
          Balance due ${fmt(secondChargeDate)}
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0;color:#1C1714;font-size:18px;font-weight:600;">
          ${money(secondChargeAmt)}
        </td>
      </tr>`
    : `
      <tr>
        <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888;font-family:Arial,sans-serif;">
          Total charged
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding:0;color:#1C1714;font-size:18px;font-weight:600;">
          ${money(total)}
        </td>
      </tr>`;

  const splitNoteHTML = isSplit
    ? `<div style="margin:0 0 22px;padding:14px 16px;background:#faf8f5;border-left:3px solid #6b4c38;font-size:14px;color:#555;line-height:1.8;">
        Your remaining balance of <strong>${money(secondChargeAmt)}</strong> will be automatically charged on <strong>${fmt(secondChargeDate)}</strong>. No action needed.
       </div>`
    : '';

  // Plain-text alternative — sending HTML-only is a common spam signal,
  // particularly for Apple Mail/iCloud. This mirrors the HTML content.
  const paymentText = isSplit
    ? `Charged today (50% deposit): ${money(firstChargeAmt)}\nBalance due ${fmt(secondChargeDate)}: ${money(secondChargeAmt)} (charged automatically, no action needed)`
    : `Total charged: ${money(total)}`;

  const text = `You're confirmed.

Hi ${guestName},

Your reservation at ${propertyName} is confirmed. We look forward to welcoming you to ${propertyLocation}.

Confirmation code: ${confirmationCode}

Property: ${propertyName}
Check-in: ${checkInFmt}
Check-out: ${checkOutFmt}
Nights: ${nights}

${paymentText}

Check-in instructions and door codes will be sent closer to your arrival.
Questions? Reply to this email or reach us at stays@nathanielfranklin.com.

See you soon.
— Nathaniel

© 2026 Nathaniel Franklin · Northeastern New Mexico
https://nathanielfranklin.com`;

  const html = `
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

    <!-- Header -->
    <div style="background:#1C1714;padding:28px 24px 22px;text-align:center;">
      <img src="https://nathanielfranklin.com/nf-signature-white.png"
           alt="Nathaniel Franklin"
           width="280"
           style="width:250px;max-width:85%;height:auto;display:block;margin:0 auto 12px;border:0;" />
      <p style="margin:0;font-size:8px;letter-spacing:0.18em;text-transform:uppercase;color:#C4956A;font-family:Arial,sans-serif;font-weight:400;">
  Stay in the West
</p>
    </div>

    <!-- Body -->
    <div style="padding:28px 20px 24px;background:#ffffff;">

      <p style="margin:0 0 22px;font-size:22px;font-weight:300;color:#1C1714;text-align:center;letter-spacing:0.02em;font-family:Georgia,serif;">
        You're confirmed.
      </p>

      <p style="color:#444444;line-height:1.7;margin:0 0 10px;font-size:15px;">Hi ${guestName},</p>
      <p style="color:#444444;line-height:1.7;font-size:15px;margin:0 0 22px;">
        Your reservation at <strong>${propertyName}</strong> is confirmed. We look forward to welcoming you to ${propertyLocation}.
      </p>

      <!-- Confirmation code -->
      <div style="margin:0 0 22px;padding:16px 12px;background:#faf8f5;border:1px solid #e8e0d4;text-align:center;">
        <p style="margin:0 0 6px;font-size:10px;letter-spacing:0.22em;text-transform:uppercase;color:#6b4c38;font-family:Arial,sans-serif;">
          Confirmation Code
        </p>
        <p style="margin:0;font-size:24px;font-weight:600;color:#1C1714;letter-spacing:0.1em;font-family:Arial,sans-serif;">
          ${confirmationCode}
        </p>
      </div>

      <!-- Booking details — stacked label/value rows -->
      <table width="100%" style="border-collapse:collapse;font-size:14px;margin:0 0 22px;">
        <tr>
          <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;border-top:1px solid #e8e0d4;">
            Property
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:0 0 10px;color:#1C1714;font-weight:600;border-bottom:1px solid #e8e0d4;">
            ${propertyName}
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
            Check-in
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:0 0 10px;color:#1C1714;border-bottom:1px solid #e8e0d4;">
            ${checkInFmt}
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
            Check-out
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:0 0 10px;color:#1C1714;border-bottom:1px solid #e8e0d4;">
            ${checkOutFmt}
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:10px 0 2px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#888888;font-family:Arial,sans-serif;">
            Nights
          </td>
        </tr>
        <tr>
          <td colspan="2" style="padding:0 0 10px;color:#1C1714;border-bottom:1px solid #e8e0d4;">
            ${nights}
          </td>
        </tr>
        ${paymentHTML}
      </table>

      ${splitNoteHTML}

      <p style="color:#555555;line-height:1.8;font-size:14px;margin:0 0 10px;">
        Check-in instructions and door codes will be sent closer to your arrival.
        Questions? Reply to this email or reach us at
        <a href="mailto:stays@nathanielfranklin.com" style="color:#6b4c38;text-decoration:none;">stays@nathanielfranklin.com</a>.
      </p>

      <p style="color:#555555;line-height:1.8;font-size:14px;margin:0 0 6px;">See you soon.</p>
      <p style="color:#444444;font-size:14px;margin:0;">— Nathaniel</p>
    </div>

    <!-- Footer -->
    <div style="padding:16px 20px;border-top:1px solid #e8e0d4;background:#faf8f5;text-align:center;">
      <p style="margin:0;font-size:11px;color:#999999;line-height:1.7;font-family:Arial,sans-serif;">
        © 2026 Nathaniel Franklin · Northeastern New Mexico<br>
        <a href="https://nathanielfranklin.com" style="color:#6b4c38;text-decoration:none;">nathanielfranklin.com</a>
      </p>
    </div>

  </div>
</body>
</html>`;

  try {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method:  'POST',
      headers: {
        'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: guestEmail, name: guestName }] }],
        from: {
          email: process.env.SENDGRID_FROM_EMAIL || 'stays@nathanielfranklin.com',
          name:  'Nathaniel Franklin · Stay in the West',
        },
        reply_to: {
          email: 'stays@nathanielfranklin.com',
          name:  'Nathaniel Franklin · Stay in the West',
        },
        subject: `You're confirmed — ${propertyName} · ${confirmationCode}`,
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html', value: html },
        ],
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('[send-booking-confirmation] SendGrid error:', res.status, err);
      return new Response('Email failed', { status: 500 });
    }

    console.log(`[send-booking-confirmation] Sent to ${guestEmail} — ${confirmationCode}`);
    return new Response(JSON.stringify({ ok: true }), {
      status:  200,
      headers: { 'Content-Type': 'application/json' },
    });

  } catch (err) {
    console.error('[send-booking-confirmation] Error:', err);
    return new Response('Server error', { status: 500 });
  }
};
 