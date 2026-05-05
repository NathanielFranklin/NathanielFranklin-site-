/**
 * netlify/functions/guesty-open-api.js
 * Guesty Open API proxy — used by charge-second-payment.mts
 * Separate from guesty.js which handles the BE-API (booking engine).
 *
 * Required env vars (already set in Netlify dashboard):
 *   GUESTY_CLIENT_ID
 *   GUESTY_CLIENT_SECRET
 *   NETLIFY_SITE_ID
 *   NETLIFY_API_KEY
 */

const { getStore } = require('@netlify/blobs');

const TOKEN_URL   = 'https://auth.guesty.com/oauth2/token';
const OPEN_API    = 'https://open-api.guesty.com';

let _token       = null;
let _tokenExpiry = 0;

function getBlobStore() {
  return getStore({
    name:   'guesty-open-api-cache',
    siteID: process.env.NETLIFY_SITE_ID,
    token:  process.env.NETLIFY_API_KEY,
  });
}

async function saveTokenToBlob(token, expiry) {
  try {
    const store = getBlobStore();
    await store.setJSON('token', { token, expiry });
  } catch (e) {
    console.log('Open API blob save failed (non-fatal):', e.message);
  }
}

async function getTokenFromBlob() {
  try {
    const store = getBlobStore();
    const cached = await store.get('token', { type: 'json' });
    if (cached?.token && cached?.expiry && Date.now() < cached.expiry) {
      console.log('Open API token from blob cache');
      return { token: cached.token, expiry: cached.expiry };
    }
  } catch (e) {
    console.log('Open API blob read failed (non-fatal):', e.message);
  }
  return null;
}

async function getToken() {
  if (_token && Date.now() < _tokenExpiry) return _token;

  const blobCached = await getTokenFromBlob();
  if (blobCached) {
    _token       = blobCached.token;
    _tokenExpiry = blobCached.expiry;
    return _token;
  }

  console.log('Fetching fresh Guesty Open API token');
  const params = new URLSearchParams({
    grant_type:    'client_credentials',
    client_id:     process.env.GUESTY_CLIENT_ID,
    client_secret: process.env.GUESTY_CLIENT_SECRET,
    scope:         'open-api',
  });

  const res = await fetch(TOKEN_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    params,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Guesty Open API auth failed ${res.status}: ${text}`);
  }

  const data   = await res.json();
  _token       = data.access_token;
  _tokenExpiry = Date.now() + (data.expires_in - 300) * 1000;

  saveTokenToBlob(_token, _tokenExpiry);
  return _token;
}

exports.handler = async function (event) {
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

    const url    = new URL(OPEN_API + path);
    const isPost = event.httpMethod === 'POST';

    console.log(`Open API proxying ${isPost ? 'POST' : 'GET'} ${url.toString()}`);

    const guestyRes = await fetch(url.toString(), {
      method:  isPost ? 'POST' : 'GET',
      headers: {
        Authorization:  `Bearer ${token}`,
        'Content-Type': 'application/json',
        accept:         'application/json',
      },
      body: isPost && event.body ? event.body : undefined,
    });

    const responseText = await guestyRes.text();
    console.log(`Open API response ${guestyRes.status}:`, responseText.slice(0, 500));

    return {
      statusCode: guestyRes.status,
      headers:    { ...cors, 'Content-Type': 'application/json' },
      body:       responseText,
    };

  } catch (err) {
    console.error('Open API proxy error:', err.message);
    return {
      statusCode: 500,
      headers:    { ...cors, 'Content-Type': 'application/json' },
      body:       JSON.stringify({ error: err.message }),
    };
  }
};
