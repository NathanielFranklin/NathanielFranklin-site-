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

const GUESTY_CONFIG = {
  clientId:     '0oau3haeqhfhLB1315d7',
  clientSecret: 'V-2HKQdPbeuPXKmyLGfmMwCB52cQNuDwlVlln8AxuK0wtv_R9wSJqXftfqKojuIr',
  apiBase:      'https://booking.guesty.com/api',   // BE-API base
  tokenUrl:     'https://booking.guesty.com/oauth2/token',
};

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
// BE-API uses OAuth2 client_credentials flow.
// Token is cached in memory for the session (expires in ~1hr).

let _token = null;
let _tokenExpiry = 0;

async function getToken() {
  if (_token && Date.now() < _tokenExpiry) return _token;

 const params = new URLSearchParams();
params.append('grant_type', 'client_credentials');
params.append('client_id', GUESTY_CONFIG.clientId);
params.append('client_secret', GUESTY_CONFIG.clientSecret);
params.append('scope', 'booking_engine:api');

const res = await fetch('https://booking.guesty.com/oauth2/token', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'accept': 'application/json',
    'cache-control': 'no-cache,no-cache',
    'client_id': GUESTY_CONFIG.clientId,
    'client_secret': GUESTY_CONFIG.clientSecret,
  },
  body: params,
});
  if (!res.ok) throw new Error('Guesty auth failed — check credentials');
  const data = await res.json();
  _token = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 60) * 1000; // 1min buffer
  return _token;
}

async function apiGet(path, params = {}) {
  const token = await getToken();
  const url = new URL(GUESTY_CONFIG.apiBase + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`API error ${res.status}: ${path}`);
  return res.json();
}

async function apiPost(path, body) {
  const token = await getToken();
  const res = await fetch(GUESTY_CONFIG.apiBase + path, {
    method:  'POST',
    headers: {
      Authorization:  `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `API error ${res.status}`);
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

export async function getQuote(propertySlug, checkIn, checkOut, guests = 2) {
  const propertyId = PROPERTIES[propertySlug];
  if (!propertyId) throw new Error(`Unknown property: ${propertySlug}`);

  const data = await apiGet(`/listings/${propertyId}/quote`, {
    checkIn,
    checkOut,
    guests: String(guests),
  });

  return {
    nightlyRate: data.prices?.nightlyRate  ?? data.nightlyRate,
    nights:      data.nights               ?? data.numberOfNights,
    fees:        data.prices?.fees         ?? data.totalFees       ?? 0,
    taxes:       data.prices?.taxes        ?? data.totalTaxes      ?? 0,
    total:       data.prices?.total        ?? data.totalPrice,
    currency:    data.currency             ?? 'USD',
    raw:         data,  // keep full response for reservation creation
  };
}

// ─── RESERVATION ────────────────────────────────────────────────────────────
// Creates a reservation in Guesty. Guesty syncs this to Airbnb/VRBO
// calendars automatically, preventing double-bookings.
//
// guestInfo: { firstName, lastName, email, phone }
// quoteData: the raw quote object returned by getQuote()
// paymentToken: Stripe PaymentMethod ID (from Stripe.js confirmCardPayment)

export async function createReservation(propertySlug, checkIn, checkOut, guests, guestInfo, quoteData, paymentToken) {
  const propertyId = PROPERTIES[propertySlug];
  if (!propertyId) throw new Error(`Unknown property: ${propertySlug}`);

  // Step 1 — create or find guest in Guesty
  const guestRes = await apiPost('/guests', {
    firstName: guestInfo.firstName,
    lastName:  guestInfo.lastName,
    email:     guestInfo.email,
    phone:     guestInfo.phone || '',
  });
  const guestId = guestRes._id ?? guestRes.id;

  // Step 2 — create reservation
  const reservationRes = await apiPost('/reservations', {
    listingId:  propertyId,
    checkIn,
    checkOut,
    guestsCount: guests,
    guestId,
    source:      'direct',
    payment: {
      provider:     'stripe',
      paymentToken,   // Stripe PaymentMethod ID
      amount:         quoteData.raw?.prices?.total ?? quoteData.total,
      currency:       quoteData.currency,
    },
    quoteId: quoteData.raw?._id ?? quoteData.raw?.quoteId,
  });

  return {
    confirmationCode: reservationRes.confirmationCode,
    reservationId:    reservationRes._id,
    status:           reservationRes.status,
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
@media (max-width: 600px) { #nf-booking-inner { width: 100vw; max-height: 100vh; border: none; } }
#nf-modal-close {
  position: absolute; top: 1rem; right: 1.25rem;
  background: none; border: 1px solid rgba(212,202,184,.2);
  color: #A89880; font-size: .85rem; cursor: pointer;
  padding: .3rem .65rem; font-family: 'Source Serif 4', serif;
  letter-spacing: .1em; transition: all .2s;
}
#nf-modal-close:hover { color: #F2EDE4; border-color: #F2EDE4; }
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

    <div class="nf-row">
      <div class="nf-field">
        <label class="nf-label" for="nf-checkin">Check In</label>
        <input class="nf-input" type="date" id="nf-checkin" />
      </div>
      <div class="nf-field">
        <label class="nf-label" for="nf-checkout">Check Out</label>
        <input class="nf-input" type="date" id="nf-checkout" />
      </div>
    </div>

    <div class="nf-field">
      <label class="nf-label" for="nf-guests">Guests</label>
      <input class="nf-input" type="number" id="nf-guests" value="2" min="1" max="10" />
    </div>

    <div id="nf-dates-error"></div>
    <button class="nf-btn" id="nf-btn-quote">Get Quote →</button>
  </div>

  <!-- LOADING -->
  <div id="nf-loading">Checking availability…</div>

  <!-- STEP 2: QUOTE + GUEST INFO -->
  <div id="nf-step-guest">
    <p class="nf-modal-eyebrow">Your Stay</p>
    <p class="nf-modal-title" id="nf-quote-title">—</p>

    <div class="nf-quote-block" id="nf-quote-block"></div>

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
      <label class="nf-label" for="nf-phone">Phone (optional)</label>
      <input class="nf-input" type="tel" id="nf-phone" placeholder="+1 (505) 000-0000" />
    </div>

    <!-- Stripe card element mounts here -->
    <div class="nf-field">
      <label class="nf-label">Payment</label>
      <div id="nf-card-element" class="nf-input" style="padding-top:.75rem; padding-bottom:.75rem;"></div>
    </div>

    <div id="nf-guest-error"></div>
    <button class="nf-btn" id="nf-btn-book" disabled>Complete Reservation →</button>
    <p style="font-family:'Source Serif 4',serif; font-size:.72rem; color:#7A6E62; margin-top:.75rem; text-align:center;">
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
    <p style="font-family:'Source Serif 4',serif; font-size:.85rem; color:#A89880; line-height:1.7;">
      A confirmation has been sent to your email. If you have questions
      before arrival, reach out at
      <a href="mailto:nathaniel@nathanielfranklin.com" style="color:#C4724A;">nathaniel@nathanielfranklin.com</a>.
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

// Enforce today as minimum date
function initDateStep(modal, propertySlug) {
  const today = toDateStr(new Date());
  modal.querySelector('#nf-checkin').min = today;
  modal.querySelector('#nf-checkout').min = today;

  // Auto-advance checkout when checkin set, focus checkout so checkin calendar dismisses
  modal.querySelector('#nf-checkin').addEventListener('change', e => {
    const co = modal.querySelector('#nf-checkout');
    if (!co.value || co.value <= e.target.value) {
      co.value = toDateStr(addDays(new Date(e.target.value + 'T00:00:00'), 1));
    }
    co.min = toDateStr(addDays(new Date(e.target.value + 'T00:00:00'), 1));
    setTimeout(() => co.focus(), 50);
  });

  // Dismiss checkout calendar after selection
  modal.querySelector('#nf-checkout').addEventListener('change', () => {
    setTimeout(() => modal.querySelector('#nf-checkout').blur(), 50);
  });

  modal.querySelector('#nf-btn-quote').addEventListener('click', () =>
    handleQuoteStep(modal, propertySlug)
  );
}

async function handleQuoteStep(modal, propertySlug) {
  const checkIn  = modal.querySelector('#nf-checkin').value;
  const checkOut = modal.querySelector('#nf-checkout').value;
  const guests   = parseInt(modal.querySelector('#nf-guests').value, 10);
  const errEl    = modal.querySelector('#nf-dates-error');

  setError(errEl, '');

  if (!checkIn || !checkOut) return setError(errEl, 'Please select check-in and check-out dates.');
  if (checkOut <= checkIn)   return setError(errEl, 'Check-out must be after check-in.');
  if (guests < 1)            return setError(errEl, 'At least 1 guest required.');

  modal.querySelector('#nf-btn-quote').disabled = true;
  showLoading(modal, true);

  try {
    const quote = await getQuote(propertySlug, checkIn, checkOut, guests);

    // Store for reservation step
    modal._quote    = quote;
    modal._checkIn  = checkIn;
    modal._checkOut = checkOut;
    modal._guests   = guests;

    // Build quote display
    const nights     = quote.nights;
    const nightRate  = formatCurrency(quote.nightlyRate, quote.currency);
    const fees       = formatCurrency(quote.fees, quote.currency);
    const taxes      = formatCurrency(quote.taxes, quote.currency);
    const total      = formatCurrency(quote.total, quote.currency);

    modal.querySelector('#nf-quote-title').textContent =
      `${formatDate(checkIn)} – ${formatDate(checkOut)} · ${nights} night${nights !== 1 ? 's' : ''}`;

    modal.querySelector('#nf-quote-block').innerHTML = `
      <div class="nf-quote-line"><span>${nightRate} × ${nights} night${nights !== 1 ? 's' : ''}</span><span>${formatCurrency(quote.nightlyRate * nights, quote.currency)}</span></div>
      ${quote.fees  ? `<div class="nf-quote-line"><span>Fees</span><span>${fees}</span></div>` : ''}
      ${quote.taxes ? `<div class="nf-quote-line"><span>Taxes</span><span>${taxes}</span></div>` : ''}
      <div class="nf-quote-line"><span style="color:#F2EDE4; font-weight:400;">Total</span><span class="nf-quote-total">${total}</span></div>
    `;

    showLoading(modal, false);
    showStep(modal, 'guest');
    initGuestStep(modal, propertySlug);

  } catch (err) {
    showLoading(modal, false);
    modal.querySelector('#nf-btn-quote').disabled = false;
    setError(errEl, err.message.includes('unavailable')
      ? 'Those dates aren\'t available. Please try different dates.'
      : 'Unable to get a quote right now. Please try again or check availability on Airbnb.');
  }
}

function initGuestStep(modal, propertySlug) {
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
  const stripe   = Stripe(pk);
  const elements = stripe.elements({ appearance: stripeAppearance() });
  const card     = elements.create('card', { hidePostalCode: false });

  card.mount('#nf-card-element');
  card.on('change', e => {
    modal.querySelector('#nf-btn-book').disabled = !e.complete;
  });

  modal._stripe = stripe;
  modal._card   = card;

  modal.querySelector('#nf-btn-book').addEventListener('click', () =>
    handleBookStep(modal, propertySlug, stripe, card)
  );
}

async function handleBookStep(modal, propertySlug, stripe, card) {
  const first = modal.querySelector('#nf-first').value.trim();
  const last  = modal.querySelector('#nf-last').value.trim();
  const email = modal.querySelector('#nf-email').value.trim();
  const phone = modal.querySelector('#nf-phone').value.trim();
  const errEl = modal.querySelector('#nf-guest-error');

  setError(errEl, '');

  if (!first || !last)          return setError(errEl, 'Please enter your full name.');
  if (!email || !email.includes('@')) return setError(errEl, 'Please enter a valid email address.');

  modal.querySelector('#nf-btn-book').disabled = true;
  modal.querySelector('#nf-btn-book').textContent = 'Processing…';

  try {
    // Tokenize card with Stripe
    const { paymentMethod, error } = await stripe.createPaymentMethod({
      type: 'card',
      card,
      billing_details: { name: `${first} ${last}`, email },
    });

    if (error) throw new Error(error.message);

    const confirmation = await createReservation(
      propertySlug,
      modal._checkIn,
      modal._checkOut,
      modal._guests,
      { firstName: first, lastName: last, email, phone },
      modal._quote,
      paymentMethod.id
    );

    modal.querySelector('#nf-confirm-code').textContent = confirmation.confirmationCode;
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
  }).format(amount / 100); // Guesty returns amounts in cents
}

function formatDate(str) {
  return new Date(str + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric'
  });
}
