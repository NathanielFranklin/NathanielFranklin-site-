/**
 * netlify/functions/guesty.js
 * Guesty Booking Engine API proxy
 * Token cached in Netlify Blobs — persists across all cold starts.
 * Falls back to in-memory cache for warm instances.
 */

const { getStore } = require('@netlify/blobs');

const TOKEN_URL = 'https://booking.guesty.com/oauth2/token';
const API_BASE  = 'https://booking.guesty.com/api';

let _token = null;
let _tokenExpiry = 0;

function getBlobStore() {
  return getStore({
    name: 'guesty-cache',
    siteID: process.env.NETLIFY_SITE_ID,
    token: process.env.NETLIFY_API_KEY,
  });
}

async function saveTokenToBlob(token, expiry) {
  try {
    const store = getBlobStore();
    await store.setJSON('token', { token, expiry });
    console.log('Token saved to Netlify Blobs');
  } catch(e) {
    console.log('Blob save failed (non-fatal):', e.message);
  }
}

async function getTokenFromBlob() {
  try {
    const store = getBlobStore();
    const cached = await store.get('token', { type: 'json' });
    if (cached && cached.token && cached.expiry && Date.now() < cached.expiry) {
      console.log('Token from Blob cache, expires in', Math.round((cached.expiry - Date.now()) / 60000), 'min');
      return { token: cached.token, expiry: cached.expiry };
    }
  } catch(e) {
    console.log('Blob read failed (non-fatal):', e.message);
  }
  return null;
}

async function getToken() {
  // 1. Warm instance cache
  if (_token && Date.now() < _tokenExpiry) return _token;

  // 2. Netlify Blobs cache — persists across cold starts
  const blobCached = await getTokenFromBlob();
  if (blobCached) {
    _token = blobCached.token;
    _tokenExpiry = blobCached.expiry;
    return _token;
  }

  // 3. Fetch fresh from Guesty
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

  // Save to Blobs for next cold start (fire and forget)
  saveTokenToBlob(_token, _tokenExpiry);

  return _token;
}

// Availability cache — in-memory, 20 min TTL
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
    const isCalendar = !isPost && path.includes('/calendar');

    // Serve availability from in-memory cache if available
    if (isCalendar) {
      const cached = getCachedAvail(url.toString());
      if (cached) {
        console.log('Availability served from cache');
        return {
          statusCode: 200,
          headers: { ...cors, 'Content-Type': 'application/json' },
          body: JSON.stringify(cached),
        };
      }
    }

    console.log('Proxying ' + (isPost ? 'POST' : 'GET') + ' ' + url.toString());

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
    console.log('Guesty response ' + guestyRes.status + ':', responseText.slice(0, 2000));

    // Cache successful availability responses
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
