const express = require('express');
const axios = require('axios');
const app = express();

const APP_ID = process.env.APP_ID;
const APP_SECRET = process.env.APP_SECRET;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const REDIRECT_URI = `${BASE_URL}/callback`;

// Duplicate callback requests ko handle karne ke liye cache
const tokenCache = new Map();
const pendingRequests = new Map();

// Keep-alive / Health check endpoint (UptimeRobot ya cron ke liye)
app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

// Home Page
app.get('/', (req, res) => {
  const loginUrl = `https://www.facebook.com/v20.0/dialog/oauth?client_id=${APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&scope=email,public_profile&response_type=code`;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>ASHU SINGH - FB Token Generator</title>
      <style>
        body { font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; }
        .card { background: #1e293b; padding: 30px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); max-width: 420px; width: 100%; text-align: center; }
        h2 { margin-top: 0; color: #38bdf8; }
        p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
        .btn { display: inline-block; margin-top: 20px; background: #1877f2; color: #fff; text-decoration: none; padding: 14px 24px; border-radius: 10px; font-weight: bold; font-size: 16px; width: 100%; box-sizing: border-box; }
        .btn:hover { background: #166fe5; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>ASHU SINGH</h2>
        <p>Facebook Access Token Generator</p>
        <p>Apne Facebook account se login karke turant apna Access Token generate karein.</p>
        <a class="btn" href="${loginUrl}">Login with Facebook</a>
      </div>
    </body>
    </html>
  `);
});

// Helper: Render Result Page
function renderSuccessPage(res, data) {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Token Generated - ASHU SINGH</title>
      <style>
        body { font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; }
        .card { background: #1e293b; padding: 26px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); max-width: 460px; width: 100%; text-align: center; }
        h2 { margin-top: 0; color: #4ade80; }
        .user { color: #cbd5e1; font-size: 14px; margin-bottom: 14px; }
        textarea { width: 100%; height: 120px; background: #0f172a; color: #38bdf8; border: 1px solid #334155; border-radius: 10px; padding: 12px; font-size: 13px; box-sizing: border-box; resize: none; }
        .btn { display: inline-block; margin-top: 14px; background: #38bdf8; color: #0f172a; border: none; padding: 12px 20px; border-radius: 10px; font-weight: bold; font-size: 15px; width: 100%; cursor: pointer; text-decoration: none; box-sizing: border-box; }
        .secondary { background: #334155; color: #f8fafc; margin-top: 10px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>Token Generated!</h2>
        <div class="user">Account: <b>${data.name || 'Facebook User'}</b> (ID: ${data.id || 'N/A'})</div>
        <textarea id="tokenBox" readonly>${data.access_token}</textarea>
        <button class="btn" onclick="copyToken()">Copy Access Token</button>
        <a class="btn secondary" href="/">Back to Home</a>
      </div>
      <script>
        function copyToken() {
          const box = document.getElementById('tokenBox');
          box.select();
          box.setSelectionRange(0, 99999);
          navigator.clipboard.writeText(box.value);
          alert('Access Token Copy Ho Gaya!');
        }
      </script>
    </body>
    </html>
  `);
}

// OAuth Callback
app.get('/callback', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error) {
    return res.send(`<h3>Error aaya:</h3><p>${error_description || error}</p><a href="/">Phir se koshish karein</a>`);
  }

  if (!code) {
    return res.redirect('/');
  }

  // Agar is code ka token pehle hi ban chuka hai, to seedha dikhayein
  if (tokenCache.has(code)) {
    return renderSuccessPage(res, tokenCache.get(code));
  }

  try {
    let exchangePromise = pendingRequests.get(code);

    if (!exchangePromise) {
      exchangePromise = (async () => {
        const tokenRes = await axios.get('https://graph.facebook.com/v20.0/oauth/access_token', {
          params: {
            client_id: APP_ID,
            client_secret: APP_SECRET,
            redirect_uri: REDIRECT_URI,
            code
          }
        });

        const accessToken = tokenRes.data.access_token;

        // Long-lived token (60 days) mein upgrade karne ki koshish
        let finalToken = accessToken;
        try {
          const longRes = await axios.get('https://graph.facebook.com/v20.0/oauth/access_token', {
            params: {
              grant_type: 'fb_exchange_token',
              client_id: APP_ID,
              client_secret: APP_SECRET,
              fb_exchange_token: accessToken
            }
          });
          if (longRes.data && longRes.data.access_token) {
            finalToken = longRes.data.access_token;
          }
        } catch (_) {
          // Agar short-lived hi rahe to bhi koi dikkat nahi
        }

        // User ka naam aur ID nikalna
        let userInfo = {};
        try {
          const meRes = await axios.get('https://graph.facebook.com/v20.0/me', {
            params: { fields: 'id,name', access_token: finalToken }
          });
          userInfo = meRes.data;
        } catch (_) {}

        const resultData = {
          access_token: finalToken,
          id: userInfo.id,
          name: userInfo.name
        };

        tokenCache.set(code, resultData);
        setTimeout(() => tokenCache.delete(code), 5 * 60 * 1000);
        return resultData;
      })();

      pendingRequests.set(code, exchangePromise);
      exchangePromise.finally(() => pendingRequests.delete(code));
    }

    const data = await exchangePromise;
    return renderSuccessPage(res, data);
  } catch (err) {
    const fbError = err.response?.data?.error?.message || err.message;
    return res.send(`<h3>Error aaya:</h3><p>${fbError}</p><a href="/">Phir se koshish karein</a>`);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
