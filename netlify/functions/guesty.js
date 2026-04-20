/**
 * netlify/functions/guesty.js
 * Guesty Booking Engine API proxy
 * ─────────────────────────────────────────────────────────────
 * Token is stored in a Netlify environment variable (GUESTY_TOKEN_CACHE)
 * so it persists across function instances and won't hit the 3/day limit.
 *
 * SETUP — Netlify environment variables:
 *   GUESTY_CLIENT_ID     → your Guesty BE-API client ID
 *   GUESTY_CLIENT_SECRET → your Guesty BE-API client secret
 *   GUESTY_TOKEN_CACHE   → leave blank, managed automatically
 */

const TOKEN_URL = 'https://booking.guesty.com/oauth2/token';
const API_BASE  = 'https://booking.guesty.com/api';

// In-memory cache for the lifetime of this function instance
let _token = null;
let _tokenExpiry = 0;

async function getToken() {
  // 1. Check in-memory cache first (fastest)
  if (_token && Date.now() < _tokenExpiry) return _token;

  // 2. Check env variable cache (survives function restarts)
  const cached = process.env.GUESTY_TOKEN_CACHE;
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed.token && parsed.expiry && Date.now() < parsed.expiry) {
        _token       = parsed.token;
        _tokenExpiry = parsed.expiry;
        console.log('Token loaded from env cache');
        return _token;
      }
    } catch (e) {
      // Invalid cache, will fetch fresh
    }
  }

  // 3. Fetch a new token from Guesty
  console.log('Fetching fresh Guesty token');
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

  const data   = await res.json();
  _token       = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 300) * 1000; // 5min buffer

  // 4. Save to Netlify env variable via Netlify API so it persists
  const siteId = process.env.NETLIFY_SITE_ID || process.env.SITE_ID;
  const apiKey = process.env.NETLIFY_API_KEY;

  if (siteId && apiKey) {
    const cacheVal = JSON.stringify({ token: _token, expiry: _tokenExpiry });
    fetch('https://api.netlify.com/api/v1/sites/' + siteId + '/env/GUESTY_TOKEN_CACHE', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
      },
      body: JSON.stringify({ key: 'GUESTY_TOKEN_CACHE', values: [{ value: cacheVal, context: 'all' }] }),
    }).catch(e => console.log('Token cache save failed (non-fatal):', e.message));
  }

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
    console.log('Guesty response ' + guestyRes.status + ':', responseText.slice(0, 200));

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
