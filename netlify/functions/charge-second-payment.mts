/**
 * charge-second-payment.mts
 * Netlify Scheduled Function — runs daily at 8:00 AM MT (14:00 UTC)
 *
 * Reads all pending second-charge records from Netlify Blobs.
 * For any record where secondChargeDate <= today, fires the charge
 * via Guesty Open API, sends a confirmation email via SendGrid,
 * and marks the record as 'charged'.
 *
 * Declare in netlify.toml:
 *   [[scheduled_functions]]
 *     name = "charge-second-payment"
 *     cron = "0 14 * * *"
 *
 * Required environment variables (set in Netlify dashboard):
 *   GUESTY_CLIENT_ID
 *   GUESTY_CLIENT_SECRET
 *   SENDGRID_API_KEY
 *   SENDGRID_FROM_EMAIL   (e.g. nathaniel@nathanielfranklin.com)
 */

import { getStore } from '@netlify/blobs';
import type { Config } from '@netlify/functions';

// ─── GUESTY AUTH ─────────────────────────────────────────────────────────────

async function getGuestyToken(): Promise<string> {
  const res = await fetch('https://auth.guesty.com/oauth2/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     process.env.GUESTY_CLIENT_ID!,
      client_secret: process.env.GUESTY_CLIENT_SECRET!,
      scope:         'open-api',
    }),
  });
  if (!res.ok) throw new Error(`Guesty auth failed: ${res.status}`);
  const data = await res.json();
  return data.access_token;
}

// ─── GUESTY CHARGE ────────────────────────────────────────────────────────────
// Uses Guesty Open API to charge the saved payment method on the reservation.

async function chargeGuesty(
  token:           string,
  reservationId:   string,
  paymentMethodId: string,
  amountCents:     number,
): Promise<void> {
  // Guesty Open API: POST /reservations/{id}/payments
  const res = await fetch(`https://open-api.guesty.com/v1/reservations/${reservationId}/payments`, {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      paymentMethodId,
      amount:   amountCents / 100,   // Guesty expects dollars
      currency: 'USD',
      note:     'Second payment — automatic split payment charge',
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Guesty charge failed: ${res.status} — ${JSON.stringify(err)}`);
  }
}

// ─── SENDGRID EMAIL ───────────────────────────────────────────────────────────

const PROPERTY_NAMES: Record<string, string> = {
  'gallery-house':  'Gallery House',
  'carriage-house': 'Carriage House',
  'casita':         'The Casita',
  'bunkhouse':      'Capulin Volcano View',
};

async function sendConfirmationEmail(
  guestEmail:       string,
  guestName:        string,
  confirmationCode: string,
  propertySlug:     string,
  checkIn:          string,
  amountCents:      number,
): Promise<void> {
  const propertyName = PROPERTY_NAMES[propertySlug] || propertySlug;
  const amountStr    = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 0,
  }).format(amountCents / 100);

  const checkInFormatted = new Date(checkIn + 'T00:00:00')
    .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: guestEmail, name: guestName }] }],
      from: {
        email: process.env.SENDGRID_FROM_EMAIL || 'nathaniel@nathanielfranklin.com',
        name:  'Nathaniel Franklin',
      },
      subject: `Balance charged — ${propertyName} · ${confirmationCode}`,
      content: [{
        type:  'text/html',
        value: `
<div style="font-family:'Georgia',serif;max-width:560px;margin:0 auto;color:#1C1714;padding:2rem;">
  <p style="font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:#8B3A1A;margin-bottom:.25rem;">
    Nathaniel Franklin · Stay in the West
  </p>
  <h2 style="font-size:1.5rem;font-weight:300;border-bottom:1px solid #e0d8cc;padding-bottom:1rem;margin-bottom:1.5rem;">
    Your balance has been charged.
  </h2>
  <p style="color:#555;line-height:1.7;">Hi ${guestName},</p>
  <p style="color:#555;line-height:1.7;">
    Your remaining balance of <strong>${amountStr}</strong> for your stay at
    <strong>${propertyName}</strong> has been automatically charged as scheduled.
  </p>
  <table style="width:100%;border-collapse:collapse;margin:1.5rem 0;font-size:.9rem;">
    <tr style="border-bottom:1px solid #e0d8cc;">
      <td style="padding:.5rem 0;color:#888;">Confirmation</td>
      <td style="padding:.5rem 0;text-align:right;font-weight:600;">${confirmationCode}</td>
    </tr>
    <tr style="border-bottom:1px solid #e0d8cc;">
      <td style="padding:.5rem 0;color:#888;">Property</td>
      <td style="padding:.5rem 0;text-align:right;">${propertyName}</td>
    </tr>
    <tr style="border-bottom:1px solid #e0d8cc;">
      <td style="padding:.5rem 0;color:#888;">Check-in</td>
      <td style="padding:.5rem 0;text-align:right;">${checkInFormatted}</td>
    </tr>
    <tr>
      <td style="padding:.5rem 0;color:#888;">Amount charged</td>
      <td style="padding:.5rem 0;text-align:right;font-weight:600;">${amountStr}</td>
    </tr>
  </table>
  <p style="color:#555;line-height:1.7;">
    Your reservation is fully paid and confirmed. We look forward to welcoming you.
    If you have any questions before arrival, reply to this email or reach Nathaniel directly.
  </p>
  <p style="color:#888;font-size:.8rem;margin-top:2rem;border-top:1px solid #e0d8cc;padding-top:1rem;">
    © 2026 Nathaniel Franklin · Northeastern New Mexico
  </p>
</div>`,
      }],
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`SendGrid failed: ${res.status} — ${err}`);
  }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

export default async (): Promise<void> => {
  console.log('[charge-second-payment] Starting daily run…');

  const store = getStore('pending-charges');
  const today = new Date(); today.setHours(0,0,0,0);
  const todayStr = today.toISOString().split('T')[0];

  // List all pending charge keys
  const { blobs } = await store.list();
  console.log(`[charge-second-payment] Found ${blobs.length} total records`);

  let charged = 0;
  let skipped = 0;
  let failed  = 0;

  // Get Guesty token once for the whole run
  let guestyToken: string;
  try {
    guestyToken = await getGuestyToken();
  } catch (err) {
    console.error('[charge-second-payment] Could not get Guesty token — aborting:', err);
    return;
  }

  for (const blob of blobs) {
    let record: Record<string, unknown>;

    try {
      record = await store.get(blob.key, { type: 'json' }) as Record<string, unknown>;
    } catch (err) {
      console.error(`[charge-second-payment] Could not read blob ${blob.key}:`, err);
      failed++;
      continue;
    }

    // Skip non-pending records (already charged or cancelled)
    if (record.status !== 'pending') {
      skipped++;
      continue;
    }

    // Skip if second charge date is in the future
    if (String(record.secondChargeDate) > todayStr) {
      skipped++;
      continue;
    }

    console.log(`[charge-second-payment] Processing: ${record.reservationId} (${record.confirmationCode}) — ${record.guestEmail}`);

    try {
      // Fire the charge via Guesty
      await chargeGuesty(
        guestyToken,
        String(record.reservationId),
        String(record.guestyPaymentMethodId),
        Number(record.secondChargeAmount),
      );

      // Send confirmation email
      await sendConfirmationEmail(
        String(record.guestEmail),
        String(record.guestName),
        String(record.confirmationCode),
        String(record.propertySlug),
        String(record.checkIn),
        Number(record.secondChargeAmount),
      );

      // Mark as charged
      await store.setJSON(blob.key, { ...record, status: 'charged', chargedAt: new Date().toISOString() });
      console.log(`[charge-second-payment] ✓ Charged and emailed: ${record.confirmationCode}`);
      charged++;

    } catch (err) {
      console.error(`[charge-second-payment] ✗ Failed: ${record.confirmationCode}:`, err);
      // Mark as failed so we can investigate — don't retry automatically
      await store.setJSON(blob.key, {
        ...record,
        status:   'failed',
        failedAt: new Date().toISOString(),
        error:    String(err),
      }).catch(() => {});
      failed++;
    }
  }

  console.log(`[charge-second-payment] Done — charged: ${charged}, skipped: ${skipped}, failed: ${failed}`);
};

export const config: Config = {
  schedule: '0 14 * * *',   // 8:00 AM MT (UTC-6 standard / UTC-7 daylight)
};
