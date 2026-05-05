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
  'gallery-house':  'Downtown Raton, NM',
  'carriage-house': 'Downtown Raton, NM',
  'casita':         'Downtown Raton, NM',
  'bunkhouse':      'Des Moines, NM',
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

  // Payment section — different for split vs full
  const paymentHTML = isSplit
    ? `
      <tr>
        <td style="padding:.5rem 0;color:#888;border-bottom:1px solid #e8e0d4;">Charged today (50% deposit)</td>
        <td style="padding:.5rem 0;text-align:right;font-weight:600;border-bottom:1px solid #e8e0d4;">${money(firstChargeAmt)}</td>
      </tr>
      <tr>
        <td style="padding:.5rem 0;color:#888;">Balance due ${fmt(secondChargeDate)}</td>
        <td style="padding:.5rem 0;text-align:right;font-weight:600;">${money(secondChargeAmt)}</td>
      </tr>`
    : `
      <tr>
        <td style="padding:.5rem 0;color:#888;">Total charged</td>
        <td style="padding:.5rem 0;text-align:right;font-weight:600;">${money(total)}</td>
      </tr>`;

  const splitNoteHTML = isSplit
    ? `<div style="margin:1.5rem 0;padding:1rem 1.25rem;background:#faf8f5;border-left:3px solid #8B3A1A;font-size:.875rem;color:#555;line-height:1.7;">
        Your remaining balance of <strong>${money(secondChargeAmt)}</strong> will be automatically charged on <strong>${fmt(secondChargeDate)}</strong>. No action needed.
       </div>`
    : '';

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f2ee;font-family:'Georgia',serif;">
  <div style="max-width:560px;margin:2rem auto;background:#fff;border:1px solid #e8e0d4;">

    <!-- Header -->
    <div style="background:#1C1714;padding:2rem 2rem 1.5rem;">
      <p style="margin:0 0 .25rem;font-size:.65rem;letter-spacing:.25em;text-transform:uppercase;color:#8B3A1A;font-family:Arial,sans-serif;">
        Nathaniel Franklin · Stay in the West
      </p>
      <h1 style="margin:0;font-size:1.6rem;font-weight:300;color:#F2EDE4;letter-spacing:.02em;">
        You're confirmed.
      </h1>
    </div>

    <!-- Body -->
    <div style="padding:2rem;">
      <p style="color:#444;line-height:1.7;margin-top:0;">Hi ${guestName},</p>
      <p style="color:#444;line-height:1.7;">
        Your reservation at <strong>${propertyName}</strong> is confirmed. We look forward to welcoming you to ${propertyLocation}.
      </p>

      <!-- Confirmation code -->
      <div style="margin:1.5rem 0;padding:1rem 1.25rem;background:#faf8f5;border:1px solid #e8e0d4;text-align:center;">
        <p style="margin:0 0 .25rem;font-size:.65rem;letter-spacing:.2em;text-transform:uppercase;color:#8B3A1A;font-family:Arial,sans-serif;">Confirmation Code</p>
        <p style="margin:0;font-size:1.6rem;font-weight:600;color:#1C1714;letter-spacing:.08em;">${confirmationCode}</p>
      </div>

      <!-- Booking details -->
      <table style="width:100%;border-collapse:collapse;font-size:.9rem;margin:1.5rem 0;">
        <tr>
          <td style="padding:.5rem 0;color:#888;border-bottom:1px solid #e8e0d4;">Property</td>
          <td style="padding:.5rem 0;text-align:right;border-bottom:1px solid #e8e0d4;">${propertyName}</td>
        </tr>
        <tr>
          <td style="padding:.5rem 0;color:#888;border-bottom:1px solid #e8e0d4;">Check-in</td>
          <td style="padding:.5rem 0;text-align:right;border-bottom:1px solid #e8e0d4;">${checkInFmt}</td>
        </tr>
        <tr>
          <td style="padding:.5rem 0;color:#888;border-bottom:1px solid #e8e0d4;">Check-out</td>
          <td style="padding:.5rem 0;text-align:right;border-bottom:1px solid #e8e0d4;">${checkOutFmt}</td>
        </tr>
        <tr>
          <td style="padding:.5rem 0;color:#888;border-bottom:1px solid #e8e0d4;">Nights</td>
          <td style="padding:.5rem 0;text-align:right;border-bottom:1px solid #e8e0d4;">${nights}</td>
        </tr>
        ${paymentHTML}
      </table>

      ${splitNoteHTML}

      <p style="color:#444;line-height:1.7;">
        Check-in instructions and door codes will be sent closer to your arrival date.
        If you have any questions in the meantime, reply to this email or reach us directly at
        <a href="mailto:stays@nathanielfranklin.com" style="color:#8B3A1A;">stays@nathanielfranklin.com</a>.
      </p>

      <p style="color:#444;line-height:1.7;">See you soon.</p>
      <p style="color:#444;">— Nathaniel</p>
    </div>

    <!-- Footer -->
    <div style="padding:1.25rem 2rem;border-top:1px solid #e8e0d4;background:#faf8f5;">
      <p style="margin:0;font-size:.75rem;color:#aaa;line-height:1.6;">
        © 2026 Nathaniel Franklin · Northeastern New Mexico<br>
        <a href="https://nathanielfranklin.com" style="color:#8B3A1A;text-decoration:none;">nathanielfranklin.com</a>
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
        content: [{ type: 'text/html', value: html }],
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
