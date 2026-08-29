// netlify/functions/test-split-flow.mts
//
// TEMPORARY TEST FUNCTION — not part of the live booking flow.
// Corrected flow based on Guesty's documented "External Stripe Token" pattern:
//   1) BE-API: create quote + inquiry reservation (holds dates, no charge)
//   2) Open API: look up paymentProviderId for the listing's connected Stripe account
//   3) Open API: attach a real Stripe PaymentMethod (pm_...) to the guest,
//      linked to the reservation, via POST /guests/{id}/payment-methods
//   4) Open API: post an immediate deposit + a scheduled balance payment
//      via POST /reservations/{id}/payments
//
// Delete this file (and test-split-flow.html) once the test is done.

import type { Config } from '@netlify/functions';

const BE_API_BASE = 'https://booking.guesty.com/api';
const BE_AUTH_URL = 'https://booking.guesty.com/oauth2/token';
const OAPI_BASE = 'https://open-api.guesty.com/v1';
const OAPI_AUTH_URL = 'https://open-api.guesty.com/oauth2/token';

const CASITA_ID = '673b92adc70ccf00135d0146';

// Simple in-memory cache — persists across invocations on a warm function
// instance, reducing how often we hit Guesty's token renewal limit during
// repeated test runs. Not a substitute for a durable cache in production
// (your live guesty.js proxy already handles that via its own mechanism).
let cachedBeToken: { token: string; expiresAt: number } | null = null;
let cachedOapiToken: { token: string; expiresAt: number } | null = null;

async function getBeApiToken() {
  if (cachedBeToken && cachedBeToken.expiresAt > Date.now()) return cachedBeToken.token;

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
  cachedBeToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ? data.expires_in * 1000 : 23 * 60 * 60 * 1000) };
  return data.access_token as string;
}

async function getOpenApiToken() {
  if (cachedOapiToken && cachedOapiToken.expiresAt > Date.now()) return cachedOapiToken.token;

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
  cachedOapiToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ? data.expires_in * 1000 : 23 * 60 * 60 * 1000) };
  return data.access_token as string;
}

export default async (req: Request) => {
  const steps: Record<string, unknown> = {};

  try {
    const body = await req.json();
    const { stripePaymentMethodId, firstName, lastName, email, phone, checkIn, checkOut } = body;
    if (!stripePaymentMethodId) throw new Error('Missing stripePaymentMethodId (expected a pm_... id)');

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

    // ── Step 3: Create reservation via INQUIRY (holds dates, no charge) ─
    // No ccToken passed here — payment is handled entirely through Open API below.
    const inquiryRes = await fetch(`${BE_API_BASE}/reservations/quotes/${quoteId}/inquiry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${beToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ratePlanId,
        guest: { firstName, lastName, email, phone },
      }),
    });
    const inquiry = await inquiryRes.json();
    if (!inquiryRes.ok) throw new Error(`Inquiry failed: ${JSON.stringify(inquiry)}`);
    steps.inquiryReservation = { id: inquiry._id, status: inquiry.status, guests: inquiry.guests };

    const reservationId = inquiry._id;
    const guestId = inquiry.guestId || inquiry.guests?.[0]?.id;
    if (!guestId) throw new Error('Could not extract a guestId from the inquiry response.');
    steps.extractedGuestId = guestId;

    // ── Step 4: Open API auth ────────────────────────────────────────
    const oapiToken = await getOpenApiToken();
    steps.openApiAuth = 'OK';

    // ── Step 5: Look up paymentProviderId for this listing's Stripe account ─
    const providerRes = await fetch(
      `${OAPI_BASE}/payment-providers/provider-by-listing?listingId=${CASITA_ID}`,
      { headers: { Authorization: `Bearer ${oapiToken}` } }
    );
    const provider = await providerRes.json();
    if (!providerRes.ok) throw new Error(`Payment provider lookup failed: ${JSON.stringify(provider)}`);
    steps.paymentProvider = { paymentProviderId: provider.paymentProviderId, providerType: provider.providerType, accountName: provider.accountName };

    const paymentProviderId = provider.paymentProviderId;
    if (!paymentProviderId) throw new Error('No paymentProviderId returned — is a Stripe account connected to this listing in Guesty?');

    // ── Step 6: Attach the real Stripe PaymentMethod (pm_...) to the guest ─
    const attachRes = await fetch(`${OAPI_BASE}/guests/${guestId}/payment-methods`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stripeCardToken: stripePaymentMethodId,
        paymentProviderId,
        reservationId,
        reuse: true,
      }),
    });
    const attached = await attachRes.json();
    steps.attachPaymentMethod = { ok: attachRes.ok, result: attached };
    if (!attachRes.ok) throw new Error(`Attaching payment method failed: ${JSON.stringify(attached)}`);

    const guestyPaymentMethodId = attached._id;
    if (!guestyPaymentMethodId) throw new Error('Payment method attached but no _id returned.');

    // ── Step 6.5: Approve the reservation (reserved → confirmed) ──────
    // Scheduled payments likely only hold against a confirmed reservation —
    // an inquiry/reserved status may cause Guesty to process everything immediately.
    const approveRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
    });
    const approved = await approveRes.json();
    steps.approveReservation = { ok: approveRes.ok, result: approved };
    if (!approveRes.ok) throw new Error(`Reservation approval failed: ${JSON.stringify(approved)}`);

    // ── Step 7: Post an immediate small deposit ($1) ──────────────────
    const depositRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: guestyPaymentMethodId },
        amount: 1,
        note: 'TEST — immediate deposit',
      }),
    });
    const deposit = await depositRes.json();
    steps.immediateDeposit = { ok: depositRes.ok, result: deposit };

    // ── Step 8: Post a scheduled payment for TOMORROW ─────────────────
    // Guesty's docs specify shouldBePaidAt as a plain YYYY-MM-DD date, not
    // a timestamp — and scheduling appears to work at day granularity.
    // "5 minutes from now" shares today's date with the immediate charge,
    // so Guesty can't tell them apart. Use tomorrow's date instead.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const scheduledDateStr = tomorrow.toISOString().split('T')[0]; // YYYY-MM-DD

    const scheduledRes = await fetch(`${OAPI_BASE}/reservations/${reservationId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oapiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentMethod: { method: 'STRIPE', saveForFutureUse: true, id: guestyPaymentMethodId },
        amount: 1,
        shouldBePaidAt: scheduledDateStr,
        note: 'TEST — scheduled second payment (tomorrow)',
      }),
    });
    const scheduled = await scheduledRes.json();
    steps.scheduledPayment = { ok: scheduledRes.ok, result: scheduled, scheduledFor: scheduledDateStr };

    steps.reservationIdForCleanup = reservationId;
    steps.SUMMARY = 'Check the scheduledPayment result: it should show status "PENDING", not "SUCCEEDED". Come back tomorrow (after the scheduled date) and check Stripe/Guesty to confirm it fired on its own. Cancel this test reservation manually in Guesty when done.';

    return new Response(JSON.stringify(steps, null, 2), { headers: { 'Content-Type': 'application/json' } });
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
