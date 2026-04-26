/**
 * netlify/functions/guesty.js
 * Guesty Booking Engine API proxy
 * Token cached in-memory. On cold start, reads GUESTY_TOKEN_CACHE env var.
 * After fetch, saves token back via Netlify API so next cold start skips auth.
 */

const TOKEN_URL = 'https://booking.guesty.com/oauth2/token';
const API_BASE  = 'https://booking.guesty.com/api';

let _token = null;
let _tokenExpiry = 0;

// Availability cache — keyed by listing ID + date range, TTL 20 minutes.
// Prevents repeated Guesty calendar API calls when multiple guests browse simultaneously.
const _availCache = {};
const AVAIL_TTL = 20 * 60 * 1000;

function getCachedAvail(key) {
  const entry = _availCache[key];
  if (entry && Date.now() < entry.expiry) return entry.data;
  return null;
}

function setCachedAvail(key, data) {
  _availCache[key] = { data, expiry: Date.now() + AVAIL_TTL };
}

async function saveTokenToEnv(token, expiry) {
  const siteId = process.env.NETLIFY_SITE_ID;
  const apiKey = process.env.NETLIFY_API_KEY;
  if (!siteId || !apiKey) return;

  const val = JSON.stringify({ token, expiry });
  try {
    await fetch('https://api.netlify.com/api/v1/sites/' + siteId + '/env/GUESTY_TOKEN_CACHE', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
      },
      body: JSON.stringify({ values: [{ context: 'production', value: val }] }),
    });
    console.log('Token saved to env cache');
  } catch(e) {
    console.log('Token env save failed (non-fatal):', e.message);
  }
}

async function getToken() {
  // 1. Warm instance cache
  if (_token && Date.now() < _tokenExpiry) return _token;

  // 2. Env variable cache (set by previous cold start)
  const cached = process.env.GUESTY_TOKEN_CACHE;
  if (cached) {
    try {
      const p = JSON.parse(cached);
      if (p.token && p.expiry && Date.now() < p.expiry) {
        _token = p.token;
        _tokenExpiry = p.expiry;
        console.log('Token from env cache, expires in', Math.round((p.expiry - Date.now()) / 60000), 'min');
        return _token;
      }
    } catch(e) {}
  }

  // 3. Fetch fresh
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
      'accept': 'application/json',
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
  _token = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 300) * 1000;

  // Save to env variable for next cold start (fire and forget)
  saveTokenToEnv(_token, _tokenExpiry);

  return _token;
}

exports.handler = async function(event) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: cors, body: '' };
  }

  try {
    const token = await getToken();
    const qs = event.queryStringParameters || {};
    const path = qs.path;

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

    // Cache availability (calendar) GET responses for 20 minutes
    const isCalendar = !isPost && path.includes('/calendar');
    if (isCalendar) {
      const cacheKey = url.toString();
      const cached = getCachedAvail(cacheKey);
      if (cached) {
        console.log('Availability served from cache:', cacheKey.slice(-60));
        return {
          statusCode: 200,
          headers: { ...cors, 'Content-Type': 'application/json' },
          body: JSON.stringify(cached),
        };
      }
    }

    const guestyRes = await fetch(url.toString(), {
      method: isPost ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'accept': 'application/json; charset=utf-8',
      },
      body: isPost && event.body ? event.body : undefined,
    });

    const responseText = await guestyRes.text();
    console.log('Guesty response ' + guestyRes.status + ':', responseText.slice(0, 200));

    // Store successful calendar responses in cache
    if (isCalendar && guestyRes.status === 200) {
      try { setCachedAvail(url.toString(), JSON.parse(responseText)); } catch(e) {}
    }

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
