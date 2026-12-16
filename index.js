const express = require('express');
const axios = require('axios');
const app = express();

const APP_ID = process.env.APP_ID;
const APP_SECRET = process.env.APP_SECRET;
const BASE_URL = process.env.BASE_URL;
const REDIRECT_URI = `${BASE_URL}/callback`;

// Home Page
app.get('/', (req, res) => {
  const loginUrl = `https://www.facebook.com/v20.0/dialog/oauth?client_id=${APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&scope=public_profile`;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>ASHU SINGH - FB Token Generator</title>
      <style>
        body { font-family: Arial, sans-serif; background: #0f172a; color: #fff; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
        .card { background: #1e293b; padding: 30px; border-radius: 12px; text-align: center; width: 90%; max-width: 400px; box-shadow: 0 4px 15px rgba(0,0,0,0.4); }
        h2 { margin-top: 0; color: #38bdf8; }
        p { color: #94a3b8; font-size: 14px; }
        .btn { display: inline-block; margin-top: 20px; padding: 14px 24px; background: #1877F2; color: #fff; text-decoration: none; font-weight: bold; border-radius: 8px; font-size: 16px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>ASHU SINGH FB Token</h2>
        <p>Apne Facebook account se login karein aur direct apna Access Token prapt karein.</p>
        <a href="${loginUrl}" class="btn">Login with Facebook</a>
      </div>
    </body>
    </html>
  `);
});

// Privacy Policy Page
app.get('/privacy', (req, res) => {
  res.send('<h3>Privacy Policy</h3><p>Hum aapka password ya token server par save nahi karte hain. Token sirf aapki screen par dikhaya jata hai.</p>');
});

// User Data Deletion Page
app.get('/delete', (req, res) => {
  res.send('<h3>User Data Deletion</h3><p>Is tool par koi bhi user data store nahi hota hai. Aap apni Facebook Settings > Apps and Websites mein jakar is app ka access kabhi bhi remove kar sakte hain.</p>');
});

// Callback Page
app.get('/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.send('<h3>Login Cancel ho gaya ya Code nahi mila.</h3><a href="/">Wapas Jayein</a>');

  try {
    const shortRes = await axios.get('https://graph.facebook.com/v20.0/oauth/access_token', {
      params: {
        client_id: APP_ID,
        client_secret: APP_SECRET,
        redirect_uri: REDIRECT_URI,
        code: code
      }
    });

    const longRes = await axios.get('https://graph.facebook.com/v20.0/oauth/access_token', {
      params: {
        grant_type: 'fb_exchange_token',
        client_id: APP_ID,
        client_secret: APP_SECRET,
        fb_exchange_token: shortRes.data.access_token
      }
    });

    const finalToken = longRes.data.access_token;

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Your FB Token</title>
        <style>
          body { font-family: Arial, sans-serif; background: #0f172a; color: #fff; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
          .card { background: #1e293b; padding: 25px; border-radius: 12px; text-align: center; width: 90%; max-width: 450px; }
          textarea { width: 100%; height: 120px; background: #0f172a; color: #4ade80; border: 1px solid #334155; border-radius: 8px; padding: 10px; box-sizing: border-box; font-size: 13px; margin-top: 10px; }
          button { margin-top: 15px; padding: 12px 24px; background: #22c55e; color: #000; border: none; font-weight: bold; border-radius: 8px; cursor: pointer; font-size: 15px; }
        </style>
      </head>
      <body>
        <div class="card">
          <h3>Aapka Access Token Taiyar Hai!</h3>
          <textarea id="tokenBox" readonly>${finalToken}</textarea>
          <button onclick="copyToken()">Copy Token</button>
          <br><br>
          <a href="/" style="color:#94a3b8; font-size:13px;">Doosre account se nikalein</a>
        </div>
        <script>
          function copyToken() {
            const box = document.getElementById('tokenBox');
            box.select();
            document.execCommand('copy');
            alert('Token Copy Ho Gaya!');
          }
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    const errorMsg = err.response?.data?.error?.message || err.message;
    res.send(`<h3>Error aaya:</h3><p>${errorMsg}</p><a href="/">Phir se koshish karein</a>`);
  }
});

// 24/7 Non-Stop Ping Route
app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

process.on('uncaughtException', (err) => console.error(err));
process.on('unhandledRejection', (err) => console.error(err));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
