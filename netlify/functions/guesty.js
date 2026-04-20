/**
 * netlify/functions/guesty.js
 * Guesty Booking Engine API proxy
 * ─────────────────────────────────────────────────────────────
 * Keeps credentials server-side. The browser never sees the
 * client secret — it only talks to /.netlify/functions/guesty.
 *
 * SETUP:
 *   In Netlify dashboard → Site → Environment variables, add:
 *     GUESTY_CLIENT_ID     → your Guesty BE-API client ID
 *     GUESTY_CLIENT_SECRET → your Guesty BE-API client secret
 */

const TOKEN_URL = 'https://booking.guesty.com/oauth2/token';
const API_BASE  = 'https://booking-api.guesty.com/v1';

// In-memory token cache (persists for the life of the function instance)
let _token = null;
let _tokenExpiry = 0;

async function getToken() {
  if (_token && Date.now() < _tokenExpiry) return _token;

  const params = new URLSearchParams();
  params.append('grant_type',    'client_credentials');
  params.append('client_id',     process.env.GUESTY_CLIENT_ID);
  params.append('client_secret', process.env.GUESTY_CLIENT_SECRET);
  params.append('scope',         'booking_engine:api');

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'accept':        'application/json',
      'cache-control': 'no-cache,no-cache',
    },
    body: params,
  });

  if (!res.ok) {
    const text = await res.text();
    console.error("Guesty auth failed:", res.status, text);
    console.error("client_id present:", !!process.env.GUESTY_CLIENT_ID);
    console.error("client_secret present:", !!process.env.GUESTY_CLIENT_SECRET);
    throw new Error(`Guesty auth failed ${res.status}: ${text}`);
  }

  const data = await res.json();
  _token       = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  return _token;
}

exports.handler = async function(event) {
  // CORS headers so the browser can call this function
  const cors = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };

  // Preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: cors, body: '' };
  }

  try {
    const token = await getToken();

    // Parse request from browser
    // Expected query params: path (required), plus any additional params
    // For POST requests, body contains the JSON payload
    const qs     = event.queryStringParameters || {};
    const path   = qs.path;

    if (!path) {
      return {
        statusCode: 400,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Missing path parameter' }),
      };
    }

    // Build Guesty URL, forwarding any extra query params
    const url = new URL(API_BASE + path);
    Object.entries(qs).forEach(([k, v]) => {
      if (k !== 'path') url.searchParams.set(k, v);
    });

    const isPost = event.httpMethod === 'POST';

    const guestyRes = await fetch(url.toString(), {
      method:  isPost ? 'POST' : 'GET',
      headers: {
        Authorization:  `Bearer ${token}`,
        'Content-Type': 'application/json',
        'accept':        'application/json',
      },
      ...(isPost && event.body ? { body: event.body } : {}),
    });

    const data = await guestyRes.json();

    return {
      statusCode: guestyRes.status,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    };

  } catch (err) {
    return {
      statusCode: 500,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message }),
    };
  }
}
