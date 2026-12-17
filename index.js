const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Safe ws3-fca import (fixes "login is not a function")
const fcaModule = require('ws3-fca');
const login = typeof fcaModule === 'function' ? fcaModule : (fcaModule.login || fcaModule.default);

const app = express();
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || '';

// Admin Approval & WhatsApp Alert Config
const ADMIN_PASS = process.env.ADMIN_PASS || 'ashu2026';
const ADMIN_WHATSAPP = process.env.ADMIN_WHATSAPP || '918115580144';
const WA_SERVER_URL = 'https://ashu-whatsapp-panel.onrender.com/api/send-admin-alert';
const WA_SECRET_KEY = 'ASHU_SECRET_2026';

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + path.extname(file.originalname))
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

// --- DATABASE SCHEMAS ---
const AccountSchema = new mongoose.Schema({
  uid: { type: String, unique: true, required: true },
  name: { type: String, default: 'Facebook User' },
  appState: { type: Array, required: true },
  status: { type: String, default: 'online' },
  addedAt: { type: Date, default: Date.now }
});

const TaskSchema = new mongoose.Schema({
  taskId: { type: String, unique: true, required: true },
  type: { type: String, required: true },
  threadId: { type: String, required: true },
  accountUids: { type: [String], required: true },
  messages: { type: [String], default: [] },
  names: { type: [String], default: [] },
  dpPaths: { type: [String], default: [] },
  mentionAll: { type: Boolean, default: false },
  mentionTargetId: { type: String, default: '' },
  delaySec: { type: Number, default: 5 },
  active: { type: Boolean, default: true },
  sentCount: { type: Number, default: 0 },
  lastStatus: { type: String, default: 'Starting...' },
  createdAt: { type: Date, default: Date.now }
});

const UserSchema = new mongoose.Schema({
  username: { type: String, unique: true, required: true },
  phone: { type: String, default: '' },
  password: { type: String, required: true },
  approved: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});

const Account = mongoose.model('Account', AccountSchema);
const Task = mongoose.model('Task', TaskSchema);
const PanelUser = mongoose.model('PanelUser', UserSchema);

const activeClients = new Map();
const runningLoops = new Map();
let mongoConnected = false;

async function initMongo() {
  if (!MONGO_URI) {
    console.warn('MONGO_URI not set! Running in memory-only mode.');
    return;
  }
  try {
    await mongoose.connect(MONGO_URI);
    mongoConnected = true;
    console.log('MongoDB Connected for ASHU FB Panel');
    await restoreSessionsAndTasks();
  } catch (err) {
    console.error('MongoDB Connection Error:', err.message);
  }
}

function parseCookiesToAppState(cookieStr) {
  const trimmed = cookieStr.trim();
  if (trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  return trimmed.split(';').map((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return null;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!key) return null;
    return {
      key,
      value,
      domain: 'facebook.com',
      path: '/',
      hostOnly: false,
      creation: new Date().toISOString(),
      lastAccessed: new Date().toISOString()
    };
  }).filter(Boolean);
}

// Login FCA Client via AppState (with 12s timeout)
function connectFcaClient(appState) {
  return new Promise((resolve, reject) => {
    if (typeof login !== 'function') {
      return reject(new Error('ws3-fca login function load nahi hua.'));
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('FCA session login timeout (12s) - dobara try karein ya fresh cookie dalein.'));
      }
    }, 12000);

    login({ appState }, { logLevel: 'silent', forceLogin: true, listenEvents: false }, (err, api) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        return reject(new Error(err.error || err.message || 'Invalid or expired session/cookies'));
      }
      const uid = api.getCurrentUserID();
      activeClients.set(uid, api);
      resolve({ uid, api });
    });
  });
}

async function restoreSessionsAndTasks() {
  if (!mongoConnected) return;
  const accounts = await Account.find({});
  for (const acc of accounts) {
    try {
      await connectFcaClient(acc.appState);
      acc.status = 'online';
      await acc.save();
    } catch (e) {
      acc.status = 'checkpoint/expired';
      await acc.save();
    }
  }

  const tasks = await Task.find({ active: true });
  for (const t of tasks) {
    startTaskLoop(t);
  }
}

// Multi-Endpoint FB Token & Cookie Generator
async function generateFbToken(rawEmail, password, twoFactorCode = '') {
  let cleanId = rawEmail.trim().replace(/^\+/, '');
  if (/^\d{10}$/.test(cleanId)) {
    cleanId = '91' + cleanId;
  }

  const endpoints = [
  {
    url: 'https://b-graph.facebook.com/auth/login',
    apiKey: '882a8490361da98702bf97a021ddc14d',
    secret: '62f8ce9f74b12f84c123cc23437a4a32',
    token: '350685531728|62f8ce9f74b12f84c123cc23437a4a32'
  },
  {
    url: 'https://api.facebook.com/method/auth.login',
    apiKey: '882a8490361da98702bf97a021ddc14d',
    secret: '62f8ce9f74b12f84c123cc23437a4a32',
    token: '350685531728|62f8ce9f74b12f84c123cc23437a4a32'
  }
];


  let lastResult = { error: { message: 'Facebook login server se response nahi mila.' } };

  for (const ep of endpoints) {
    const deviceId = crypto.randomUUID();
    const familyDeviceId = crypto.randomUUID();
    const adid = crypto.randomUUID();

    const payloadObj = {
      adid,
      format: 'json',
      device_id: deviceId,
      email: cleanId,
      password,
      cpl: 'true',
      family_device_id: familyDeviceId,
      credentials_type: 'password',
      generate_session_cookies: '1',
      error_detail_type: 'button_with_disabled',
      source: 'device_based_login',
      machine_id: crypto.randomBytes(12).toString('base64').slice(0, 24),
      meta_inf_fbmeta: '',
      advertiser_id: adid,
      currently_logged_in_userid: '0',
      locale: 'en_IN',
      client_country_code: 'IN',
      method: 'auth.login',
      fb_api_req_friendly_name: 'authenticate',
      fb_api_caller_class: 'com.facebook.account.login.protocol.Fb4aAuthHandler',
      api_key: ep.apiKey
    };

    if (twoFactorCode && twoFactorCode.trim() !== '') {
      payloadObj.credentials_type = 'two_factor';
      payloadObj.twofactor_code = twoFactorCode.trim();
    }

    const sortedKeys = Object.keys(payloadObj).sort();
    const sigBase = sortedKeys.map((k) => `${k}=${payloadObj[k]}`).join('') + ep.secret;
    payloadObj.sig = crypto.createHash('md5').update(sigBase).digest('hex');

    const params = new URLSearchParams(payloadObj);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 14000);

    try {
      const response = await fetch(ep.url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 13; SM-G998B Build/TP1A.220624.014) [FBAN/FB4A;FBAV/440.0.0.31.105;FBPN/com.facebook.katana;FBLC/en_IN;FBBV/536932219;FBCR/Jio 4G;FBMF/samsung;FBBD/samsung;FBDV/SM-G998B;FBSV/13;FBCA/arm64-v8a:null;FBDM/{density=2.625,width=1080,height=2400};FB_FW/1;]',
'Accept-Language': 'en-IN,en-US;q=0.9',

          'Content-Type': 'application/x-www-form-urlencoded',
          'Authorization': `OAuth ${ep.token}`,
          'X-FB-HTTP-Engine': 'Liger',
          'X-FB-Client-IP': 'True',
          'X-FB-Server-Cluster': 'True'
        },
        body: params.toString()
      });

      const rawText = await response.text();
      clearTimeout(timeout);

      const parsed = JSON.parse(rawText);
      if (parsed.access_token) {
        return parsed;
      }
      lastResult = parsed;

      const errMsg = JSON.stringify(parsed).toLowerCase();
      if (errMsg.includes('two-factor') || errMsg.includes('1348162') || errMsg.includes('password')) {
        return parsed;
      }
    } catch (err) {
      clearTimeout(timeout);
      lastResult = {
        error: {
          message: err.name === 'AbortError'
            ? 'Facebook server timeout (14s) — dobara try karein ya Cookie se login karein.'
            : `Connection error: ${err.message}`
        }
      };
    }
  }

  return lastResult;
}

function startTaskLoop(taskDoc) {
  if (runningLoops.has(taskDoc.taskId)) {
    clearInterval(runningLoops.get(taskDoc.taskId));
  }

  let accIndex = 0;
  let itemIndex = 0;
  let cachedMentions = null;

  const timer = setInterval(async () => {
    try {
      const freshTask = mongoConnected ? await Task.findOne({ taskId: taskDoc.taskId }) : taskDoc;
      if (!freshTask || !freshTask.active) {
        clearInterval(timer);
        runningLoops.delete(taskDoc.taskId);
        return;
      }

      const availableUids = freshTask.accountUids.filter((id) => activeClients.has(id));
      if (availableUids.length === 0) {
        freshTask.lastStatus = 'No online account available for this task';
        if (mongoConnected) await freshTask.save();
        return;
      }

      const uid = availableUids[accIndex % availableUids.length];
      accIndex++;
      const api = activeClients.get(uid);

      if (freshTask.type === 'message') {
        const list = freshTask.messages.length ? freshTask.messages : ['Hello'];
        const rawText = list[itemIndex % list.length];
        itemIndex++;

        let msgPayload = { body: rawText };

        if (freshTask.mentionTargetId) {
          msgPayload = {
            body: `@User ${rawText}`,
            mentions: [{ tag: '@User', id: freshTask.mentionTargetId.trim() }]
          };
        } else if (freshTask.mentionAll) {
          if (!cachedMentions) {
            try {
              const info = await new Promise((res, rej) => api.getThreadInfo(freshTask.threadId, (e, d) => (e ? rej(e) : res(d))));
              const participants = (info && info.participantIDs) ? info.participantIDs.filter((pid) => pid !== uid).slice(0, 15) : [];
              cachedMentions = participants;
            } catch (_) {
              cachedMentions = [];
            }
          }
          if (cachedMentions && cachedMentions.length > 0) {
            const tagsStr = cachedMentions.map(() => '@member').join(' ');
            const fullBody = `${tagsStr} ${rawText}`;
            let offset = 0;
            const mentions = cachedMentions.map((pid) => {
              const m = { tag: '@member', id: pid, fromIndex: offset };
              offset += 8;
              return m;
            });
            msgPayload = { body: fullBody, mentions };
          }
        }

        await new Promise((res, rej) => api.sendMessage(msgPayload, freshTask.threadId, (err) => (err ? rej(err) : res())));
        freshTask.sentCount += 1;
        freshTask.lastStatus = `Sent #${freshTask.sentCount} via UID ${uid}`;
      } else if (freshTask.type === 'group_name') {
        const names = freshTask.names.length ? freshTask.names : ['ASHU GROUP'];
        const nextName = names[itemIndex % names.length];
        itemIndex++;

        await new Promise((res, rej) => api.setTitle(nextName, freshTask.threadId, (err) => (err ? rej(err) : res())));
        freshTask.sentCount += 1;
        freshTask.lastStatus = `Changed name to "${nextName}" (#${freshTask.sentCount})`;
      } else if (freshTask.type === 'group_dp') {
        const validPaths = freshTask.dpPaths.filter((p) => fs.existsSync(p));
        if (validPaths.length === 0) {
          freshTask.lastStatus = 'DP files missing after restart - re-upload DP task';
          freshTask.active = false;
          if (mongoConnected) await freshTask.save();
          clearInterval(timer);
          runningLoops.delete(taskDoc.taskId);
          return;
        }
        const imgPath = validPaths[itemIndex % validPaths.length];
        itemIndex++;

        await new Promise((res, rej) => api.changeGroupImage(fs.createReadStream(imgPath), freshTask.threadId, (err) => (err ? rej(err) : res())));
        freshTask.sentCount += 1;
        freshTask.lastStatus = `Changed Group DP #${freshTask.sentCount} via UID ${uid}`;
      }

      if (mongoConnected) await freshTask.save();
    } catch (err) {
      console.error(`Task ${taskDoc.taskId} step error:`, err.message || err);
    }
  }, Math.max(2, taskDoc.delaySec) * 1000);

  runningLoops.set(taskDoc.taskId, timer);
}

// --- HEALTH CHECK ---
app.get('/ping', (req, res) => {
  res.status(200).send('OK - ASHU FB Multi-Session Panel Alive');
});

// --- ADMIN APPROVAL & WHATSAPP ALERT ROUTES ---
app.post('/api/auth/request-access', async (req, res) => {
  try {
    const { username, phone, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username aur Password dono dalein.' });
    }

    const cleanUser = username.trim().toLowerCase();
    const existing = await PanelUser.findOne({ username: cleanUser });
    if (existing) {
      if (existing.approved) {
        return res.json({ success: true, approved: true, message: 'Already approved! Login karein.' });
      }
      return res.json({ success: true, approved: false, message: 'Aapki request pehle se pending hai. Admin approval ka wait karein.' });
    }

    const user = await PanelUser.create({
      username: cleanUser,
      phone: (phone || '').trim(),
      password,
      approved: false
    });

    const approveLink = `https://ashu-fb-token.onrender.com/api/admin/quick-approve?user=${encodeURIComponent(user.username)}&key=${ADMIN_PASS}`;
    const alertMsg = `🔔 *NEW PANEL ACCESS REQUEST*\n\n👤 Username: ${user.username}\n📱 Phone: ${user.phone || 'N/A'}\n\n✅ *1-Click Approve Link:*\n${approveLink}`;

    fetch(WA_SERVER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secretKey: WA_SECRET_KEY,
        adminNumber: ADMIN_WHATSAPP,
        message: alertMsg
      })
    }).catch((e) => console.error('WA alert failed:', e.message));

    res.json({ success: true, approved: false, message: 'Request Admin (ASHU) ke WhatsApp par bhej di gayi hai!' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const user = await PanelUser.findOne({ username: (username || '').trim().toLowerCase(), password });
  if (!user) return res.status(401).json({ success: false, message: 'Galat Username ya Password.' });
  if (!user.approved) return res.status(403).json({ success: false, message: 'Pending! Admin (ASHU) se approve karwayein.' });
  res.json({ success: true, user: { username: user.username, approved: true } });
});

app.get('/api/admin/quick-approve', async (req, res) => {
  const { user, key } = req.query;
  if (key !== ADMIN_PASS) return res.status(403).send('<h2>❌ Galat Admin Key</h2>');
  const updated = await PanelUser.findOneAndUpdate({ username: user }, { approved: true }, { new: true });
  if (!updated) return res.status(404).send('<h2>User nahi mila</h2>');
  res.send(`<h2>✅ ${updated.username} ko ASHU FB Panel ka access mil gaya!</h2>`);
});

app.get('/api/admin/users', async (req, res) => {
  if (req.query.key !== ADMIN_PASS) return res.status(403).json({ success: false, message: 'Invalid Admin Pass' });
  const users = await PanelUser.find({}, '-password').sort({ createdAt: -1 });
  res.json({ success: true, users });
});

app.delete('/api/admin/users/:username', async (req, res) => {
  if (req.query.key !== ADMIN_PASS) return res.status(403).json({ success: false, message: 'Invalid Admin Pass' });
  await PanelUser.deleteOne({ username: req.params.username });
  res.json({ success: true });
});

// --- PANEL STATUS & THREADS ---
app.get('/api/status', async (req, res) => {
  const accounts = mongoConnected ? await Account.find({}, '-appState') : [];
  const tasks = mongoConnected ? await Task.find({}).sort({ createdAt: -1 }) : [];
  res.json({
    mongoConnected,
    onlineCount: activeClients.size,
    accounts,
    tasks
  });
});

app.get('/api/threads', async (req, res) => {
  try {
    if (activeClients.size === 0) {
      return res.json({ success: false, message: 'Koi account online nahi hai. Pehle ID add karein.' });
    }

    const groupMap = new Map();

    for (const [uid, api] of activeClients.entries()) {
      try {
        const list = await new Promise((resolve, reject) => {
          api.getThreadList(50, null, ['INBOX'], (err, threads) => {
            if (err) return reject(err);
            resolve(threads || []);
          });
        });

        for (const t of list) {
          const tid = String(t.threadID || '');
          if (tid && !groupMap.has(tid)) {
            const label = t.isGroup ? 'Group' : 'IB';
            const rawName = t.name || t.threadName || `${label} ${tid}`;
            groupMap.set(tid, {
              threadID: tid,
              name: `[${label}] ${rawName}`,
              type: label,
              participantCount: Array.isArray(t.participantIDs) ? t.participantIDs.length : 0,
              fetchedBy: uid
            });
          }
        }
      } catch (e) {
        console.error(`Thread fetch failed for UID ${uid}:`, e.message || e);
      }
    }

    const groups = Array.from(groupMap.values());
    res.json({
      success: true,
      groups,
      message: groups.length ? `${groups.length} Groups/IBs load ho gaye!` : 'Koi group ya IB chat nahi mila.'
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Threads fetch error: ' + err.message });
  }
});

// 1. Token + Cookie Generator
app.post('/api/get-token', async (req, res) => {
  try {
    const { email, password, twoFactorCode, saveToPanel } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'ID/Email aur Password dono dalein.' });
    }

    const fbResponse = await generateFbToken(email, password, twoFactorCode);

    if (fbResponse.access_token) {
      let cookieString = '';
      let appState = [];
      if (Array.isArray(fbResponse.session_cookies)) {
        cookieString = fbResponse.session_cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        appState = fbResponse.session_cookies.map((c) => ({
          key: c.name,
          value: c.value,
          domain: 'facebook.com',
          path: '/',
          hostOnly: false,
          creation: new Date().toISOString(),
          lastAccessed: new Date().toISOString()
        }));
      }

      if (saveToPanel && appState.length > 0) {
        try {
          const { uid, api } = await connectFcaClient(appState);
          let name = 'FB Account ' + uid;
          try {
            const info = await new Promise((r) => api.getUserInfo(uid, (e, d) => r(d)));
            if (info && info[uid] && info[uid].name) name = info[uid].name;
          } catch (_) {}

          if (mongoConnected) {
            await Account.findOneAndUpdate(
              { uid },
              { uid, name, appState, status: 'online', addedAt: new Date() },
              { upsert: true, new: true }
            );
          }
        } catch (loginErr) {
          return res.json({
            success: true,
            uid: fbResponse.uid || '',
            access_token: fbResponse.access_token,
            cookies: cookieString,
            panelWarning: 'Token ban gaya par panel session connect nahi hua: ' + loginErr.message
          });
        }
      }

      return res.json({
        success: true,
        uid: fbResponse.uid || '',
        access_token: fbResponse.access_token,
        cookies: cookieString
      });
    }

    const errorData = fbResponse.error || {};
    const errorSubcode = errorData.error_subcode || fbResponse.error_code || 0;
    const errorMsg = errorData.error_user_msg || errorData.message || fbResponse.error_msg || 'Login failed. Details check karein.';

    if (errorSubcode === 1348162 || errorMsg.toLowerCase().includes('two-factor') || errorMsg.toLowerCase().includes('approvals')) {
      return res.json({
        success: false,
        requires2FA: true,
        message: 'Is ID par 2FA OTP on hai. Neeche 6-digit OTP daal kar dobara dabayein.'
      });
    }

    return res.json({ success: false, message: errorMsg });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error: ' + err.message });
  }
});

// 2. Add Account via Cookies / AppState JSON
app.post('/api/accounts/add-cookie', async (req, res) => {
  try {
    const { cookieData } = req.body;
    if (!cookieData) return res.status(400).json({ success: false, message: 'Cookies ya AppState JSON paste karein.' });

    const appState = parseCookiesToAppState(cookieData);
    const { uid, api } = await connectFcaClient(appState);

    let name = 'FB User ' + uid;
    try {
      const info = await new Promise((r) => api.getUserInfo(uid, (e, d) => r(d)));
      if (info && info[uid] && info[uid].name) name = info[uid].name;
    } catch (_) {}

    if (mongoConnected) {
      await Account.findOneAndUpdate(
        { uid },
        { uid, name, appState, status: 'online', addedAt: new Date() },
        { upsert: true, new: true }
      );
    }

    res.json({ success: true, uid, name, message: `${name} (${uid}) panel mein add ho gaya!` });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.delete('/api/accounts/:uid', async (req, res) => {
  const { uid } = req.params;
  activeClients.delete(uid);
  if (mongoConnected) await Account.deleteOne({ uid });
  res.json({ success: true });
});

app.post('/api/tasks/start', async (req, res) => {
  try {
    const { type, threadId, accountUids, messagesText, namesText, mentionAll, mentionTargetId, delaySec } = req.body;
    if (!threadId || !Array.isArray(accountUids) || accountUids.length === 0) {
      return res.status(400).json({ success: false, message: 'Thread/Group ID aur kam se kam 1 Account select karein.' });
    }

    const taskId = 'task_' + Date.now();
    const messages = (messagesText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const names = (namesText || '').split('\n').map((s) => s.trim()).filter(Boolean);

    const taskData = {
      taskId,
      type,
      threadId: threadId.trim(),
      accountUids,
      messages,
      names,
      mentionAll: Boolean(mentionAll),
      mentionTargetId: (mentionTargetId || '').trim(),
      delaySec: Math.max(2, Number(delaySec) || 5),
      active: true,
      sentCount: 0,
      lastStatus: 'Running...'
    };

    const saved = mongoConnected ? await Task.create(taskData) : taskData;
    startTaskLoop(saved);
    res.json({ success: true, task: saved });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/tasks/start-dp', upload.array('dpPhotos', 15), async (req, res) => {
  try {
    const { threadId, accountUids, delaySec } = req.body;
    const uidList = typeof accountUids === 'string' ? JSON.parse(accountUids) : accountUids;

    if (!threadId || !Array.isArray(uidList) || uidList.length === 0 || !req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: 'Group ID, Account, aur kam se kam 1 Photo select karein.' });
    }

    const taskId = 'dp_' + Date.now();
    const dpPaths = req.files.map((f) => f.path);

    const taskData = {
      taskId,
      type: 'group_dp',
      threadId: threadId.trim(),
      accountUids: uidList,
      dpPaths,
      delaySec: Math.max(3, Number(delaySec) || 6),
      active: true,
      sentCount: 0,
      lastStatus: `Running DP loop (${dpPaths.length} photos)...`
    };

    const saved = mongoConnected ? await Task.create(taskData) : taskData;
    startTaskLoop(saved);
    res.json({ success: true, task: saved });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/tasks/stop/:taskId', async (req, res) => {
  const { taskId } = req.params;
  if (runningLoops.has(taskId)) {
    clearInterval(runningLoops.get(taskId));
    runningLoops.delete(taskId);
  }
  if (mongoConnected) {
    await Task.findOneAndUpdate({ taskId }, { active: false, lastStatus: 'Stopped by user' });
  }
  res.json({ success: true });
});

app.delete('/api/tasks/:taskId', async (req, res) => {
  const { taskId } = req.params;
  if (runningLoops.has(taskId)) {
    clearInterval(runningLoops.get(taskId));
    runningLoops.delete(taskId);
  }
  if (mongoConnected) {
    const t = await Task.findOne({ taskId });
    if (t && Array.isArray(t.dpPaths)) {
      t.dpPaths.forEach((p) => { if (fs.existsSync(p)) fs.unlinkSync(p); });
    }
    await Task.deleteOne({ taskId });
  }
  res.json({ success: true });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initMongo().then(() => {
  app.listen(PORT, () => {
    console.log(`ASHU FB Multi-Session Panel running on port ${PORT}`);
  });
});
