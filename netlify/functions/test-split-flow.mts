// netlify/functions/test-split-flow.mts
//
// TEMPORARY TEST FUNCTION — not part of the live booking flow.
// Verifies whether:
//   1) Creating a reservation via BE-API "inquiry" avoids an immediate charge
//   2) Guesty Open API credentials work
//   3) POST /reservations/{id}/payments can post an immediate deposit
//      and a scheduled second payment against that reservation
//
// Delete this file (and test-split-flow.html) once the test is done.

import type { Config } from '@netlify/functions';

const BE_API_BASE = 'https://booking.guesty.com/api';
const BE_AUTH_URL = 'https://booking.guesty.com/oauth2/token';
const OAPI_BASE = 'https://open-api.guesty.com/v1';
const OAPI_AUTH_URL = 'https://open-api.guesty.com/oauth2/token';

const CASITA_ID = '673b92adc70ccf00135d0146';

async function getBeApiToken() {
  // BE-API — the credentials already powering live guest bookings.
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
  return data.access_token as string;
}

async function getOpenApiToken() {
  // Open API — separate OAuth Application, separate credentials.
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
  return data.access_token as string;
}

export default async (req: Request) => {
  const steps: Record<string, unknown> = {};

  try {
    const body = await req.json();
    const { confirmationToken, firstName, lastName, email, phone, checkIn, checkOut } = body;

    // ── Step 1: BE-API auth ──────────────────────────────────────────
    const beToken = await getBeApiToken();
    steps.beApiAuth = 'OK';

    // ── Step 2: Create a quote ───────────────────────────────────────
    const quoteRes = await fetch(`${BE_API_BASE}/reservations/quotes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${beToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listingId: CASITA_ID,
        checkInDateLocalized: checkIn,
        checkOutDateLocalized: checkOut,
        guestsCount: 2,
      }),
    });
    const quote = await quoteRes.json();
    if (!quoteRes.ok) throw new Error(`Quote failed: ${JSON.stringify(quote)}`);
    steps.quote = { quoteId: quote._id, total: quote.rates?.ratePlans?.[0]?.ratePlan?.money?.subTotalPrice };

    const quoteId = quote._id;
    const ratePlanId = quote.rates?.ratePlans?.[0]?.ratePlan?._id;

    // ── Step 3: Create reservation via INQUIRY (not instant-charge) ──
    const inquiryRes = await fetch(`${BE_API_BASE}/reservations/quotes/${quoteId}/inquiry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${beToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ratePlanId,
        ccToken: confirmationToken,
        guest: { firstName, lastName, email, phone },
      }),
    });
    const inquiry = await inquiryRes.json();
    if (!inquiryRes.ok) throw new Error(`Inquiry failed: ${JSON.stringify(inquiry)}`);
    steps.inquiryReservation = inquiry; // check "status" here — reserved vs confirmed

    const reservationId = inquiry._id;
    const guestId = inquiry.guestId || inquiry.guests?.[0]?.id;
    steps.extractedGuestId = guestId;
    if (!guestId) throw new Error('Could not extract a guestId from the inquiry response — check the "guests" array shape.');

    // ── Step 4: Open API auth ────────────────────────────────────────
    const oapiToken = await getOpenApiToken();
    steps.openApiAuth = 'OK';

    // ── Step 5: Look up the guest's saved payment method ─────────────
    const pmRes = await fetch(`${OAPI_BASE}/guests/${guestId}/payment-methods?reservationId=${reservationId}`, {
      headers: { Authorization: `Bearer ${oapiToken}` },
    });
    const paymentMethods = await pmRes.json();
    if (!pmRes.ok) throw new Error(`Payment method lookup failed: ${JSON.stringify(paymentMethods)}`);
    steps.paymentMethods = paymentMethods;

    const paymentMethodId = paymentMethods?.[0]?._id;
    if (!paymentMethodId) throw new Error('No saved payment method found on guest — inquiry may not have stored the card.');

    // ── Step 6: Post an immediate small deposit ($1) ──────────────────
    const depositRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: paymentMethodId },
        amount: 1,
        note: 'TEST — immediate deposit',
      }),
    });
    const deposit = await depositRes.json();
    steps.immediateDeposit = { ok: depositRes.ok, result: deposit };

    // ── Step 7: Post a scheduled payment 5 minutes from now ───────────
    const soon = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const scheduledRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: paymentMethodId },
        amount: 1,
        shouldBePaidAt: soon,
        note: 'TEST — scheduled second payment',
      }),
    });
    const scheduled = await scheduledRes.json();
    steps.scheduledPayment = { ok: scheduledRes.ok, result: scheduled, scheduledFor: soon };

    steps.reservationIdForCleanup = reservationId;
    steps.SUMMARY = 'If inquiryReservation.status was NOT "confirmed" and no charge appeared until Step 6, the inquiry+Open-API-payments pattern works. Cancel this test reservation manually in the Guesty dashboard.';

    return new Response(JSON.stringify(steps, null, 2), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message, stepsCompleted: steps }, null, 2), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

export const config: Config = {
  path: '/.netlify/functions/test-split-flow',
};
