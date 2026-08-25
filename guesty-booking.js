/**
 * guesty-booking.js
 * Nathaniel Franklin — Custom Guesty Booking Engine Integration
 * ─────────────────────────────────────────────────────────────
 * Replaces the iframe modal on all four property pages with a
 * fully native booking flow: date picker → quote → Stripe checkout.
 * Reservations sync directly into Guesty and back to Airbnb/VRBO.
 *
 * SETUP (before deploy):
 *   1. Find/replace YOUR_CLIENT_ID with your Guesty BE-API client ID
 *   2. Find/replace YOUR_CLIENT_SECRET with your Guesty BE-API client secret
 *   3. Deploy — never commit real credentials to git
 *
 * Guesty BE-API docs: https://open-api-docs.guesty.com
 */

// ─── CONFIG ────────────────────────────────────────────────────────────────
// All Guesty API calls go through the Netlify proxy function.
// Credentials live in Netlify environment variables — never in this file.

const PROXY_BASE = '/.netlify/functions/guesty';

// Property map — IDs confirmed correct
const PROPERTIES = {
  'gallery-house':  '673b92cd084d66001239b814',
  'carriage-house': '673b92b8aec484008278efff',
  'casita':         '673b92adc70ccf00135d0146',
  'bunkhouse':      '673b92c36c25ee001148e649',
};

const PROPERTY_NAMES = {
  'gallery-house':  'Gallery House',
  'carriage-house': 'Carriage House',
  'casita':         'The Casita',
  'bunkhouse':      'Capulin Volcano View',
};

// ─── TOKEN MANAGEMENT ──────────────────────────────────────────────────────
// Auth is handled server-side in netlify/functions/guesty.js
// No credentials in this file.

async function apiGet(path, params = {}) {
  const url = new URL(PROXY_BASE, window.location.origin);
  url.searchParams.set('path', path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`API error ${res.status}: ${path}`);
  return res.json();
}

async function apiPost(path, body) {
  const url = new URL(PROXY_BASE, window.location.origin);
  url.searchParams.set('path', path);

  const res = await fetch(url.toString(), {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const code = err.error?.code || err.code || '';
    const msg  = err.error?.message || err.message || 'API error ' + res.status;
    throw new Error(code + ' ' + msg);
  }
  return res.json();
}

// ─── AVAILABILITY ───────────────────────────────────────────────────────────
// Returns blocked date ranges for a property so the calendar can
// grey out unavailable dates before the guest selects anything.

export async function getAvailability(propertySlug, monthsAhead = 4) {
  const propertyId = PROPERTIES[propertySlug];
  if (!propertyId) throw new Error(`Unknown property: ${propertySlug}`);

  const from = toDateStr(new Date());
  const to   = toDateStr(addMonths(new Date(), monthsAhead));

  const data = await apiGet(`/listings/${propertyId}/calendar`, { from, to });
  // Returns array of { date, status } — 'available' | 'unavailable' | 'booked'
  return data.days ?? data;
}

// ─── QUOTE ──────────────────────────────────────────────────────────────────
// Fetches a full price quote for given dates + guest count.
// Returns: { nightlyRate, nights, fees, taxes, total, currency }

export async function getQuote(propertySlug, checkIn, checkOut, guests = 2, coupon = null) {
  const propertyId = PROPERTIES[propertySlug];
  if (!propertyId) throw new Error(`Unknown property: ${propertySlug}`);

  const body = {
    listingId:            propertyId,
    checkInDateLocalized:  checkIn,
    checkOutDateLocalized: checkOut,
    guestsCount:           guests,
  };
  if (coupon) body.coupons = coupon;

  // Guesty BE-API: POST /reservations/quotes
  const data = await apiPost('/reservations/quotes', body);

  // Extract pricing from the first rate plan returned
  // Structure: data.rates.ratePlans[0].ratePlan.money
  const ratePlanObj = data.rates?.ratePlans?.[0];
  const money       = ratePlanObj?.ratePlan?.money ?? ratePlanObj?.money ?? {};
  const days        = ratePlanObj?.ratePlan?.days  ?? ratePlanObj?.days  ?? [];
  const nights      = days.length;
  const nightlyRate = nights > 0 ? (money.fareAccommodation ?? 0) / nights : 0;

  return {
    nightlyRate,
    nights,
    fees:         money.totalFees     ?? 0,
    taxes:        money.totalTaxes    ?? 0,
    total:        money.subTotalPrice ?? money.fareAccommodation ?? 0,
    currency:     money.currency      ?? days[0]?.currency ?? 'USD',
    ratePlanName: ratePlanObj?.ratePlan?.name ?? ratePlanObj?.name ?? '',
    raw:          data,
  };
}

// ─── RESERVATION ────────────────────────────────────────────────────────────
// Creates a reservation in Guesty. Guesty syncs this to Airbnb/VRBO
// calendars automatically, preventing double-bookings.
//
// guestInfo: { firstName, lastName, email, phone }
// quoteData: the raw quote object returned by getQuote()
// paymentToken: Stripe PaymentMethod ID (from Stripe.js confirmCardPayment)

export async function createReservation(propertySlug, checkIn, checkOut, guests, guestInfo, quoteData, paymentToken, ratePlanId) {
  // Use quoteId from the quote response
  const quoteId = quoteData.raw?._id;
  if (!quoteId) throw new Error('No quote ID available — cannot create reservation');

  // Guesty BE-API: POST /reservations/quotes/{quoteId}/instant-charge
  // paymentToken is a Stripe ConfirmationToken ID (ctoken_...)
const reservationRes = await apiPost(`/reservations/quotes/${quoteId}/instant-charge`, {
  confirmationToken: paymentToken,
  ratePlanId,
  guest: {
    firstName: guestInfo.firstName,
    lastName:  guestInfo.lastName,
    email:     guestInfo.email,
    phone:     guestInfo.phone || '',
  },
});

  return {
    confirmationCode:  reservationRes.reservation?.confirmationCode ?? reservationRes.confirmationCode,
    reservationId:     reservationRes.reservation?._id              ?? reservationRes._id,
    status:            reservationRes.reservation?.status           ?? reservationRes.status,
    paymentMethodId:   reservationRes.payment?.paymentMethodId      ?? null,
    totalCharged:      reservationRes.payment?.amount               ?? null,
  };
}

// ─── BOOKING WIDGET ─────────────────────────────────────────────────────────
// Drop-in UI component. Call initBookingWidget(propertySlug) from any
// property page after the DOM is ready. It replaces the existing
// "Check Availability" button flow with the native experience.
//
// Usage in property HTML:
//   <script type="module">
//     import { initBookingWidget } from './guesty-booking.js';
//     initBookingWidget('gallery-house');
//   </script>

export function initBookingWidget(propertySlug) {
  // Find all Check Availability triggers on this page
  document.querySelectorAll('[data-guesty-trigger]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.preventDefault();
      openNativeBookingModal(propertySlug);
    });
  });
}

// ─── NATIVE MODAL ───────────────────────────────────────────────────────────

export function openNativeBookingModal(propertySlug) {
  // Remove any existing modal
  document.getElementById('nf-booking-modal')?.remove();

  const modal = document.createElement('div');
  modal.id = 'nf-booking-modal';
  modal.innerHTML = buildModalHTML();
  document.body.appendChild(modal);
  document.body.style.overflow = 'hidden';

  // Wire close
  modal.querySelector('#nf-modal-close').addEventListener('click', closeNativeModal);
  modal.addEventListener('click', e => { if (e.target === modal) closeNativeModal(); });
  document.addEventListener('keydown', escListener);

  // Initialize date picker step
  initDateStep(modal, propertySlug);

  // Set property name in header
  const nameEl = modal.querySelector('#nf-property-name');
  if (nameEl) nameEl.textContent = PROPERTY_NAMES[propertySlug] || 'Check Availability';
}

function closeNativeModal() {
  document.getElementById('nf-booking-modal')?.remove();
  document.body.style.overflow = '';
  document.removeEventListener('keydown', escListener);
}

function escListener(e) { if (e.key === 'Escape') closeNativeModal(); }

// ─── MODAL HTML ─────────────────────────────────────────────────────────────

function buildModalHTML() {
  return `
<style>
#nf-booking-modal {
  position: fixed; inset: 0; z-index: 9999;
  background: rgba(17,14,12,.92); backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center;
}
#nf-booking-inner {
  position: relative; width: 90vw; max-width: 720px;
  background: #1C1714; border: 1px solid rgba(212,202,184,.12);
  padding: 2.5rem; max-height: 92vh; overflow-y: auto;
}
@media (max-width: 600px) { #nf-booking-inner { width: 100vw; max-height: 100vh; border: none; padding-top: 4rem; } }
#nf-modal-close {
  position: absolute; top: 1rem; right: 1.25rem;
  background: none; border: 1px solid rgba(212,202,184,.2);
  color: #A89880; font-size: .85rem; cursor: pointer;
  padding: .3rem .65rem; font-family: 'Source Serif 4', serif;
  letter-spacing: .1em; transition: all .2s; z-index: 10;
}
#nf-modal-close:hover { color: #F2EDE4; border-color: #F2EDE4; }
@media (max-width: 600px) { #nf-modal-close { position: fixed; top: 1rem; right: 1rem; background: #1C1714; } }
.nf-modal-eyebrow {
  font-family: 'Bebas Neue', sans-serif; font-size: .68rem;
  letter-spacing: .28em; color: #C4724A; margin-bottom: .5rem;
}
.nf-modal-title {
  font-family: 'Cormorant Garamond', serif; font-size: 1.5rem;
  font-weight: 300; color: #F2EDE4; margin-bottom: 2rem;
  border-bottom: 1px solid rgba(212,202,184,.1); padding-bottom: 1.25rem;
}
.nf-label {
  font-family: 'Source Serif 4', serif; font-size: .68rem;
  letter-spacing: .18em; text-transform: uppercase; color: #A89880;
  display: block; margin-bottom: .4rem;
}
.nf-input {
  width: 100%; padding: .65rem .85rem;
  background: rgba(242,237,228,.05); border: 1px solid rgba(212,202,184,.2);
  color: #F2EDE4; font-family: 'Source Serif 4', serif; font-size: .9rem;
  font-weight: 300; outline: none; transition: border .2s;
  -webkit-appearance: none; appearance: none;
  color-scheme: dark;
}
.nf-input:focus { border-color: #8B3A1A; }
.nf-input::placeholder { color: rgba(242,237,228,.3); }
.nf-row { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
.nf-field { margin-bottom: 1.25rem; }
/* ── Custom Calendar ── */
.nf-cal-wrap { margin-bottom: 1.25rem; }
.nf-cal-header {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 1rem;
}
.nf-cal-nav {
  background: none; border: 1px solid rgba(212,202,184,.2); color: #A89880;
  width: 2rem; height: 2rem; cursor: pointer; font-size: 1rem;
  display: flex; align-items: center; justify-content: center;
  transition: all .2s;
}
.nf-cal-nav:hover { border-color: #8B3A1A; color: #F2EDE4; }
.nf-cal-month {
  font-family: 'Cormorant Garamond', serif; font-size: 1rem;
  color: #F2EDE4; font-weight: 400; letter-spacing: .05em;
}
.nf-cal-grid { width: 100%; border-collapse: collapse; }
.nf-cal-grid th {
  font-family: 'Source Serif 4', serif; font-size: .62rem;
  letter-spacing: .18em; text-transform: uppercase; color: #7A6E62;
  padding: .3rem 0; text-align: center;
}
.nf-cal-grid td { padding: 2px; text-align: center; }
.nf-cal-day {
  width: 100%; aspect-ratio: 1; border: none; background: none;
  color: #F2EDE4; font-family: 'Source Serif 4', serif; font-size: .82rem;
  cursor: pointer; border-radius: 0; transition: background .15s;
  position: relative;
}
.nf-cal-day:hover:not(:disabled) { background: rgba(139,58,26,.3); }
.nf-cal-day.nf-cal-unavailable {
  color: rgba(242,237,228,.2); cursor: not-allowed;
  text-decoration: line-through;
}
.nf-cal-day.nf-cal-checkout-only {
  color: rgba(242,237,228,.4); cursor: pointer;
  border: 1px dashed rgba(212,202,184,.3);
}
.nf-cal-day.nf-cal-checkout-only:hover { background: rgba(139,58,26,.3); color: #F2EDE4; }
.nf-cal-day.nf-cal-past { color: rgba(242,237,228,.15); cursor: not-allowed; }
.nf-cal-day.nf-cal-selected {
  background: #8B3A1A; color: #F2EDE4;
}
.nf-cal-day.nf-cal-in-range {
  background: rgba(139,58,26,.25); color: #F2EDE4;
}
.nf-cal-day.nf-cal-checkin { background: #8B3A1A; color: #F2EDE4; border-radius: 2px 0 0 2px; }
.nf-cal-day.nf-cal-checkout { background: #8B3A1A; color: #F2EDE4; border-radius: 0 2px 2px 0; }
.nf-cal-day.nf-cal-today { outline: 1px solid rgba(212,202,184,.3); }
.nf-cal-loading {
  text-align: center; padding: 2rem 0;
  font-family: 'Cormorant Garamond', serif; font-style: italic; color: #7A6E62;
}
.nf-date-display {
  display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom: 1rem;
}
.nf-date-box {
  border: 1px solid rgba(212,202,184,.2); padding: .6rem .85rem;
  cursor: pointer; transition: border .2s;
}
.nf-date-box.nf-date-active { border-color: #8B3A1A; }
.nf-date-box-label {
  font-family: 'Source Serif 4', serif; font-size: .62rem;
  letter-spacing: .18em; text-transform: uppercase; color: #7A6E62;
  display: block; margin-bottom: .2rem;
}
.nf-date-box-value {
  font-family: 'Cormorant Garamond', serif; font-size: 1rem;
  color: #F2EDE4;
}
.nf-date-box-value.nf-placeholder { color: rgba(242,237,228,.3); font-style: italic; }
.nf-cal-legend {
  display: flex; gap: 1rem; margin-bottom: .75rem;
  font-family: 'Source Serif 4', serif; font-size: .68rem; color: #7A6E62;
}
.nf-cal-legend span { display: flex; align-items: center; gap: .35rem; }
.nf-cal-legend-dot {
  width: 10px; height: 10px; border-radius: 1px; display: inline-block;
}
.nf-btn {
  display: block; width: 100%; padding: .9rem;
  background: #8B3A1A; color: #F2EDE4;
  font-family: 'Source Serif 4', serif; font-size: .8rem;
  letter-spacing: .2em; text-transform: uppercase;
  border: none; cursor: pointer; transition: background .2s; margin-top: .5rem;
}
.nf-btn:hover { background: #B04A22; }
.nf-btn:disabled { background: rgba(139,58,26,.4); cursor: not-allowed; }
.nf-quote-block {
  background: rgba(242,237,228,.04); border: 1px solid rgba(212,202,184,.12);
  padding: 1.25rem; margin: 1.5rem 0;
}
.nf-quote-line {
  display: flex; justify-content: space-between;
  font-family: 'Source Serif 4', serif; font-size: .85rem;
  color: #A89880; padding: .35rem 0;
  border-bottom: 1px solid rgba(212,202,184,.08);
}
.nf-quote-line:last-child { border-bottom: none; }
.nf-quote-total {
  font-family: 'Cormorant Garamond', serif; font-size: 1.25rem;
  color: #F2EDE4; font-weight: 400;
}
.nf-error {
  background: rgba(139,58,26,.2); border: 1px solid rgba(139,58,26,.4);
  color: #C4724A; font-family: 'Source Serif 4', serif; font-size: .82rem;
  padding: .75rem 1rem; margin-top: 1rem;
}
.nf-success-icon { font-size: 2rem; margin-bottom: 1rem; }
.nf-success-code {
  font-family: 'Bebas Neue', sans-serif; font-size: 1.6rem;
  letter-spacing: .1em; color: #C4724A; margin: .75rem 0;
}
#nf-step-guest, #nf-step-confirm { display: none; }
#nf-loading {
  text-align: center; padding: 2rem;
  font-family: 'Cormorant Garamond', serif; font-style: italic;
  color: #A89880; display: none;
}
</style>

<div id="nf-booking-inner">
  <button id="nf-modal-close">&#x2715; Close</button>

  <!-- STEP 1: DATES -->
  <div id="nf-step-dates">
    <p class="nf-modal-eyebrow">Reserve Your Stay</p>
    <p class="nf-modal-title" id="nf-property-name">Check Availability</p>

    <!-- Selected date display -->
    <div class="nf-date-display">
      <div class="nf-date-box nf-date-active" id="nf-box-checkin">
        <span class="nf-date-box-label">Check In</span>
        <span class="nf-date-box-value nf-placeholder" id="nf-display-checkin">Select date</span>
      </div>
      <div class="nf-date-box" id="nf-box-checkout">
        <span class="nf-date-box-label">Check Out</span>
        <span class="nf-date-box-value nf-placeholder" id="nf-display-checkout">Select date</span>
      </div>
    </div>

    <!-- Calendar -->
    <div class="nf-cal-wrap">
      <div class="nf-cal-legend">
        <span><span class="nf-cal-legend-dot" style="background:#8B3A1A;"></span>Selected</span>
        <span><span class="nf-cal-legend-dot" style="background:rgba(139,58,26,.25);"></span>Your stay</span>
        <span><span class="nf-cal-legend-dot" style="background:rgba(212,202,184,.1); text-decoration:line-through; font-size:9px; color:rgba(242,237,228,.3);">—</span>Unavailable</span>
      </div>
      <div id="nf-cal-container">
        <div class="nf-cal-loading">Loading availability…</div>
      </div>
    </div>

    <div class="nf-field">
      <label class="nf-label" for="nf-guests">Guests</label>
      <input class="nf-input" type="number" id="nf-guests" value="2" min="1" max="10" />
    </div>

    <div id="nf-dates-error"></div>
    <button class="nf-btn" id="nf-btn-quote" disabled>Select dates to continue →</button>
  </div>

  <!-- LOADING -->
  <div id="nf-loading">Checking availability…</div>

  <!-- STEP 2: QUOTE + GUEST INFO -->
  <div id="nf-step-guest">
    <p class="nf-modal-eyebrow">Your Stay</p>
    <p class="nf-modal-title" id="nf-quote-title">—</p>

    <div class="nf-quote-block" id="nf-quote-block"></div>

    <!-- Promo code — sits below quote so guest sees price update immediately -->
    <div class="nf-field" style="margin-top:1rem;">
      <label class="nf-label" for="nf-coupon">Promo Code (optional)</label>
      <div style="display:flex;gap:.5rem;">
        <input class="nf-input" type="text" id="nf-coupon" placeholder="Enter code" style="flex:1;" />
        <button type="button" id="nf-btn-apply-coupon" style="font-family:'Bebas Neue',sans-serif;font-size:.8rem;letter-spacing:.12em;background:transparent;border:1px solid rgba(139,58,26,.6);color:#C4724A;padding:0 1rem;cursor:pointer;white-space:nowrap;transition:all .2s;" onmouseover="this.style.borderColor='#C4724A'" onmouseout="this.style.borderColor='rgba(139,58,26,.6)'">Apply</button>
      </div>
      <p id="nf-coupon-msg" style="font-family:'Source Serif 4',serif;font-size:.78rem;margin-top:.4rem;min-height:1rem;"></p>
    </div>

    <p class="nf-label" style="margin-bottom:1rem; margin-top:1.5rem;">Your Information</p>
    <div class="nf-row">
      <div class="nf-field">
        <label class="nf-label" for="nf-first">First Name</label>
        <input class="nf-input" type="text" id="nf-first" placeholder="First" />
      </div>
      <div class="nf-field">
        <label class="nf-label" for="nf-last">Last Name</label>
        <input class="nf-input" type="text" id="nf-last" placeholder="Last" />
      </div>
    </div>
    <div class="nf-field">
      <label class="nf-label" for="nf-email">Email</label>
      <input class="nf-input" type="email" id="nf-email" placeholder="you@example.com" />
    </div>
    <div class="nf-field">
      <label class="nf-label" for="nf-phone">Phone</label>
      <input class="nf-input" type="tel" id="nf-phone" placeholder="+1 (505) 000-0000" required />
    </div>

    <!-- Stripe card element mounts here -->
    <div class="nf-field">
      <label class="nf-label">Payment</label>
      <div id="nf-card-element" class="nf-input" style="padding-top:.75rem; padding-bottom:.75rem;"></div>
    </div>

    <div id="nf-guest-error"></div>
    <button class="nf-btn" id="nf-btn-book" disabled>Complete Reservation →</button>
    <p id="nf-payment-footer" style="font-family:'Source Serif 4',serif; font-size:.72rem; color:#7A6E62; margin-top:.75rem; text-align:center;">
      Secured by Stripe · Full payment charged at booking
    </p>
  </div>

  <!-- STEP 3: CONFIRMATION -->
  <div id="nf-step-confirm">
    <div class="nf-success-icon">✓</div>
    <p class="nf-modal-eyebrow">You're Confirmed</p>
    <p class="nf-modal-title">See you soon.</p>
    <p class="nf-label">Confirmation Code</p>
    <p class="nf-success-code" id="nf-confirm-code">—</p>
    <div id="nf-confirm-split-note" style="display:none; margin-bottom:1.25rem; padding:.85rem 1rem; background:rgba(139,58,26,.18); border:1px solid rgba(139,58,26,.4); font-family:'Source Serif 4',serif; font-size:.82rem; color:#F2EDE4; line-height:1.6;"></div>
    <p style="font-family:'Source Serif 4',serif; font-size:.85rem; color:#A89880; line-height:1.7;">
      A confirmation has been sent to your email. If you have questions
      before arrival, reach out at
      <a href="mailto:Stays@nathanielfranklin.com" style="color:#C4724A;">Stays@nathanielfranklin.com</a>.
    </p>
  </div>
</div>`;
}

// ─── STEP LOGIC ─────────────────────────────────────────────────────────────

function showLoading(modal, show) {
  modal.querySelector('#nf-loading').style.display = show ? 'block' : 'none';
}

function showStep(modal, step) {
  ['dates', 'guest', 'confirm'].forEach(s => {
    modal.querySelector(`#nf-step-${s}`).style.display = s === step ? 'block' : 'none';
  });
}

function setError(el, msg) {
  el.innerHTML = msg ? `<div class="nf-error">${msg}</div>` : '';
}

// ─── CUSTOM CALENDAR ────────────────────────────────────────────────────────

function initDateStep(modal, propertySlug) {
  modal._checkIn      = null;
  modal._checkOut     = null;
  modal._calendarDays = {};
  modal._minNights    = 1;
  modal._selecting    = 'in';
  modal._viewYear     = new Date().getFullYear();
  modal._viewMonth    = new Date().getMonth();

  const errEl = modal.querySelector('#nf-dates-error');

  modal.querySelector('#nf-btn-quote').addEventListener('click', () =>
    handleQuoteStep(modal, propertySlug)
  );

  modal.querySelector('#nf-box-checkin').addEventListener('click', () => {
    modal._selecting = 'in';
    modal._checkIn   = null;
    modal._checkOut  = null;
    updateDateDisplay(modal);
    renderCalendar(modal);
    setError(errEl, '');
    modal.querySelector('#nf-btn-quote').disabled = true;
    modal.querySelector('#nf-btn-quote').textContent = 'Select dates to continue →';
  });

  modal.querySelector('#nf-box-checkout').addEventListener('click', () => {
    if (modal._checkIn) {
      modal._selecting = 'out';
      modal._checkOut  = null;
      updateDateDisplay(modal);
      renderCalendar(modal);
      setError(errEl, '');
      modal.querySelector('#nf-btn-quote').disabled = true;
      modal.querySelector('#nf-btn-quote').textContent = 'Select dates to continue →';
    }
  });

  getAvailability(propertySlug, 5).then(days => {
    days.forEach(d => { modal._calendarDays[d.date] = d; });
    // minNights is read per check-in date in handleDayClick
    renderCalendar(modal);
  }).catch(() => {
    renderCalendar(modal);
  });

  renderCalendar(modal);
}

function renderCalendar(modal) {
  const container = modal.querySelector('#nf-cal-container');
  const year      = modal._viewYear;
  const month     = modal._viewMonth;
  const today     = toDateStr(new Date());
  const monthNames = ['January','February','March','April','May','June',
                      'July','August','September','October','November','December'];

  const firstDay    = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  let cells = '';
  for (let i = 0; i < firstDay; i++) cells += '<td></td>';

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = year + '-' + String(month+1).padStart(2,'0') + '-' + String(d).padStart(2,'0');
    const calDay  = modal._calendarDays[dateStr];
    const isPast    = dateStr < today;
    const isBooked  = calDay && calDay.status === 'booked';
    const isUnavail = calDay && calDay.status === 'unavailable';
    const selectingOut = modal._selecting === 'out';
    // A booked date is a valid checkout if all nights between checkIn and that
    // date are available. Always evaluate when checkIn is set so the visual
    // is correct regardless of whether we're actively selecting checkout.
    let isValidCheckout = false;
    let isCheckoutOnly = false;
    if (modal._checkIn && dateStr > modal._checkIn && isBooked) {
      let allClear = true;
      let cur = new Date(modal._checkIn + 'T00:00:00');
      cur.setDate(cur.getDate() + 1);
      while (toDateStr(cur) < dateStr) {
        const d2 = modal._calendarDays[toDateStr(cur)];
        if (d2 && d2.status !== 'available') { allClear = false; break; }
        cur.setDate(cur.getDate() + 1);
      }
      if (allClear) { isValidCheckout = true; isCheckoutOnly = true; }
    }
    const isDisabled = isPast || isUnavail || (isBooked && !isCheckoutOnly);
    const isCI    = modal._checkIn  === dateStr;
    const isCO    = modal._checkOut === dateStr;
    const inRange = modal._checkIn && modal._checkOut &&
                    dateStr > modal._checkIn && dateStr < modal._checkOut;
    const isToday = dateStr === today;

    let cls = 'nf-cal-day';
    if (isPast)                            cls += ' nf-cal-past';
    else if (isUnavail)                    cls += ' nf-cal-unavailable';
    else if (isCheckoutOnly && !isCO)      cls += ' nf-cal-checkout-only';
    else if (isBooked)                     cls += ' nf-cal-unavailable';
    if (isCI)        cls += ' nf-cal-checkin';
    else if (isCO)   cls += ' nf-cal-checkout';
    else if (inRange) cls += ' nf-cal-in-range';
    if (isToday)     cls += ' nf-cal-today';

    const dis = isDisabled ? 'disabled' : '';
    cells += '<td><button class="' + cls + '" data-date="' + dateStr + '" ' + dis + '>' + d + '</button></td>';

    if ((firstDay + d) % 7 === 0 && d < daysInMonth) cells += '</tr><tr>';
  }

  const now      = new Date();
  const canPrev  = year > now.getFullYear() || (year === now.getFullYear() && month > now.getMonth());
  const prevYear  = month === 0 ? year - 1 : year;
  const prevMonth = month === 0 ? 11 : month - 1;
  const nextYear  = month === 11 ? year + 1 : year;
  const nextMonth = month === 11 ? 0 : month + 1;

  const label = modal._selecting === 'in' ? 'Select check-in date' : 'Select check-out date';

  container.innerHTML =
    '<p style="font-family:"Source Serif 4",serif;font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:#7A6E62;margin-bottom:.75rem;">' + label + '</p>' +
    '<div class="nf-cal-header">' +
      '<button class="nf-cal-nav" id="nf-cal-prev"' + (canPrev ? '' : ' disabled style="opacity:.3;cursor:not-allowed;"') + '>‹</button>' +
      '<span class="nf-cal-month">' + monthNames[month] + ' ' + year + '</span>' +
      '<button class="nf-cal-nav" id="nf-cal-next">›</button>' +
    '</div>' +
    '<table class="nf-cal-grid"><thead><tr>' +
      '<th>Su</th><th>Mo</th><th>Tu</th><th>We</th><th>Th</th><th>Fr</th><th>Sa</th>' +
    '</tr></thead><tbody><tr>' + cells + '</tr></tbody></table>';

  container.querySelector('#nf-cal-prev').addEventListener('click', () => {
    modal._viewYear  = prevYear;
    modal._viewMonth = prevMonth;
    renderCalendar(modal);
  });
  container.querySelector('#nf-cal-next').addEventListener('click', () => {
    modal._viewYear  = nextYear;
    modal._viewMonth = nextMonth;
    renderCalendar(modal);
  });

  container.querySelectorAll('.nf-cal-day:not([disabled])').forEach(function(btn) {
    btn.addEventListener('click', function() { handleDayClick(modal, btn.dataset.date); });
  });
}

function handleDayClick(modal, dateStr) {
  const errEl = modal.querySelector('#nf-dates-error');
  setError(errEl, '');

  if (modal._selecting === 'in') {
    modal._checkIn   = dateStr;
    modal._checkOut  = null;
    modal._selecting = 'out';
    // minNights enforcement removed — Guesty quote API handles invalid stay lengths.
    modal._minNights = 1;
    updateDateDisplay(modal);
    renderCalendar(modal);
    return;
  }

  if (dateStr <= modal._checkIn) {
    setError(errEl, 'Check-out must be after check-in.');
    return;
  }

  const nights = Math.round((new Date(dateStr) - new Date(modal._checkIn)) / 86400000);
  if (nights < modal._minNights) {
    setError(errEl, 'Minimum stay is ' + modal._minNights + ' night' + (modal._minNights !== 1 ? 's' : '') + '. Please select a later check-out.');
    return;
  }

  // Check for blocked nights strictly between check-in and checkout.
  // The checkout date itself may be booked (next guest check-in) — that is valid.
  let cursor = addDays(new Date(modal._checkIn + 'T00:00:00'), 1);
  while (toDateStr(cursor) < dateStr) {
    const ds  = toDateStr(cursor);
    const day = modal._calendarDays[ds];
    if (day && day.status !== 'available') {
      setError(errEl, 'Your range includes unavailable nights. Please choose a different check-out.');
      return;
    }
    cursor = addDays(cursor, 1);
  }

  modal._checkOut  = dateStr;
  modal._selecting = 'in';
  updateDateDisplay(modal);
  renderCalendar(modal);

  modal.querySelector('#nf-btn-quote').disabled = false;
  modal.querySelector('#nf-btn-quote').textContent = 'Get Quote →';
}

function updateDateDisplay(modal) {
  const ciDisplay = modal.querySelector('#nf-display-checkin');
  const coDisplay = modal.querySelector('#nf-display-checkout');
  const ciBox     = modal.querySelector('#nf-box-checkin');
  const coBox     = modal.querySelector('#nf-box-checkout');

  if (modal._checkIn) {
    ciDisplay.textContent = formatDate(modal._checkIn);
    ciDisplay.classList.remove('nf-placeholder');
  } else {
    ciDisplay.textContent = 'Select date';
    ciDisplay.classList.add('nf-placeholder');
  }

  if (modal._checkOut) {
    coDisplay.textContent = formatDate(modal._checkOut);
    coDisplay.classList.remove('nf-placeholder');
  } else {
    coDisplay.textContent = 'Select date';
    coDisplay.classList.add('nf-placeholder');
  }

  ciBox.classList.toggle('nf-date-active', modal._selecting === 'in');
  coBox.classList.toggle('nf-date-active', modal._selecting === 'out');
}


async function handleQuoteStep(modal, propertySlug) {
  const checkIn  = modal._checkIn;
  const checkOut = modal._checkOut;
  const guests   = parseInt(modal.querySelector('#nf-guests').value, 10);
  const errEl    = modal.querySelector('#nf-dates-error');

  setError(errEl, '');

  if (!checkIn || !checkOut) return setError(errEl, 'Please select check-in and check-out dates.');
  if (checkOut <= checkIn)   return setError(errEl, 'Check-out must be after check-in.');
  if (guests < 1)            return setError(errEl, 'At least 1 guest required.');

  modal.querySelector('#nf-btn-quote').disabled = true;
  showLoading(modal, true);

  try {
    const coupon = (modal.querySelector('#nf-coupon')?.value || '').trim().toUpperCase() || null;
    const quote = await getQuote(propertySlug, checkIn, checkOut, guests, coupon);
    modal._coupon = coupon;

    // Store for reservation step
    modal._quote    = quote;
    // _checkIn and _checkOut already set by calendar
    modal._guests   = guests;

    // Build quote display
    const nights     = quote.nights;
    const nightRate  = formatCurrency(quote.nightlyRate, quote.currency);
    const fees       = formatCurrency(quote.fees, quote.currency);
    const taxes      = formatCurrency(quote.taxes, quote.currency);
    const total      = formatCurrency(quote.total, quote.currency);

    modal.querySelector('#nf-quote-title').textContent =
      `${formatDate(checkIn)} – ${formatDate(checkOut)} · ${nights} night${nights !== 1 ? 's' : ''}`;

    // Map rate plan name to discount percentage
    const planDiscounts = {
      'direct book 1-2 day':       0,
      'direct book 3-5 day':       3,
      'direct book 6-7 day':       5,
      'direct book 8-14 day stay': 10,
      'direct book 15-21 day sta': 12,
      'direct book 22-29 day sta': 15,
    };
    const planKey     = (quote.ratePlanName || '').toLowerCase().substring(0, 20);
    const discountPct = Object.entries(planDiscounts).find(([k]) => planKey.startsWith(k))?.[1] ?? 0;

    const accommodation   = quote.nightlyRate * nights;
    const discountAmount  = discountPct > 0 ? Math.round(accommodation * discountPct / (100 - discountPct)) : 0;
    const airbnbServiceFee = Math.round(accommodation * 0.14);
    const totalSavings    = discountAmount + airbnbServiceFee;

    modal.querySelector('#nf-quote-block').innerHTML = `
      <div class="nf-quote-line"><span>${nightRate} × ${nights} night${nights !== 1 ? 's' : ''}</span><span>${formatCurrency(accommodation, quote.currency)}</span></div>
      ${discountPct > 0 ? `<div class="nf-quote-line" style="color:#C4724A;"><span>Direct booking discount</span><span>−${formatCurrency(discountAmount, quote.currency)}</span></div>` : ''}
      ${quote.fees  ? `<div class="nf-quote-line"><span>Fees</span><span>${fees}</span></div>` : ''}
      ${quote.taxes ? `<div class="nf-quote-line"><span>Taxes</span><span>${taxes}</span></div>` : ''}
      <div class="nf-quote-line"><span style="color:#F2EDE4; font-weight:400;">Total</span><span class="nf-quote-total">${total}</span></div>
      ${totalSavings > 0 ? `<div style="margin-top:1rem;padding:.85rem 1rem;background:rgba(139,58,26,.25);border:1px solid rgba(139,58,26,.5);font-family:'Source Serif 4',serif;font-size:.88rem;color:#F2EDE4;letter-spacing:.04em;line-height:1.5;">You're saving approximately <strong style="font-size:1.05rem;">${formatCurrency(totalSavings, quote.currency)}</strong> vs Airbnb — your direct booking discount plus no service fees.</div>` : ''}
    `;

    // ── Split payment notice in quote block ───────────────────────────────
    const todayQ   = new Date(); todayQ.setHours(0,0,0,0);
    const checkInQ = new Date(checkIn + 'T00:00:00');
    const daysOutQ = Math.round((checkInQ - todayQ) / 86400000);

    const nightsForSplit = quote.nights || Math.round((checkInQ - new Date(modal._checkOut + 'T00:00:00')) / 86400000) * -1;
    if (daysOutQ >= 30 && nightsForSplit >= 3) {
      const halfAmt   = formatCurrency(quote.total / 2, quote.currency);
      const secondDQ  = new Date(checkInQ); secondDQ.setDate(secondDQ.getDate() - 30);
      const secondFmt = secondDQ.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

      // Cancel window based on stay length — same tier logic as short-stay block
      const nightsQ = nightsForSplit;
      let cancelDaysQ;
      if (nightsQ <= 2)      cancelDaysQ = 5;
      else if (nightsQ <= 5) cancelDaysQ = 7;
      else if (nightsQ <= 7) cancelDaysQ = 14;
      else                   cancelDaysQ = 30;

      const cancelDeadlineSplitDQ = new Date(checkInQ);
      cancelDeadlineSplitDQ.setDate(cancelDeadlineSplitDQ.getDate() - cancelDaysQ);
      const cancelDeadlineSplitFmt = cancelDeadlineSplitDQ.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

      const splitHTML = `
        <div style="margin-top:1rem;padding:.85rem 1rem;background:rgba(28,23,20,.6);border:1px solid rgba(212,202,184,.15);font-family:'Source Serif 4',serif;font-size:.82rem;color:#F2EDE4;line-height:1.65;">
          <div style="font-family:'Bebas Neue',sans-serif;font-size:.72rem;letter-spacing:.2em;color:#C4724A;margin-bottom:.4rem;">PAYMENT SCHEDULE</div>
          <div style="display:flex;justify-content:space-between;padding:.25rem 0;border-bottom:1px solid rgba(212,202,184,.08);">
            <span style="color:#A89880;">Due today (50% deposit)</span>
            <span>${halfAmt}</span>
          </div>
          <div style="display:flex;justify-content:space-between;padding:.25rem 0;">
            <span style="color:#A89880;">Due ${secondFmt}</span>
            <span>${halfAmt}</span>
          </div>
          <div style="margin-top:.75rem;padding:.65rem .85rem;background:rgba(242,237,228,.04);border:1px solid rgba(212,202,184,.12);font-size:.78rem;color:#A89880;line-height:1.8;">
            <div style="font-family:'Bebas Neue',sans-serif;font-size:.68rem;letter-spacing:.18em;color:#7A6E62;margin-bottom:.35rem;">CANCELLATION TERMS</div>
            <div style="display:flex;justify-content:space-between;padding:.15rem 0;border-bottom:1px solid rgba(212,202,184,.06);">
              <span>Cancel before ${cancelDeadlineSplitFmt}</span>
              <span style="color:#F2EDE4;">Full refund of deposit</span>
            </div>
            <div style="display:flex;justify-content:space-between;padding:.15rem 0;">
              <span>Cancel after ${cancelDeadlineSplitFmt}</span>
              <span style="color:#F2EDE4;">No refund</span>
            </div>
          </div>
          <div style="margin-top:.6rem;padding:.6rem .85rem;background:rgba(242,237,228,.03);border:1px solid rgba(212,202,184,.08);font-size:.78rem;color:#A89880;line-height:1.6;display:flex;align-items:center;justify-content:space-between;gap:1rem;">
            <span>Still not certain about your plans? Travel insurance can protect your investment.</span>
            <a href="https://www.withfaye.com" target="_blank" rel="noopener" style="white-space:nowrap;font-family:'Bebas Neue',sans-serif;font-size:.68rem;letter-spacing:.14em;color:#C4724A;text-decoration:none;border-bottom:1px solid rgba(139,58,26,.4);padding-bottom:.1rem;">Explore Faye →</a>
          </div>
        </div>`;
      modal.querySelector('#nf-quote-block').insertAdjacentHTML('beforeend', splitHTML);
      // Update footer line under the book button
      const footer = modal.querySelector('#nf-payment-footer');
      if (footer) footer.textContent = `Secured by Stripe · ${halfAmt} charged today · balance due ${secondFmt}`;
    } else {
      // ── Short-stay cancellation block (non-split bookings) ───────────────
      // Calculate nights from checkIn/checkOut already on modal
      const checkOutQ = new Date(modal._checkOut + 'T00:00:00');
      const nights    = nightsForSplit;

      // Tier: cancel window scales with stay length, penalty always 50%
      let cancelDays, tierLabel;
      if (nights <= 2)      { cancelDays = 5;  tierLabel = '5 days';  }
      else if (nights <= 5) { cancelDays = 7;  tierLabel = '7 days';  }
      else                  { cancelDays = 14; tierLabel = '14 days'; }

      const cancelDeadlineDQ = new Date(checkInQ);
      cancelDeadlineDQ.setDate(cancelDeadlineDQ.getDate() - cancelDays);
      const cancelDeadlineFmt = cancelDeadlineDQ.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      const halfAmtShort = formatCurrency(quote.total / 2, quote.currency);

      const shortHTML = `
        <div style="margin-top:1rem;padding:.85rem 1rem;background:rgba(28,23,20,.6);border:1px solid rgba(212,202,184,.15);font-family:'Source Serif 4',serif;font-size:.82rem;color:#F2EDE4;line-height:1.65;">
          <div style="font-family:'Bebas Neue',sans-serif;font-size:.72rem;letter-spacing:.2em;color:#C4724A;margin-bottom:.4rem;">CANCELLATION TERMS</div>
          <div style="display:flex;justify-content:space-between;padding:.25rem 0;border-bottom:1px solid rgba(212,202,184,.08);">
            <span style="color:#A89880;">Cancel before ${cancelDeadlineFmt}</span>
            <span>Full refund</span>
          </div>
          <div style="display:flex;justify-content:space-between;padding:.25rem 0;border-bottom:1px solid rgba(212,202,184,.08);">
            <span style="color:#A89880;">Cancel within ${tierLabel} of check-in</span>
            <span>50% kept (${halfAmtShort})</span>
          </div>
          <div style="display:flex;justify-content:space-between;padding:.25rem 0;">
            <span style="color:#A89880;">Full payment</span>
            <span>Due at booking</span>
          </div>
          <div style="margin-top:.6rem;padding:.6rem .85rem;background:rgba(242,237,228,.03);border:1px solid rgba(212,202,184,.08);font-size:.78rem;color:#A89880;line-height:1.6;display:flex;align-items:center;justify-content:space-between;gap:1rem;">
            <span>Still not certain about your plans? Travel insurance can protect your investment.</span>
            <a href="https://www.withfaye.com" target="_blank" rel="noopener" style="white-space:nowrap;font-family:'Bebas Neue',sans-serif;font-size:.68rem;letter-spacing:.14em;color:#C4724A;text-decoration:none;border-bottom:1px solid rgba(139,58,26,.4);padding-bottom:.1rem;">Explore Faye →</a>
          </div>
        </div>`;
      modal.querySelector('#nf-quote-block').insertAdjacentHTML('beforeend', shortHTML);
      // ────────────────────────────────────────────────────────────────────
    }

    showLoading(modal, false);
    showStep(modal, 'guest');
    initGuestStep(modal, propertySlug);

  } catch (err) {
    showLoading(modal, false);
    modal.querySelector('#nf-btn-quote').disabled = false;

    let msg = 'Unable to get a quote right now. Please try again or <a href="https://bookreserveraton.guestybookings.com" target="_blank" style="color:#C4724A;">check availability on Airbnb</a>.';

    if (err.message.includes('LISTING_IS_NOT_AVAILABLE') || err.message.includes('not applicable')) {
      msg = "Dates not available due to booking restrictions. Try different dates or a longer stay.";
    } else if (err.message.includes('minNights') || err.message.includes('minimum')) {
      msg = `A minimum stay applies for those dates. Please try a longer stay.`;
    } else if (err.message.includes('advanceNotice') || err.message.includes('advance')) {
      msg = 'Those dates require more advance notice. Please book further out.';
    } else if (err.message.includes('unavailable') || err.message.includes('blocked')) {
      msg = "Those dates are not available. Please choose different dates.";
    }

    setError(errEl, msg);
  }
}

function initGuestStep(modal, propertySlug) {

  // ── Promo code Apply button ──────────────────────────────────────────────
  const applyBtn  = modal.querySelector('#nf-btn-apply-coupon');
  const couponMsg = modal.querySelector('#nf-coupon-msg');

  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      const code = (modal.querySelector('#nf-coupon')?.value || '').trim().toUpperCase();
      if (!code) { couponMsg.style.color = '#A89880'; couponMsg.textContent = 'Please enter a promo code.'; return; }

      applyBtn.disabled    = true;
      applyBtn.textContent = 'Applying…';
      couponMsg.textContent = '';

      try {
        const newQuote = await getQuote(propertySlug, modal._checkIn, modal._checkOut, modal._guests, code);
    if (newQuote.total < modal._quote.total) {
  const savedAmt = modal._quote.total - newQuote.total;
  modal._quote  = newQuote;
  modal._coupon = code;
  couponMsg.style.color = '#4CAF50';
  couponMsg.textContent = `Code applied — you saved ${formatCurrency(savedAmt, newQuote.currency)}!`;

  // Re-render quote numbers only — do NOT call handleQuoteStep or initGuestStep
  // as that would destroy and re-create #nf-card-element, unmounting Stripe
  const nights    = newQuote.nights;
  const nightRate = formatCurrency(newQuote.nightlyRate, newQuote.currency);
  const fees      = formatCurrency(newQuote.fees, newQuote.currency);
  const taxes     = formatCurrency(newQuote.taxes, newQuote.currency);
  const total     = formatCurrency(newQuote.total, newQuote.currency);

  modal.querySelector('#nf-quote-title').textContent =
    `${nights} night${nights !== 1 ? 's' : ''} · ${formatDate(modal._checkIn)} – ${formatDate(modal._checkOut)}`;

  modal.querySelector('#nf-quote-block').innerHTML = `
    <div class="nf-quote-line"><span>${nights} night${nights !== 1 ? 's' : ''} × ${nightRate}</span><span>${formatCurrency(newQuote.nightlyRate * nights, newQuote.currency)}</span></div>
    <div class="nf-quote-line"><span>Fees</span><span>${fees}</span></div>
    <div class="nf-quote-line"><span>Taxes</span><span>${taxes}</span></div>
    <div class="nf-quote-line"><span class="nf-quote-total">Total</span><span class="nf-quote-total">${total}</span></div>`;

  // Update Stripe element amount to match new total
  if (modal._elements) {
    const newTotalCents = Math.round(newQuote.total * 100);
    modal._elements.update({ amount: newTotalCents });
  }
        } else {
          couponMsg.style.color   = '#C4724A';
          couponMsg.textContent   = 'Code not valid or already applied.';
        }
      } catch (err) {
        couponMsg.style.color   = '#C4724A';
        couponMsg.textContent   = 'Invalid promo code.';
      } finally {
        applyBtn.disabled    = false;
        applyBtn.textContent = 'Apply';
      }
    });

    // Also allow Enter key in the input
    modal.querySelector('#nf-coupon')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyBtn.click(); }
    });
  }
  // ────────────────────────────────────────────────────────────────────────

  // Mount Stripe Elements
  // Stripe publishable key — replace with real key before deploy
  const STRIPE_PK = 'pk_live_51QNJjTLWkIrYPcBlR0Jq16lRdBiSRn3TjcCpIBLopzuVTpTdKatbhLxOi1C9ms9hkG5Qy6FMxrmW6UqJEuZGiKDj00U6OCkndt';

  if (typeof Stripe === 'undefined') {
    // Lazy-load Stripe.js
    const script = document.createElement('script');
    script.src = 'https://js.stripe.com/v3/';
    script.onload = () => mountStripe(modal, propertySlug, STRIPE_PK);
    document.head.appendChild(script);
  } else {
    mountStripe(modal, propertySlug, STRIPE_PK);
  }
}

function mountStripe(modal, propertySlug, pk) {
  const stripe = Stripe(pk);

  // ── Split payment detection ──────────────────────────────────────────────
  // Trigger: check-in is 30+ days from today
  // First charge: 50% of total · Second charge: remaining 50% at 30 days before check-in
  const todayD    = new Date(); todayD.setHours(0,0,0,0);
  const checkInD  = new Date(modal._checkIn + 'T00:00:00');
  const daysOut   = Math.round((checkInD - todayD) / 86400000);
  const nightsForCharge = modal._quote?.nights || Math.round((new Date(modal._checkOut + 'T00:00:00') - new Date(modal._checkIn + 'T00:00:00')) / 86400000);
  const isSplit   = daysOut >= 30 && nightsForCharge >= 3;

  const totalCents      = Math.round((modal._quote?.total || 100) * 100);
  const firstChargeCents = isSplit ? Math.round(totalCents * 0.5) : totalCents;

  // Compute second charge date: check-in minus 30 days
  const secondD = new Date(checkInD);
  secondD.setDate(secondD.getDate() - 30);
  const secondChargeDate = secondD.toISOString().split('T')[0];

  // Store on modal for use in handleBookStep
  modal._isSplit          = isSplit;
  modal._firstChargeCents = firstChargeCents;
  modal._totalCents       = totalCents;
  modal._secondChargeDate = secondChargeDate;
  modal._daysOut          = daysOut;
  // ────────────────────────────────────────────────────────────────────────

  const elements = stripe.elements({ appearance: stripeAppearance(), mode: 'payment', amount: firstChargeCents, currency: 'usd', setup_future_usage: 'off_session', payment_method_types: ['card'] });
  const payment  = elements.create('payment', { layout: 'tabs' });

  payment.mount('#nf-card-element');
  payment.on('change', e => {
    modal.querySelector('#nf-btn-book').disabled = !e.complete;
  });

  modal._stripe   = stripe;
  modal._elements = elements;

  modal.querySelector('#nf-btn-book').addEventListener('click', () =>
    handleBookStep(modal, propertySlug, stripe, elements)
  );
}

async function handleBookStep(modal, propertySlug, stripe, elements) {
  const first = modal.querySelector('#nf-first').value.trim();
  const last  = modal.querySelector('#nf-last').value.trim();
  const email = modal.querySelector('#nf-email').value.trim();
  const phone = modal.querySelector('#nf-phone').value.trim();
  const errEl = modal.querySelector('#nf-guest-error');

  setError(errEl, '');

  if (!first || !last)          return setError(errEl, 'Please enter your full name.');
  if (!email || !email.includes('@')) return setError(errEl, 'Please enter a valid email address.');
  if (!phone)                        return setError(errEl, 'Please enter a phone number.');

  modal.querySelector('#nf-btn-book').disabled = true;
  modal.querySelector('#nf-btn-book').textContent = 'Processing…';

try {
  // Step 1: Submit elements first (required by Stripe before createConfirmationToken)
  const { error: submitError } = await elements.submit();
  if (submitError) {
    setError(errEl, submitError.message);
    modal.querySelector('#nf-btn-book').disabled = false;
    modal.querySelector('#nf-btn-book').textContent = 'Complete Reservation →';
    return;
  }

  // Step 2: Now safe to create ConfirmationToken
  const { confirmationToken, error } = await stripe.createConfirmationToken({
    elements,
    params: {
      payment_method_data: {
        billing_details: { name: first + ' ' + last, email },
      },
    },
  });

    if (error) throw new Error(error.message);

const confirmation = await createReservation(
  propertySlug,
  modal._checkIn,
  modal._checkOut,
  modal._guests,
  { firstName: first, lastName: last, email, phone },
  modal._quote,
  confirmationToken.id,
  modal._quote?.raw?.rates?.ratePlans?.[0]?.ratePlan?._id
);

    // ── Store pending second charge if split payment ─────────────────────
    if (modal._isSplit && confirmation.paymentMethodId) {
      try {
        await fetch('/.netlify/functions/store-pending-charge', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reservationId:       confirmation.reservationId,
            confirmationCode:    confirmation.confirmationCode,
            guestEmail:          email,
            guestName:           first + ' ' + last,
            propertySlug,
            checkIn:             modal._checkIn,
            secondChargeAmount:  modal._totalCents - modal._firstChargeCents,
            secondChargeDate:    modal._secondChargeDate,
            guestyPaymentMethodId: confirmation.paymentMethodId,
            status:              'pending',
          }),
        });
      } catch (blobErr) {
        // Non-fatal — log but don't block confirmation screen
        console.error('Failed to store pending charge:', blobErr);
      }
    }
    // ────────────────────────────────────────────────────────────────────

    // ── Send branded booking confirmation email ──────────────────────────
    try {
      await fetch('/.netlify/functions/send-booking-confirmation', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestEmail:       email,
          guestName:        first + ' ' + last,
          confirmationCode: confirmation.confirmationCode,
          propertySlug,
          checkIn:          modal._checkIn,
          checkOut:         modal._checkOut,
          nights:           modal._quote.nights,
          total:            modal._quote.total,
          currency:         modal._quote.currency,
          isSplit:          modal._isSplit || false,
          firstChargeAmt:   modal._isSplit ? modal._firstChargeCents / 100 : modal._quote.total,
          secondChargeAmt:  modal._isSplit ? (modal._totalCents - modal._firstChargeCents) / 100 : null,
          secondChargeDate: modal._isSplit ? modal._secondChargeDate : null,
        }),
      });
    } catch (emailErr) {
      // Non-fatal — booking is confirmed, email failure doesn't block guest
      console.error('Confirmation email failed:', emailErr);
    }
    // ────────────────────────────────────────────────────────────────────

    // Update confirmation screen
    modal.querySelector('#nf-confirm-code').textContent = confirmation.confirmationCode;
    if (modal._isSplit) {
      const secondFormatted = new Date(modal._secondChargeDate + 'T00:00:00')
        .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      const secondAmt = formatCurrency((modal._totalCents - modal._firstChargeCents) / 100, modal._quote.currency);
      const firstAmt  = formatCurrency(modal._firstChargeCents / 100, modal._quote.currency);
      const splitNote = modal.querySelector('#nf-confirm-split-note');
      if (splitNote) {
        splitNote.style.display = 'block';
        splitNote.innerHTML = `Your deposit of <strong>${firstAmt}</strong> has been charged today. Your remaining balance of <strong>${secondAmt}</strong> will be automatically charged on <strong>${secondFormatted}</strong>. Free cancellation before ${secondFormatted} — see your confirmation email for full cancellation terms.`;
      }
    }
    showStep(modal, 'confirm');

  } catch (err) {
    modal.querySelector('#nf-btn-book').disabled = false;
    modal.querySelector('#nf-btn-book').textContent = 'Complete Reservation →';
    setError(errEl, err.message || 'Something went wrong. Please try again.');
  }
}

// ─── STRIPE APPEARANCE ──────────────────────────────────────────────────────
// Matches the NF design system exactly

function stripeAppearance() {
  return {
    theme: 'night',
    variables: {
      colorPrimary:       '#8B3A1A',
      colorBackground:    'rgba(242,237,228,0.05)',
      colorText:          '#F2EDE4',
      colorDanger:        '#C4724A',
      fontFamily:         "'Source Serif 4', serif",
      borderRadius:       '0px',
      colorTextPlaceholder: 'rgba(242,237,228,0.3)',
    },
    rules: {
      '.Input': {
        border:     '1px solid rgba(212,202,184,0.2)',
        boxShadow:  'none',
        padding:    '0.65rem 0.85rem',
      },
      '.Input:focus': { border: '1px solid #8B3A1A' },
    },
  };
}

// ─── UTILS ──────────────────────────────────────────────────────────────────

function toDateStr(date) {
  return date.toISOString().split('T')[0];
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function addMonths(date, n) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + n);
  return d;
}

function formatCurrency(amount, currency = 'USD') {
  return new Intl.NumberFormat('en-US', {
    style:                 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount); // Guesty BE-API returns amounts in dollars
}

function formatDate(str) {
  return new Date(str + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric'
  });
}
  
