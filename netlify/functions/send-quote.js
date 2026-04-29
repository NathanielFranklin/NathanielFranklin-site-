/**
 * netlify/functions/send-quote.js
 * Sends a branded quote email via SendGrid
 * from stays@nathanielfranklin.com to the guest.
 *
 * POST body: {
 *   guestEmail, guestName, propertyName,
 *   checkin, checkout, nights, guests,
 *   nightlyRate, fees, taxes, total,
 *   discountPct, discountAmt, totalSavings,
 *   note, quoteUrl
 * }
 */

const FROM_EMAIL = 'stays@nathanielfranklin.com';
const FROM_NAME  = 'Nathaniel Franklin';

exports.handler = async function(event) {
  const cors = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: cors, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'SendGrid API key not configured' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch(e) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Invalid request body' }) };
  }

  const {
    guestEmail, guestName, propertyName,
    checkin, checkout, nights, guests,
    nightlyRate, fees, taxes, total,
    discountPct, discountAmt, totalSavings,
    note, quoteUrl,
  } = body;

  if (!guestEmail || !quoteUrl) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Missing required fields' }) };
  }

  // ── Format helpers ────────────────────────────────────────────────────────
  const fmt = (n) => new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD',
    minimumFractionDigits: 0, maximumFractionDigits: 0
  }).format(n || 0);

  const fmtDate = (s) => new Date(s + 'T00:00:00').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
  });

  const accommodation = (nightlyRate || 0) * (nights || 0);

  // ── Email HTML ────────────────────────────────────────────────────────────
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Your Stay at ${propertyName}</title>
</head>
<body style="margin:0;padding:0;background:#110E0C;font-family:'Georgia',serif;">

<table width="100%" cellpadding="0" cellspacing="0" style="background:#110E0C;padding:40px 20px;">
  <tr>
    <td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">

        <!-- HEADER -->
        <tr>
          <td style="padding-bottom:32px;border-bottom:1px solid rgba(212,202,184,.12);">
            <p style="margin:0;font-family:'Georgia',serif;font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#8B3A1A;">Nathaniel Franklin</p>
            <p style="margin:4px 0 0;font-family:'Georgia',serif;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#7A6E62;">Stay in the West · Northeastern New Mexico</p>
          </td>
        </tr>

        <!-- INTRO -->
        <tr>
          <td style="padding:32px 0 24px;">
            ${guestName ? `<p style="margin:0 0 8px;font-size:13px;letter-spacing:.08em;color:#A89880;">${guestName},</p>` : ''}
            <h1 style="margin:0;font-family:'Georgia',serif;font-size:28px;font-weight:400;color:#F2EDE4;line-height:1.15;letter-spacing:.04em;">Your Stay at<br>${propertyName}</h1>
            ${note ? `
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;">
              <tr>
                <td style="border-left:2px solid #8B3A1A;padding:10px 16px;background:rgba(139,58,26,.08);">
                  <p style="margin:0;font-family:'Georgia',serif;font-style:italic;font-size:15px;color:#F2EDE4;line-height:1.65;letter-spacing:.03em;">${note}</p>
                  <p style="margin:8px 0 0;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#C4724A;">— Nathaniel Franklin</p>
                </td>
              </tr>
            </table>` : ''}
          </td>
        </tr>

        <!-- DATES -->
        <tr>
          <td style="padding-bottom:24px;border-bottom:1px solid rgba(212,202,184,.08);">
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td width="50%" style="padding-right:12px;">
                  <p style="margin:0 0 4px;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#7A6E62;">Check In</p>
                  <p style="margin:0;font-family:'Georgia',serif;font-size:14px;color:#F2EDE4;">${fmtDate(checkin)}</p>
                </td>
                <td width="50%" style="padding-left:12px;border-left:1px solid rgba(212,202,184,.1);">
                  <p style="margin:0 0 4px;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#7A6E62;">Check Out</p>
                  <p style="margin:0;font-family:'Georgia',serif;font-size:14px;color:#F2EDE4;">${fmtDate(checkout)}</p>
                </td>
              </tr>
            </table>
            <p style="margin:12px 0 0;font-size:12px;color:#7A6E62;letter-spacing:.06em;">${nights} night${nights !== 1 ? 's' : ''} · ${guests} guest${guests !== 1 ? 's' : ''}</p>
          </td>
        </tr>

        <!-- PRICING -->
        <tr>
          <td style="padding:24px 0;">
            <p style="margin:0 0 16px;font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:#7A6E62;">Quote Breakdown</p>

            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">${fmt(nightlyRate)} × ${nights} night${nights !== 1 ? 's' : ''}</td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">${fmt(accommodation)}</td>
              </tr>
              ${discountPct > 0 ? `
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:#C4724A;">${discountPct}% direct booking discount</td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:#C4724A;">−${fmt(discountAmt)}</td>
              </tr>` : ''}
              ${fees ? `
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">Fees</td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">${fmt(fees)}</td>
              </tr>` : ''}
              ${taxes ? `
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">Taxes</td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid rgba(212,202,184,.07);font-size:13px;color:rgba(242,237,228,.65);">${fmt(taxes)}</td>
              </tr>` : ''}
              <tr>
                <td style="padding:16px 0 8px;font-size:15px;font-weight:600;color:#F2EDE4;">Total</td>
                <td align="right" style="padding:16px 0 8px;font-family:'Georgia',serif;font-size:24px;color:#F2EDE4;">${fmt(total)}</td>
              </tr>
            </table>

            ${totalSavings > 0 ? `
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;">
              <tr>
                <td style="background:rgba(139,58,26,.18);border:1px solid rgba(139,58,26,.35);padding:12px 14px;">
                  <p style="margin:0;font-size:12px;color:#F2EDE4;line-height:1.6;letter-spacing:.03em;">You're saving approximately <strong>${fmt(totalSavings)}</strong> by booking directly — ${discountPct}% direct discount plus no Airbnb service fees.</p>
                </td>
              </tr>
            </table>` : ''}
          </td>
        </tr>

        <!-- CTA -->
        <tr>
          <td style="padding:8px 0 40px;">
            <table cellpadding="0" cellspacing="0" width="100%">
              <tr>
                <td align="center">
                  <a href="${quoteUrl}" style="display:block;background:#8B3A1A;color:#F2EDE4;font-family:'Georgia',serif;font-size:13px;letter-spacing:.18em;text-transform:uppercase;text-decoration:none;padding:16px 32px;text-align:center;">Complete Your Booking →</a>
                </td>
              </tr>
            </table>
            <p style="margin:16px 0 0;font-size:11px;color:#7A6E62;text-align:center;letter-spacing:.04em;">Or copy this link: <a href="${quoteUrl}" style="color:#C4724A;word-break:break-all;">${quoteUrl}</a></p>
          </td>
        </tr>

        <!-- FOOTER -->
        <tr>
          <td style="border-top:1px solid rgba(212,202,184,.08);padding-top:24px;">
            <p style="margin:0;font-size:11px;color:#7A6E62;letter-spacing:.06em;line-height:1.7;">Questions before you book? Reply to this email or reach us at <a href="mailto:stays@nathanielfranklin.com" style="color:#C4724A;">stays@nathanielfranklin.com</a></p>
            <p style="margin:12px 0 0;font-size:10px;color:#4A3728;letter-spacing:.08em;text-transform:uppercase;">© 2026 Nathaniel Franklin · Northeastern New Mexico</p>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>

</body>
</html>`;

  // ── Plain text fallback ───────────────────────────────────────────────────
  const text = [
    `Your Stay at ${propertyName}`,
    '',
    note ? `"${note}"\n— Nathaniel Franklin\n` : '',
    `Check In:  ${fmtDate(checkin)}`,
    `Check Out: ${fmtDate(checkout)}`,
    `${nights} night${nights !== 1 ? 's' : ''} · ${guests} guest${guests !== 1 ? 's' : ''}`,
    '',
    'Quote Breakdown',
    `${fmt(nightlyRate)} × ${nights} nights: ${fmt(accommodation)}`,
    discountPct > 0 ? `${discountPct}% direct discount: −${fmt(discountAmt)}` : '',
    fees  ? `Fees: ${fmt(fees)}`  : '',
    taxes ? `Taxes: ${fmt(taxes)}` : '',
    `Total: ${fmt(total)}`,
    '',
    totalSavings > 0 ? `You're saving approximately ${fmt(totalSavings)} vs. Airbnb.\n` : '',
    'Complete your booking:',
    quoteUrl,
    '',
    'Questions? Reply to this email or contact stays@nathanielfranklin.com',
    '',
    '© 2026 Nathaniel Franklin · Northeastern New Mexico',
  ].filter(l => l !== null && l !== undefined).join('\n');

  // ── SendGrid API call ─────────────────────────────────────────────────────
  try {
    const sgRes = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        personalizations: [{
          to: [{ email: guestEmail, name: guestName || '' }],
        }],
        from: { email: FROM_EMAIL, name: FROM_NAME },
        reply_to: { email: FROM_EMAIL, name: FROM_NAME },
        subject: `Your Stay at ${propertyName} — Nathaniel Franklin`,
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html',  value: html },
        ],
      }),
    });

    if (!sgRes.ok) {
      const errText = await sgRes.text();
      console.error('SendGrid error:', sgRes.status, errText);
      return {
        statusCode: 500,
        headers: { ...cors, 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Email send failed: ' + errText }),
      };
    }

    return {
      statusCode: 200,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: true }),
    };

  } catch(err) {
    console.error('Send quote error:', err.message);
    return {
      statusCode: 500,
      headers: { ...cors, 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message }),
    };
  }
};
