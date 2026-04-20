/**
 * netlify/functions/guesty.js
 * Guesty Booking Engine API proxy
 * ─────────────────────────────────────────────────────────────
 * Keeps credentials server-side. The browser never sees the
 * client secret — it only talks to /.netlify/functions/guesty.
 *
 * Endpoints proxied:
 *   GET  /listings/{id}/calendar        → availability
 *   POST /reservations/quotes           → create quote
 *   POST /reservations/quotes/{id}/instant → instant book
 *
 * SETUP:
 *   In Netlify dashboard → Site → Environment variables, add:
 *     GUESTY_CLIENT_ID     → your Guesty BE-API client ID
 *     GUESTY_CLIENT_SECRET → your Guesty BE-API client secret
 */

const TOKEN_URL = 'https://booking.guesty.com/oauth2/token';
const API_BASE  = 'https://booking.guesty.com/api';

// In-memory token cache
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
    console.error('Guesty auth failed:', res.status, text);
    throw new Error('Guesty auth failed ' + res.status + ': ' + text);
  }

  const data = await res.json();
  _token       = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  return _token;
}

exports.handler = async function(event) {
  const cors = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: cors, body: '' };
  }

  try {
    const token = await getToken();
    const qs    = event.queryStringParameters || {};
    const path  = qs.path;

    if (!path) {
      return {
        statusCode: 400,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Missing path parameter' }),
      };
    }

    const url = new URL(API_BASE + path);
    Object.entries(qs).forEach(function(entry) {
      if (entry[0] !== 'path') url.searchParams.set(entry[0], entry[1]);
    });

    const isPost = event.httpMethod === 'POST';

    console.log('Proxying ' + (isPost ? 'POST' : 'GET') + ' ' + url.toString());

    const guestyRes = await fetch(url.toString(), {
      method:  isPost ? 'POST' : 'GET',
      headers: {
        Authorization:  'Bearer ' + token,
        'Content-Type': 'application/json',
        'accept':        'application/json; charset=utf-8',
      },
      body: isPost && event.body ? event.body : undefined,
    });

    const responseText = await guestyRes.text();
    console.log('Guesty response ' + guestyRes.status + ':', responseText.slice(0, 300));

    return {
      statusCode: guestyRes.status,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: responseText,
    };

  } catch (err) {
    console.error('Proxy error:', err.message);
    return {
      statusCode: 500,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message }),
    };
  }
};
