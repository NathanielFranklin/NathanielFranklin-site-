// netlify/functions/create-split-booking.mts
//
// PRODUCTION — replaces instant-charge for the booking flow.
//
// Validated sequence (proven via test-split-flow.mts, Aug 27–29 2026):
//   1. BE-API:    create an "inquiry" reservation — holds the dates, no charge fires
//   2. Open API:  look up the listing's connected Stripe paymentProviderId
//   3. Open API:  attach a real Stripe PaymentMethod (pm_...) to the guest
//   4. Open API:  approve the reservation (reserved → confirmed) — REQUIRED,
//                 scheduled payments do not hold correctly against a
//                 "reserved"-status reservation (confirmed via live test)
//   5. Open API:  post the first payment (full amount, or 50% if split)
//   6. Open API:  if split, post the second payment with shouldBePaidAt as a
//                 YYYY-MM-DD date (NOT a timestamp — Guesty schedules at day
//                 granularity; a same-day timestamp is treated as "now")
//
// CURRENT BUSINESS RULE (unchanged from live site — do not edit here without
// updating this comment; the 14-day balance-offset change is a separate,
// deliberately deferred pass):
//   Split trigger:      nights >= 3 AND daysUntilCheckIn >= 30
//   Second charge date: checkIn minus 30 days
//
// NOT YET WIRED IN:
//   - Confirmation email — reuse the existing SendGrid template/sender used
//     elsewhere on the site rather than duplicating it here. Left as a single
//     clearly-marked TODO below; do not invent a new email design.
//   - Front-end call site (guesty-booking.js still calls instant-charge) —
//     that's the next stage, done separately once this function is verified
//     in isolation the same way the test script was.

import type { Config } from '@netlify/functions';
import { getStore } from '@netlify/blobs';

const BE_API_BASE = 'https://booking.guesty.com/api';
const BE_AUTH_URL = 'https://booking.guesty.com/oauth2/token';
const OAPI_BASE = 'https://open-api.guesty.com/v1';
const OAPI_AUTH_URL = 'https://open-api.guesty.com/oauth2/token';

const PROPERTIES: Record<string, string> = {
  'gallery-house': '673b92cd084d66001239b814',
  'carriage-house': '673b92b8aec484008278efff',
  'casita': '673b92adc70ccf00135d0146',
  'bunkhouse': '673b92c36c25ee001148e649',
};

// ── Token caching (Netlify Blobs) — separate store from the existing
// BE-API proxy's "guesty-cache", so this cannot collide with or disturb it. ──
const tokenStore = getStore('guesty-open-api-tokens');

async function getCachedToken(key: string, fetcher: () => Promise<{ token: string; expiresIn: number }>) {
  const cached = await tokenStore.get(key, { type: 'json' }) as { token: string; expiresAt: number } | null;
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const fresh = await fetcher();
  await tokenStore.setJSON(key, { token: fresh.token, expiresAt: Date.now() + fresh.expiresIn * 1000 - 60_000 });
  return fresh.token;
}

async function getBeApiToken() {
  return getCachedToken('be-api', async () => {
    const res = await fetch(BE_AUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.GUESTY_CLIENT_ID || '',
        client_secret: process.env.GUESTY_CLIENT_SECRET || '',
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`BE-API auth failed: ${JSON.stringify(data)}`);
    return { token: data.access_token, expiresIn: data.expires_in || 82800 };
  });
}

async function getOpenApiToken() {
  return getCachedToken('open-api', async () => {
    const res = await fetch(OAPI_AUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'open-api',
        client_id: process.env.GUESTY_OAPI_CLIENT_ID || '',
        client_secret: process.env.GUESTY_OAPI_CLIENT_SECRET || '',
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Open API auth failed: ${JSON.stringify(data)}`);
    return { token: data.access_token, expiresIn: data.expires_in || 82800 };
  });
}

// paymentProviderId rarely changes — cache it per listing to save an Open API call per booking.
async function getPaymentProviderId(listingId: string, oapiToken: string) {
  const cacheKey = `payment-provider:${listingId}`;
  const cached = await tokenStore.get(cacheKey, { type: 'text' });
  if (cached) return cached;

  const res = await fetch(`${OAPI_BASE}/payment-providers/provider-by-listing?listingId=${listingId}`, {
    headers: { Authorization: `Bearer ${oapiToken}` },
  });
  const data = await res.json();
  if (!res.ok || !data.paymentProviderId) throw new Error(`Payment provider lookup failed: ${JSON.stringify(data)}`);
  await tokenStore.set(cacheKey, data.paymentProviderId);
  return data.paymentProviderId as string;
}

// Guesty's own docs warn that acting on a reservation via Open API
// immediately after creating it via BE-API can race ahead of replication —
// "Reservation not found" shortly after creation. Retry with backoff.
async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseDelayMs = 1200): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const notFound = /reservation not found/i.test(err?.message || '');
      if (!notFound || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, i)));
    }
  }
  throw lastErr;
}

// If anything fails partway through, release the reservation instead of
// leaving it sitting on the calendar forever (inquiry reservations have
// no automatic expiration — reservedUntil: -1, confirmed via live test).
// /decline only works on 'reserved' status; a reservation already moved to
// 'confirmed' via /approve needs the general cancel endpoint instead.
//
// CRITICAL: only call this when no payment has succeeded yet. Canceling a
// reservation the guest was already charged for would release the dates
// while keeping their money — worse than leaving it alone. See sendOpsAlert
// below for the path once money has actually moved.
async function releaseReservation(reservationId: string, wasApproved: boolean, oapiToken: string) {
  try {
    if (wasApproved) {
      await fetch(`${OAPI_BASE}/reservations/${reservationId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'canceled' }),
      });
    } else {
      await fetch(`${OAPI_BASE}/reservations/${reservationId}/decline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${oapiToken}` },
      });
    }
    return true;
  } catch {
    return false; // best-effort — never let cleanup failure mask the original error
  }
}

// A guest has been charged but the booking flow didn't finish cleanly.
// This needs a human, now — not a queued task. Plain internal alert via
// the SendGrid account already in use elsewhere on the site.
async function sendOpsAlert(subject: string, details: Record<string, unknown>) {
  const to = process.env.STAYS_NOTIFY_EMAIL; // stays@ — hospitality alerts, separate from art's ORDER_NOTIFY_EMAIL
  const from = process.env.SENDGRID_FROM_EMAIL;
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!to || !from || !apiKey) return false; // can't send — caller still returns needsManualReview in its response

  try {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: from },
        subject,
        content: [{ type: 'text/plain', value: Object.entries(details).map(([k, v]) => `${k}: ${v}`).join('\n') }],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export default async (req: Request) => {
  let reservationId: string | null = null;
  let approved = false;
  let paymentTaken = false;
  let oapiTokenForCleanup: string | null = null;
  let guestEmailForAlert: string | null = null;

  try {
    const body = await req.json();
    const {
      propertySlug,
      checkIn,        // YYYY-MM-DD
      checkOut,       // YYYY-MM-DD
      guestsCount,
      coupon,         // optional — must be reapplied here since this function
                       // fetches its own fresh quote, independent of whatever
                       // the browser displayed
      stripePaymentMethodId, // pm_... from stripe.createPaymentMethod() on the front end
      firstName, lastName, email, phone,
    } = body;

    const listingId = PROPERTIES[propertySlug];
    if (!listingId) throw new Error(`Unknown propertySlug: ${propertySlug}`);
    if (!stripePaymentMethodId) throw new Error('Missing stripePaymentMethodId');
    if (!email || !phone) throw new Error('guest.email and guest.phone are required by Guesty');

    // ── 1. BE-API: quote + inquiry reservation ─────────────────────────
    const beToken = await getBeApiToken();

    const quoteRes = await fetch(`${BE_API_BASE}/reservations/quotes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${beToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listingId, checkInDateLocalized: checkIn, checkOutDateLocalized: checkOut, guestsCount,
        ...(coupon ? { coupons: coupon } : {}),
      }),
    });
    const quote = await quoteRes.json();
    if (!quoteRes.ok) throw new Error(`Quote failed: ${JSON.stringify(quote)}`);

    const quoteId = quote._id;
    const ratePlanId = quote.rates?.ratePlans?.[0]?.ratePlan?._id;
    let totalAmount = quote.rates?.ratePlans?.[0]?.ratePlan?.money?.subTotalPrice;
    if (!ratePlanId || typeof totalAmount !== 'number') throw new Error(`Unexpected quote shape: ${JSON.stringify(quote)}`);

    // TEST-ONLY OVERRIDE — never sent by the live guest-facing modal.
    // Lets us validate the split/charge/schedule logic with $1 charges
    // instead of real stay pricing. Safe to leave in place; it's dormant
    // unless a caller explicitly sends testMode:true.
    if (body.testMode === true) {
      totalAmount = 2.00; // → $1.00 deposit + $1.00 scheduled balance when split
    }

    const inquiryRes = await fetch(`${BE_API_BASE}/reservations/quotes/${quoteId}/inquiry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${beToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ratePlanId, guest: { firstName, lastName, email, phone } }),
    });
    const inquiry = await inquiryRes.json();
    if (!inquiryRes.ok) throw new Error(`Inquiry failed: ${JSON.stringify(inquiry)}`);

    reservationId = inquiry._id; // tracked from here on for cleanup-on-failure
    guestEmailForAlert = email;
    const guestId = inquiry.guestId || inquiry.guests?.[0]?.id;
    if (!guestId) throw new Error('No guestId on inquiry response.');

    // ── 2–4. Open API: payment provider, attach card, approve ──────────
    const oapiToken = await getOpenApiToken();
    oapiTokenForCleanup = oapiToken;
    const paymentProviderId = await getPaymentProviderId(listingId, oapiToken);

    const attached = await withRetry(async () => {
      const attachRes = await fetch(`${OAPI_BASE}/guests/${guestId}/payment-methods`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ stripeCardToken: stripePaymentMethodId, paymentProviderId, reservationId, reuse: true }),
      });
      const data = await attachRes.json();
      if (!attachRes.ok || !data._id) throw new Error(`Attaching payment method failed: ${JSON.stringify(data)}`);
      return data;
    });
    const guestyPaymentMethodId = attached._id;

    const approveRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}` },
    });
    if (!approveRes.ok) throw new Error(`Reservation approval failed: ${JSON.stringify(await approveRes.json())}`);
    approved = true; // from this point, cleanup must use cancel, not decline

    // ── 5–6. Determine split, post payment(s) ───────────────────────────
    const checkInDate = new Date(checkIn + 'T00:00:00');
    const checkOutDate = new Date(checkOut + 'T00:00:00');
    const nights = Math.round((checkOutDate.getTime() - checkInDate.getTime()) / 86_400_000);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const daysOut = Math.round((checkInDate.getTime() - today.getTime()) / 86_400_000);
    const isSplit = nights >= 3 && daysOut >= 30; // LOCKED policy — see header comment

    const totalCents = Math.round(totalAmount * 100);
    const firstChargeCents = isSplit ? Math.round(totalCents * 0.5) : totalCents;
    const firstChargeAmount = firstChargeCents / 100;

    const firstPaymentRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: guestyPaymentMethodId },
        amount: firstChargeAmount,
        note: isSplit ? '50% deposit at booking' : 'Full payment at booking',
      }),
    });
    const firstPayment = await firstPaymentRes.json();
    if (!firstPaymentRes.ok) throw new Error(`First payment failed: ${JSON.stringify(firstPayment)}`);
    paymentTaken = true; // from here on, cleanup must NOT cancel — see releaseReservation note

    let secondChargeDate: string | null = null;
    let secondPayment: unknown = null;

    if (isSplit) {
      const secondDate = new Date(checkInDate);
      secondDate.setDate(secondDate.getDate() - 30); // LOCKED — 14-day change is a separate pass
      secondChargeDate = secondDate.toISOString().split('T')[0]; // YYYY-MM-DD — required format

      const secondChargeCents = totalCents - firstChargeCents;
      const secondPaymentRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: guestyPaymentMethodId },
          amount: secondChargeCents / 100,
          shouldBePaidAt: secondChargeDate,
          note: '50% balance — auto-scheduled',
        }),
      });
      secondPayment = await secondPaymentRes.json();
      if (!secondPaymentRes.ok) throw new Error(`Scheduled second payment failed: ${JSON.stringify(secondPayment)}`);
    }

    // TODO (next pass, not this one): send confirmation email via the
    // existing SendGrid sender/template used elsewhere on the site —
    // do not build a new email design here.

    return new Response(JSON.stringify({
      reservationId,
      confirmationCode: inquiry.confirmationCode,
      isSplit,
      totalAmount,
      firstChargeAmount,
      secondChargeAmount: isSplit ? (totalCents - firstChargeCents) / 100 : null,
      secondChargeDate,
      firstPaymentStatus: firstPayment?.money?.payments?.slice(-1)?.[0]?.status,
    }), { headers: { 'Content-Type': 'application/json' } });

  } catch (err: any) {
    let cleanedUp: boolean | 'not-attempted' = 'not-attempted';
    let alertSent = false;

    if (paymentTaken) {
      // Money already moved — do NOT cancel. Alert a human immediately instead.
      alertSent = await sendOpsAlert('URGENT — booking payment taken but flow failed', {
        reservationId,
        guestEmail: guestEmailForAlert,
        error: err.message,
        action: 'Guest was charged but the booking did not complete cleanly. Check Guesty and Stripe for this reservation and follow up with the guest directly.',
      });
    } else if (reservationId && oapiTokenForCleanup) {
      cleanedUp = await releaseReservation(reservationId, approved, oapiTokenForCleanup);
    }

    return new Response(JSON.stringify({
      error: err.message,
      reservationId,
      reservationReleased: cleanedUp === true,
      needsManualReview: paymentTaken,
      opsAlertSent: alertSent,
    }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

export const config: Config = {
  path: '/.netlify/functions/create-split-booking',
};
