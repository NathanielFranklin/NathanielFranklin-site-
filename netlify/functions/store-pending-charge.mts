/**
 * store-pending-charge.mts
 * Called immediately after a successful split-payment booking.
 * Stores the pending second charge record in Netlify Blobs.
 *
 * POST body: {
 *   reservationId, confirmationCode, guestEmail, guestName,
 *   propertySlug, checkIn, secondChargeAmount (cents),
 *   secondChargeDate (YYYY-MM-DD), guestyPaymentMethodId, status
 * }
 */

import { getStore } from '@netlify/blobs';
import type { Context } from '@netlify/functions';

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

  const required = [
    'reservationId', 'confirmationCode', 'guestEmail', 'guestName',
    'propertySlug', 'checkIn', 'secondChargeAmount',
    'secondChargeDate', 'guestyPaymentMethodId',
  ];
  for (const key of required) {
    if (!body[key]) {
      return new Response(`Missing field: ${key}`, { status: 400 });
    }
  }

  const store = getStore('pending-charges');

  const record = {
    reservationId:         body.reservationId,
    confirmationCode:      body.confirmationCode,
    guestEmail:            body.guestEmail,
    guestName:             body.guestName,
    propertySlug:          body.propertySlug,
    checkIn:               body.checkIn,
    secondChargeAmount:    body.secondChargeAmount,   // cents
    secondChargeDate:      body.secondChargeDate,     // YYYY-MM-DD
    guestyPaymentMethodId: body.guestyPaymentMethodId,
    status:                'pending',
    createdAt:             new Date().toISOString(),
  };

  try {
    await store.setJSON(String(body.reservationId), record);
    console.log(`[store-pending-charge] Stored: ${body.reservationId} → charge on ${body.secondChargeDate}`);
    return new Response(JSON.stringify({ ok: true }), {
      status:  200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('[store-pending-charge] Blob write failed:', err);
    return new Response('Storage error', { status: 500 });
  }
};
