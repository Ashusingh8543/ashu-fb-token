// =======================================================
// ASHU FB PANEL - AUTO-HEAL & NON-STOP SERVER (v2.0)
// =======================================================

// 1. Global Anti-Crash Guard (Kisi bhi error se server band nahi hoga)
process.on('unhandledRejection', (reason) => {
  console.log('⚠️ [Auto-Fix] Ignored Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.log('⚠️ [Auto-Fix] Ignored Exception:', err?.message || err);
});

const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const { Readable } = require('stream');

// 2. Safe ws3-fca import (fixes "login is not a function")
const fcaModule = require('ws3-fca');
const login =
  typeof fcaModule === 'function'
    ? fcaModule
    : fcaModule.login || fcaModule.default;

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 10000;
const MONGO_URI = process.env.MONGO_URI || '';

// --- MongoDB Schemas (Session + Tasks Auto-Save) ---
const SessionSchema = new mongoose.Schema({
  uid: { type: String, unique: true },
  name: String,
  appState: Array,
  updatedAt: { type: Date, default: Date.now }
});
const Session =
  mongoose.models.FbSession || mongoose.model('FbSession', SessionSchema);

const TaskSchema = new mongoose.Schema({
  taskId: { type: String, unique: true },
  uid: String,
  type: String, // 'MESSAGE' | 'NAME' | 'DP'
  threadID: String,
  payload: Array, // messages or names list
  imageBase64: String, // for DP loop
  delaySec: Number,
  running: { type: Boolean, default: true },
  updatedAt: { type: Date, default: Date.now }
});
const TaskModel =
  mongoose.models.FbTask || mongoose.model('FbTask', TaskSchema);

// Active Sessions & Running Loops in RAM
const activeApis = new Map(); // uid -> { api, name, uid }
const runningLoops = new Map(); // taskId -> state object

// --- Helper: Connect with AppState / Cookies ---
function connectWithAppState(appState, saveToDb = true) {
  return new Promise((resolve, reject) => {
    try {
      login({ appState }, async (err, api) => {
        if (err) return reject(err);
        try {
          api.setOptions({
            listenEvents: false,
            logLevel: 'silent',
            selfListen: false,
            forceLogin: false
          });
          const uid = api.getCurrentUserID();
          let name = uid;
          try {
            const info = await new Promise((res, rej) =>
              api.getUserInfo(uid, (e, data) => (e ? rej(e) : res(data)))
            );
            if (info && info[uid] && info[uid].name) name = info[uid].name;
          } catch (_) {}

          activeApis.set(uid, { api, name, uid });

          if (saveToDb && mongoose.connection.readyState === 1) {
            await Session.findOneAndUpdate(
              { uid },
              {
                uid,
                name,
                appState: api.getAppState(),
                updatedAt: new Date()
              },
              { upsert: true, new: true }
            );
          }
          resolve({ uid, name, appState: api.getAppState() });
        } catch (innerErr) {
          reject(innerErr);
        }
      });
    } catch (e) {
      reject(e);
    }
  });
}

// --- Helper: Safe Loop Runner (Auto-Skip + Auto-Retry) ---
function spawnLoop(task) {
  if (runningLoops.has(task.taskId)) return;

  const state = {
    taskId: task.taskId,
    uid: task.uid,
    type: task.type,
    threadID: task.threadID,
    running: true,
    busy: false,
    count: 0,
    lastError: ''
  };
  runningLoops.set(task.taskId, state);

  const delayMs = Math.max(1, Number(task.delaySec) || 5) * 1000;

  (async () => {
    let i = 0;
    while (state.running) {
      const account =
        activeApis.get(state.uid) || Array.from(activeApis.values())[0];

      if (!account) {
        state.lastError = 'Waiting for account online...';
        await new Promise((r) => setTimeout(r, 4000));
        continue;
      }

      if (!state.busy) {
        state.busy = true;
        try {
          if (task.type === 'MESSAGE') {
            const msg = task.payload[i % task.payload.length];
            await new Promise((resolve, reject) => {
              account.api.sendMessage(msg, task.threadID, (err) =>
                err ? reject(err) : resolve()
              );
            });
            i++;
            state.count++;
            state.lastError = '';
          } else if (task.type === 'NAME') {
            const nextName = task.payload[i % task.payload.length];
            await new Promise((resolve, reject) => {
              account.api.setTitle(nextName, task.threadID, (err) =>
                err ? reject(err) : resolve()
              );
            });
            i++;
            state.count++;
            state.lastError = '';
          } else if (task.type === 'DP' && task.imageBase64) {
            const buf = Buffer.from(task.imageBase64, 'base64');
            const stream = Readable.from(buf);
            await new Promise((resolve, reject) => {
              account.api.changeGroupImage(stream, task.threadID, (err) =>
                err ? reject(err) : resolve()
              );
            });
            state.count++;
            state.lastError = '';
          }
        } catch (e) {
          const errMsg = e?.error || e?.message || String(e);
          state.lastError = errMsg;
          console.log(`⚠️ [Auto-Skip ${task.type}] ${task.threadID}:`, errMsg);
          // Thoda cooldown taaki Facebook error spam na ho
          await new Promise((r) => setTimeout(r, 3000));
        } finally {
          state.busy = false;
        }
      }

      await new Promise((r) => setTimeout(r, delayMs));
    }
  })();
}

// --- Auto-Restore Sessions & Tasks on Server Start ---
async function restoreAll() {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const sessions = await Session.find({});
    for (const s of sessions) {
      if (Array.isArray(s.appState) && s.appState.length > 0) {
        try {
          await connectWithAppState(s.appState, false);
          console.log(`✅ Restored session: ${s.name} (${s.uid})`);
        } catch (e) {
          console.log(`⚠️ Could not restore ${s.uid}:`, e?.message || e);
        }
      }
    }

    const tasks = await TaskModel.find({ running: true });
    for (const t of tasks) {
      spawnLoop(t);
      console.log(`🔄 Auto-resumed task: ${t.type} -> ${t.threadID}`);
    }
  } catch (e) {
    console.log('⚠️ Restore error:', e?.message || e);
  }
}

// --- Keep-Alive Health Check ---
app.get('/ping', (req, res) => {
  res.status(200).send('OK - ASHU FB PANEL AUTO-HEAL ALIVE');
});

// --- Status API ---
app.get('/api/status', async (req, res) => {
  const online = Array.from(activeApis.values()).map((x) => ({
    uid: x.uid,
    name: x.name
  }));
  const tasks = Array.from(runningLoops.values()).map((t) => ({
    id: t.taskId,
    type: t.type,
    threadID: t.threadID,
    count: t.count,
    lastError: t.lastError
  }));
  res.json({ onlineCount: online.length, accounts: online, tasks });
});

// --- Login via Cookies / AppState (Recommended) ---
app.post('/api/login-cookies', async (req, res) => {
  try {
    let { appState } = req.body;
    if (typeof appState === 'string') appState = JSON.parse(appState);
    if (!Array.isArray(appState) || appState.length === 0) {
      return res
        .status(400)
        .json({ ok: false, error: 'Valid AppState / Cookies JSON paste karein.' });
    }
    const result = await connectWithAppState(appState, true);
    res.json({ ok: true, message: 'Connected & Saved!', account: result });
  } catch (err) {
    res.status(400).json({
      ok: false,
      error: err?.error || err?.message || 'Cookies invalid ya expired hain.'
    });
  }
});

// --- Login via Email / Phone / Password (Fallback with 25s timeout) ---
app.post('/api/login-credentials', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res
      .status(400)
      .json({ ok: false, error: 'Email/Number aur Password dono bharein.' });
  }

  let responded = false;
  const timer = setTimeout(() => {
    if (!responded) {
      responded = true;
      res.status(504).json({
        ok: false,
        error:
          'Facebook ne cloud IP se login timeout/block kiya. Kripya Cookies / AppState se connect karein.'
      });
    }
  }, 25000);

  try {
    login({ email, password }, async (err, api) => {
      clearTimeout(timer);
      if (responded) return;
      responded = true;
          if (err) {
      const raw = String(err?.error || err?.message || err || '');
      let cleanMsg = raw || 'Facebook ne login block kiya. Cookies / AppState use karein.';
      if (raw.toLowerCase().includes('wrong') || raw.toLowerCase().includes('password')) {
        cleanMsg = 'Facebook ne Render IP se password login reject kiya. Kripya Cookies / AppState se login karein.';
      }
      return res.status(400).json({ ok: false, error: cleanMsg });
    }

      try {
        const uid = api.getCurrentUserID();
        const appState = api.getAppState();
        activeApis.set(uid, { api, name: uid, uid });
        if (mongoose.connection.readyState === 1) {
          await Session.findOneAndUpdate(
            { uid },
            { uid, name: uid, appState, updatedAt: new Date() },
            { upsert: true, new: true }
          );
        }
        res.json({ ok: true, message: 'Connected & Token Saved!', uid, appState });
      } catch (e) {
        res.status(500).json({ ok: false, error: e?.message || 'Save error' });
      }
    });
  } catch (e) {
    clearTimeout(timer);
    if (!responded) {
      responded = true;
      res.status(500).json({ ok: false, error: e?.message || 'Login error' });
    }
  }
});

// --- 1-Click Load All Groups & IB Threads ---
app.get('/api/threads', async (req, res) => {
  const { uid } = req.query;
  const account = uid
    ? activeApis.get(uid)
    : Array.from(activeApis.values())[0];
  if (!account) {
    return res
      .status(400)
      .json({ ok: false, error: 'Pehle koi ID connect karein (0 Online).' });
  }
  try {
    const inbox = await new Promise((resolve) => {
      account.api.getThreadList(50, null, ['INBOX'], (e, list) =>
        resolve(e ? [] : list || [])
      );
    });
    const groups = await new Promise((resolve) => {
      account.api.getThreadList(50, null, ['GROUP'], (e, list) =>
        resolve(e ? [] : list || [])
      );
    });

    const map = new Map();
    [...groups, ...inbox].forEach((t) => {
      if (t && t.threadID) {
        map.set(t.threadID, {
          threadID: t.threadID,
          name:
            t.name ||
            t.threadName ||
            (t.isGroup ? 'Group' : 'Inbox') + ' - ' + t.threadID,
          isGroup: !!t.isGroup
        });
      }
    });

    res.json({ ok: true, threads: Array.from(map.values()) });
  } catch (err) {
    res
      .status(500)
      .json({ ok: false, error: err?.message || 'Threads load error.' });
  }
});

// --- Start Message Loop ---
app.post('/api/start-message', async (req, res) => {
  const { uid, threadID, messages, delaySec } = req.body;
  const account = uid
    ? activeApis.get(uid)
    : Array.from(activeApis.values())[0];
  if (!account)
    return res.status(400).json({ ok: false, error: 'No account online.' });
  const lines = (messages || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!threadID || lines.length === 0)
    return res
      .status(400)
      .json({ ok: false, error: 'Thread ID aur Messages zaroori hain.' });

  const taskId = `msg_${Date.now()}`;
  const taskData = {
    taskId,
    uid: account.uid,
    type: 'MESSAGE',
    threadID,
    payload: lines,
    delaySec: Math.max(1, Number(delaySec) || 5),
    running: true
  };
  if (mongoose.connection.readyState === 1) {
    await TaskModel.create(taskData).catch(() => {});
  }
  spawnLoop(taskData);
  res.json({ ok: true, taskId });
});

// --- Start Group Name Loop ---
app.post('/api/start-name', async (req, res) => {
  const { uid, threadID, names, delaySec } = req.body;
  const account = uid
    ? activeApis.get(uid)
    : Array.from(activeApis.values())[0];
  if (!account)
    return res.status(400).json({ ok: false, error: 'No account online.' });
  const list = (names || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!threadID || list.length === 0)
    return res
      .status(400)
      .json({ ok: false, error: 'Group ID aur Names zaroori hain.' });

  const taskId = `name_${Date.now()}`;
  const taskData = {
    taskId,
    uid: account.uid,
    type: 'NAME',
    threadID,
    payload: list,
    delaySec: Math.max(2, Number(delaySec) || 5),
    running: true
  };
  if (mongoose.connection.readyState === 1) {
    await TaskModel.create(taskData).catch(() => {});
  }
  spawnLoop(taskData);
  res.json({ ok: true, taskId });
});

// --- Start Group DP Change Loop ---
app.post('/api/start-dp', upload.single('dpImage'), async (req, res) => {
  const { uid, threadID, delaySec } = req.body;
  const account = uid
    ? activeApis.get(uid)
    : Array.from(activeApis.values())[0];
  if (!account)
    return res.status(400).json({ ok: false, error: 'No account online.' });
  if (!threadID || !req.file) {
    return res
      .status(400)
      .json({ ok: false, error: 'Group ID aur DP image dono zaroori hain.' });
  }

  const taskId = `dp_${Date.now()}`;
  const imageBase64 = req.file.buffer.toString('base64');
  const taskData = {
    taskId,
    uid: account.uid,
    type: 'DP',
    threadID,
    payload: [],
    imageBase64,
    delaySec: Math.max(5, Number(delaySec) || 15),
    running: true
  };
  if (mongoose.connection.readyState === 1) {
    await TaskModel.create(taskData).catch(() => {});
  }
  spawnLoop(taskData);
  res.json({ ok: true, taskId });
});

// --- Stop Task ---
app.post('/api/stop-task', async (req, res) => {
  const { taskId } = req.body;
  const t = runningLoops.get(taskId);
  if (t) {
    t.running = false;
    runningLoops.delete(taskId);
  }
  if (mongoose.connection.readyState === 1) {
    await TaskModel.findOneAndUpdate({ taskId }, { running: false }).catch(
      () => {}
    );
  }
  res.json({ ok: true });
});

// --- Periodic Garbage Collection & Self-Ping ---
setInterval(() => {
  if (global.gc) {
    try {
      global.gc();
    } catch (_) {}
  }
}, 2 * 60 * 1000);

// --- Start Server ---
async function start() {
  if (MONGO_URI) {
    try {
      await mongoose.connect(MONGO_URI);
      console.log('✅ MongoDB Connected');
      await restoreAll();
    } catch (e) {
      console.log('⚠️ MongoDB Error:', e?.message || e);
    }
  }
  app.listen(PORT, () =>
    console.log(`🚀 ASHU FB PANEL AUTO-HEAL running on port ${PORT}`)
  );
}
start();
// --- Auto-Save Refreshed Cookies to MongoDB (Every 6 Hours) ---
setInterval(async () => {
  if (mongoose.connection.readyState !== 1) return;
  for (const [uid, account] of activeApis.entries()) {
    try {
      const freshState = account.api.getAppState();
      if (Array.isArray(freshState) && freshState.length > 0) {
        await Session.findOneAndUpdate(
          { uid },
          { appState: freshState, updatedAt: new Date() }
        );
        console.log(`🔄 [Auto-Refresh] Cookies updated in DB for UID: ${uid}`);
      }
    } catch (e) {
      console.log(`⚠️ [Auto-Refresh] Skip ${uid}:`, e?.message || e);
    }
  }
}, 6 * 60 * 60 * 1000);
