/**
 * admin-core.js — Optimal
 * 
 * Flow:
 *   1. relogin()          — page load, 55 min timer, change passkey
 *   2. checkAdminStatus() — heartbeat (focus, standby, action)
 * 
 * Storage:
 *   localStorage: umbrella_safekey, umbrella_session_token, umbrella_admin_uid, u_uid, u_ign
 *   memory:       currentAdmin, _adminSecretCode, _secretIssuedAt
 */

window.GAS_ADMIN_URL = "https://script.google.com/macros/s/AKfycbw-NB52zO5Mq-LBdriiQcmdE1nxNSzFJrNrx_hZLyVt7aKJAbtZhulINutnASqa--rj/exec";

// ══════════════════════════════════════════════════════════════════
// STATE
// ══════════════════════════════════════════════════════════════════
let currentAdmin = null;
let _adminSecretCode = null;
let _secretIssuedAt = 0;

let standbyInterval = null;
let secretRefreshInterval = null;
let isWindowFocused = true;

let lastFocusCheckAt = 0;
const FOCUS_THROTTLE_MS = 30 * 1000;
const SECRET_REFRESH_INTERVAL = 55 * 60 * 1000;

// Auth URL cache
let _authConfigCache = null;
let _authConfigCacheTime = 0;
let _authConfigNegativeUntil = 0;
let _authConfigInFlight = null;
const AUTH_CONFIG_TTL = 5 * 60 * 1000;

// Utils state
let notificationEnabled = localStorage.getItem('umbrella_notif_enabled') !== 'false';
let toastTimeout = null;

// Presence dedup
let _presenceInFlight = {};

// ══════════════════════════════════════════════════════════════════
// AUTH HELPERS
// ══════════════════════════════════════════════════════════════════
function getAuthFromMemory() {
  if (!currentAdmin || !currentAdmin.id || !_adminSecretCode) return null;
  return { adminUID: currentAdmin.id, secretCode: _adminSecretCode };
}

function getMemberToken() {
  return localStorage.getItem('umbrella_session_token') || '';
}

function getSafekey() {
  return localStorage.getItem('umbrella_safekey') || '';
}

function getAdminUID() {
  return localStorage.getItem('umbrella_admin_uid') || '';
}

// ══════════════════════════════════════════════════════════════════
// AUTH URL RESOLUTION
// ══════════════════════════════════════════════════════════════════
async function getAuthConfig() {
  const now = Date.now();
  
  // Cache hit
  if (_authConfigCache && (now - _authConfigCacheTime) < AUTH_CONFIG_TTL) {
    return _authConfigCache;
  }
  
  // ═══════════════════════════════════════════════════════════
  // CEK PRELOAD PROMISE — kalau ada, await (bukan cek hasil)
  // ═══════════════════════════════════════════════════════════
  if (window.__preloadAuthConfigPromise) {
    console.log('⏳ Waiting preload promise...');
    const preload = await window.__preloadAuthConfigPromise;
    window.__preloadAuthConfigPromise = null;  // consume sekali
    
    if (preload && preload.status === 'success' && preload.activeUrl) {
      _authConfigCache = { activeUrl: preload.activeUrl, active: preload.active, total: preload.total };
      _authConfigCacheTime = Date.now();
      _authConfigNegativeUntil = 0;
      console.log('✅ Auth config from <head> preload');
      return _authConfigCache;
    }
    // Preload gagal → lanjut fetch sendiri
  }
  
  // In-flight dedup (untuk call berikutnya)
  if (_authConfigInFlight) {
    console.log('⏭️ getAuthConfig: reuse in-flight');
    return _authConfigInFlight;
  }
  if (now < _authConfigNegativeUntil) throw new Error('Server sibuk, coba lagi');
  
  _authConfigInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(window.GAS_ADMIN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'getAuthConfigProxy' }),
        signal: controller.signal
      }).finally(() => clearTimeout(timer));
      
      const data = await res.json();
      if (data.status === 'success' && data.activeUrl) {
        _authConfigCache = { activeUrl: data.activeUrl };
        _authConfigCacheTime = Date.now();
        _authConfigNegativeUntil = 0;
        return _authConfigCache;
      }
      throw new Error('Invalid response');
    } catch(e) {
      _authConfigNegativeUntil = Date.now() + 30000;
      throw new Error('Server sibuk, coba lagi 30 detik');
    } finally {
      _authConfigInFlight = null;
    }
  })();
  
  return _authConfigInFlight;
}

// ══════════════════════════════════════════════════════════════════
// reportAuthIssue — lapor URL gagal ke GAS-Content (rotasi)
// ══════════════════════════════════════════════════════════════════
async function reportAuthIssue(failedUrl) {
  try {
    const res = await fetch(window.GAS_ADMIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'reportAuthIssueProxy',
        adminUID: currentAdmin ? currentAdmin.id : 'ADMIN-UNKNOWN',
        failedUrl: failedUrl
      })
    });
    const data = await res.json();
    if (data.newUrl && data.newUrl !== failedUrl) {
      _authConfigCache = { activeUrl: data.newUrl };
      _authConfigCacheTime = Date.now();
      console.log('🔀 Auth URL rotated →', data.newUrl);
    }
    return data;
  } catch(e) {
    console.warn('reportAuthIssue error:', e.message);
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════
// authFetch — untuk GAS-Auth (dengan fallback rotation)
// ══════════════════════════════════════════════════════════════════
async function authFetch(action, payload, options) {
  options = options || {};
  const isWrite = options.isWrite === true;
  const timeout = options.timeout || 12000;
  
  const config = await getAuthConfig();
  const url = config.activeUrl;
  
  const doRequest = async (targetUrl) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({ action }, payload)),
        signal: controller.signal
      }).finally(() => clearTimeout(timer));
    } catch(e) {
      clearTimeout(timer);
      throw e;
    }
  };
  
  try {
    const res = await doRequest(url);
    if (res.status >= 500) {
      return await tryRotateAndRetry(url, action, payload, options);
    }
    return await res.json();
  } catch(e) {
    if (e.name === 'AbortError' || 
        String(e.message).includes('Failed to fetch') || 
        String(e.message).includes('ERR_INTERNET_DISCONNECTED') ||
        String(e.message).includes('Network error')) {
      return await tryRotateAndRetry(url, action, payload, options);
    }
    throw e;
  }
}

async function tryRotateAndRetry(failedUrl, originalAction, originalPayload, options) {
  // ═══════════════════════════════════════════════════════════
  // PRE-CHECK: kalau browser offline, jangan coba apa-apa
  // ═══════════════════════════════════════════════════════════
  if (!navigator.onLine) {
    console.warn('🌐 Browser offline, skip rotation');
    throw new Error('Network error');
  }
  
  console.warn('⚠️ authFetch error, attempting URL rotation...');
  _authConfigCache = null;
  _authConfigCacheTime = 0;
  
  // Report issue (tapi kalau gagal juga tidak masalah)
  try {
    await reportAuthIssue(failedUrl);
  } catch(e) {
    console.warn('reportAuthIssue gagal (network):', e.message);
  }
  
  // Kalau masih offline, langsung fail
  if (!navigator.onLine) {
    throw new Error('Network error');
  }
  
  // Coba getAuthConfig baru (hanya kalau online)
  try {
    const cfg2 = await getAuthConfig();
    if (cfg2.activeUrl !== failedUrl) {
      console.log('🔄 Retry dengan URL baru:', cfg2.activeUrl);
      // Retry request ke URL baru
      return await doRequest(cfg2.activeUrl, originalAction, originalPayload, options);
    }
  } catch(e) {
    console.warn('Retry setelah rotation gagal:', e.message);
  }
  
  throw new Error('Network error');
}

// ══════════════════════════════════════════════════════════════════
// adminPost — POST ke GAS-Admin (auto-inject adminUID + secretCode)
// ══════════════════════════════════════════════════════════════════
async function adminPost(action, params) {
  const auth = getAuthFromMemory();
  const body = Object.assign({ action: action }, params || {});
  
  if (auth) {
    body.adminUID = auth.adminUID;
    body.secretCode = auth.secretCode;
  }
  
  return await fetch(window.GAS_ADMIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  });
}

// ══════════════════════════════════════════════════════════════════
// adminFetch — backward compat untuk modul lain (member, mail, kas, chat)
// Signature lama: adminFetch(url, options)
// Fitur: auto-inject auth + auto-refresh secretCode kalau INVALID
// ══════════════════════════════════════════════════════════════════
window.adminFetch = async function(url, options, _retried) {
  const auth = getAuthFromMemory();
  let finalOptions = options || {};
  
  // Inject auth ke body
  if (auth && auth.adminUID && auth.secretCode) {
    try {
      const body = JSON.parse(finalOptions.body || '{}');
      body.adminUID = auth.adminUID;
      body.secretCode = auth.secretCode;
      finalOptions = Object.assign({}, finalOptions, { body: JSON.stringify(body) });
    } catch(e) {}
  }
  
  const res = await fetch(url, finalOptions);
  
  // Auto-handle INVALID (sekali retry)
  if (!_retried) {
    try {
      const cloned = res.clone();
      const data = await cloned.json();
      
      if (data.status === 'INVALID') {
        // Guard: kalau secretCode baru (< 30 detik), jangan retry
        const now = Date.now();
        if (_secretIssuedAt && (now - _secretIssuedAt) < 30000) {
          console.warn('INVALID tapi secretCode baru, tidak retry');
        } else {
          console.warn('⚠️ INVALID, attempting relogin...');
          const reloginResult = await relogin();
          if (reloginResult.success) {
            return window.adminFetch(url, options, true);
          }
        }
        
        if (!window.__reloginPending) {
          window.__reloginPending = true;
          if (typeof showToast === 'function') showToast('Sesi berakhir. Login ulang.', true);
          window.showConfirmModal(
            '⚠️ Sesi berakhir. Silakan login ulang.',
            () => { if (typeof logout === 'function') logout(); },
            () => { window.__reloginPending = false; }
          );
        }
      } else if (data.status === 'UNAUTHORIZED') {
        if (typeof showToast === 'function') {
          showToast(data.message || 'Role tidak mencukupi', true);
        }
      }
    } catch(e) {}
  }
  
  return res;
};

// ══════════════════════════════════════════════════════════════════
// FLOW 1 — relogin()
// Gabungan reloginFlow + ensureFreshSecretCode
// ══════════════════════════════════════════════════════════════════
async function relogin() {
  const token = getMemberToken();
  const safekey = getSafekey();
  const webUid = localStorage.getItem('u_uid');
  const adminUID = getAdminUID();
  
  if (!token || !safekey || !webUid) {
    return { success: false, reason: 'no_credentials' };
  }

  // FIX: Cek offline dulu
  if (!navigator.onLine) {
    console.warn('🌐 Relogin: browser offline, skip');
    return { success: false, reason: 'network_error' };
  }
  
  // ═══════════════════════════════════════════════════════════════
  // PARALEL: 2 request ke 2 GAS berbeda
  //   A. GAS-Admin: issueSecretCode (verify safekey + rotate + issue code)
  //   B. GAS-Auth : validateMemberSession (verify session masih hidup)
  // ═══════════════════════════════════════════════════════════════
  
  // Request A — GAS-Admin
  const issueSecretCodePromise = (async () => {
    try {
      const body = {
        action: 'issueSecretCode',
        webUid: webUid,
        token: token,
        safekey: safekey,
        userAgent: navigator.userAgent
      };
      
      const res = await fetch(window.GAS_ADMIN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      });
      return await res.json();
    } catch(e) {
      return { status: 'error', reason: 'network_error' };
    }
  })();
  
  // Request B — GAS-Auth (fire independent, tidak tunggu A)
  const validateSessionPromise = (async () => {
    try {
      const config = await getAuthConfig();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      
      const res = await fetch(config.activeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'validateMemberSession',
          uid: webUid,
          token: token
        }),
        signal: controller.signal
      }).finally(() => clearTimeout(timer));
      
      return await res.json();
    } catch(e) {
      return { valid: false, reason: 'network_error' };
    }
  })();
  
  // ═══════════════════════════════════════════════════════════════
  // TUNGGU KEDUANYA
  // ═══════════════════════════════════════════════════════════════
  const [issueResult, sessionResult] = await Promise.allSettled([
    issueSecretCodePromise,
    validateSessionPromise
  ]);
  
  const issue = issueResult.status === 'fulfilled' ? issueResult.value : { status: 'error' };
  const session = sessionResult.status === 'fulfilled' ? sessionResult.value : { valid: false };
  
  // ═══════════════════════════════════════════════════════════════
  // VALIDASI GABUNGAN
  // ═══════════════════════════════════════════════════════════════
  
  // 1. Session harus valid (GAS-Auth)
  if (!session || session.valid !== true) {
    console.warn('⚠️ Session invalid:', session?.reason);
    return { success: false, reason: 'session_expired' };
  }
  
  // 2. issueSecretCode harus sukses (GAS-Admin)
  if (!issue || issue.status !== 'success') {
    const reason = issue ? issue.reason : 'unknown';
    if (reason === 'NOT_ADMIN') return { success: false, reason: 'not_admin' };
    if (reason === 'CHECK_FAILED' || reason === 'network_error') {
      return { success: false, reason: 'auth_unreachable' };
    }
    return { success: false, reason: 'invalid' };
  }
  
  // 3. Verify admin info ada
  const info = issue.adminInfo;
  if (!info || (!info.role1 && !info.role2)) {
    return { success: false, reason: 'not_admin' };
  }
  
  // ═══════════════════════════════════════════════════════════════
  // SIMPAN STATE
  // ═══════════════════════════════════════════════════════════════
  localStorage.setItem('umbrella_safekey', issue.safekey);
  if (info.webUid) localStorage.setItem('u_uid', info.webUid);
  
  _adminSecretCode = issue.secretCode;
  _secretIssuedAt = Date.now();
  currentAdmin = {
    id: info.adminUID,
    nama: info.adminName,
    role1: info.role1,
    role2: info.role2,
    webUid: info.webUid
  };
  
  sessionStorage.setItem('umbrella_chat_last_notified', String(info.lastChatRead || 0));
  sessionStorage.setItem('umbrella_mail_last_notified', String(info.lastMailRead || 0));
  
  // Simpan expiresAt dari session check (untuk display countdown)
  if (session.expiresAt) {
    window.__sessionExpiresAt = session.expiresAt;
  }
  
  // ═══════════════════════════════════════════════════════════════
  // PATCH C: Skip immediate standby (relogin sudah validasi via
  // validateMemberSession, tidak perlu sendPresence lagi di t=0)
  // ═══════════════════════════════════════════════════════════════
  window.__skipNextStandbyImmediate = true;
  
  setTimeout(async () => {
    if (!currentAdmin) return;
    try {
      const token = getMemberToken();
      const data = await authFetch('getChats', { token });
      if (data && data.status === 'success') {
        const logs = data.logs || [];
        let maxTs = 0;
        for (const m of logs) {
          const t = typeof m.timestamp === 'number' ? m.timestamp : new Date(m.timestamp).getTime();
          if (t > maxTs) maxTs = t;
        }
        if (maxTs > 0) sessionStorage.setItem('umbrella_chat_last_notified', String(maxTs));
        if (data.lastIncomingMail) sessionStorage.setItem('umbrella_mail_last_notified', String(data.lastIncomingMail));
        sessionStorage.setItem('umbrella_cached_chat_logs', JSON.stringify(logs));
        console.log('✅ Baseline chat/mail set');
      }
    } catch(e) { console.warn('Baseline error:', e.message); }
  }, 1500);  // delay 1.5s supaya tidak compete dengan dashboard load
  
  console.log('✅ Relogin: session + safekey valid (paralel)');
  return { success: true };
}

// ══════════════════════════════════════════════════════════════════
// FLOW 2 — checkAdminStatus()
// Heartbeat: sendPresence (asAdmin) → cek valid + isAdmin
// ══════════════════════════════════════════════════════════════════
async function checkAdminStatus(mode) {
  const token = getMemberToken();
  if (!token) return { valid: false, isAdmin: false, reason: 'no_token' };

  // FIX: Cek navigator.onLine dulu
  if (!navigator.onLine) {
    return { valid: false, isAdmin: false, reason: 'network_error' };
  }
  
  try {
    const result = await authFetch('sendPresence', {
      token: token,
      mode: mode || 'standby',
      asAdmin: true
    });
    
    if (!result || !result.valid) {
      return { valid: false, isAdmin: false, reason: 'session_invalid' };
    }
    
    if (!result.isAdmin) {
      return { valid: true, isAdmin: false, reason: 'demoted' };
    }
    
    if (result.adminUID) localStorage.setItem('umbrella_admin_uid', result.adminUID);
    
    return {
      valid: true,
      isAdmin: true,
      adminUID: result.adminUID,
      expiresAt: result.expiresAt,
      sisaMenit: result.sisaMenit
    };
  } catch(e) {
    // ═══════════════════════════════════════════════════════════
    // DISTINGUISH NETWORK ERROR VS SERVER ERROR
    // ═══════════════════════════════════════════════════════════
    const msg = String(e.message || '');
    
    if (msg.includes('Network error') || 
        msg.includes('Failed to fetch') || 
        msg.includes('ERR_INTERNET_DISCONNECTED') ||
        msg.includes('Timeout') ||
        msg.includes('Server sibuk') ||
        msg.includes('Gagal resolve auth URL')) {
      // Network / server tidak tersedia → bukan auth error
      return { valid: false, isAdmin: false, reason: 'network_error' };
    }
    
    // Error lain (parsing, dll)
    console.error('checkAdminStatus error:', e);
    return { valid: false, isAdmin: false, reason: 'unknown_error' };
  }
}

// ══════════════════════════════════════════════════════════════════
// sendPresence — backward compat (chat pakai ini)
// ══════════════════════════════════════════════════════════════════
window.sendPresence = async function(mode) {
  if (!currentAdmin) return null;
  return await sendPresenceDedup(mode);
};

async function sendPresenceDedup(mode) {
  const token = getMemberToken();
  if (!token) return null;
  
  const m = mode === 'standby' ? 'standby' : 'active';
  if (_presenceInFlight[m]) return _presenceInFlight[m];
  
  _presenceInFlight[m] = (async () => {
    try {
      return await authFetch('sendPresence', {
        token: token,
        mode: m,
        asAdmin: true
      });
    } finally {
      delete _presenceInFlight[m];
    }
  })();
  
  return _presenceInFlight[m];
}

// ══════════════════════════════════════════════════════════════════
// LOCK DASHBOARD
// ══════════════════════════════════════════════════════════════════
function lockDashboard(reason) {
  console.warn('🔒 Locking dashboard:', reason);
  
  if (standbyInterval) { clearInterval(standbyInterval); standbyInterval = null; }
  if (secretRefreshInterval) { clearInterval(secretRefreshInterval); secretRefreshInterval = null; }
  
  localStorage.removeItem('umbrella_safekey');
  localStorage.removeItem('umbrella_session_token');
  localStorage.removeItem('umbrella_admin_uid');
  localStorage.removeItem('u_uid');
  localStorage.removeItem('u_ign');
  
  currentAdmin = null;
  _adminSecretCode = null;
  _secretIssuedAt = 0;
  
  if (typeof showToast === 'function') showToast('🔒 ' + (reason || 'Sesi berakhir'), true);
  
  const dashboard = document.getElementById('dashboard');
  const loginScreen = document.getElementById('login-screen');
  const bootLoading = document.getElementById('boot-loading');
  
  if (dashboard) dashboard.style.display = 'none';
  if (loginScreen) loginScreen.style.display = 'flex';
  if (bootLoading) bootLoading.classList.add('hidden');
}

// ══════════════════════════════════════════════════════════════════
// CHECK SESSION — entry point page load
// ══════════════════════════════════════════════════════════════════
async function checkSession() {
  window.__checkSessionRan = true;
  cleanupStaleStorage();
  
  // ═══════════════════════════════════════════════════════════
  // JALUR 2: Boot loading tampil INSTAN (tidak tunggu validasi)
  // ═══════════════════════════════════════════════════════════
  const bootLoading = document.getElementById('boot-loading');
  const loginScreen = document.getElementById('login-screen');
  const dashboard = document.getElementById('dashboard');
  
  // boot-loading sudah visible dari HTML default, jadi tidak perlu ubah
  
  // ═══════════════════════════════════════════════════════════
  // Cek credential cepat (sync, tidak block)
  // ═══════════════════════════════════════════════════════════
  const safekey = getSafekey();
  const token = getMemberToken();
  const webUid = localStorage.getItem('u_uid');
  
  if (!safekey || !token || !webUid) {
    console.log('🔒 No credentials → login screen');
    if (bootLoading) bootLoading.classList.add('hidden');
    loginScreen.style.display = 'flex';
    dashboard.style.display = 'none';
    return;
  }
  
  // ═══════════════════════════════════════════════════════════
  // JALUR 1: Validasi BACKGROUND (boot-loading tetap tampil)
  // ═══════════════════════════════════════════════════════════
  const result = await relogin();
  
  if (result.success) {
    console.log('✅ Relogin sukses → dashboard');
    if (bootLoading) bootLoading.classList.add('hidden');
    loginScreen.style.display = 'none';
    dashboard.style.display = 'flex';
    setupDashboardAfterLogin();
  } else {
    console.log('❌ Relogin gagal:', result.reason);
    if (result.reason === 'session_expired') {
      localStorage.removeItem('umbrella_safekey');
      localStorage.removeItem('umbrella_session_token');
      localStorage.removeItem('u_uid');
      localStorage.removeItem('u_ign');
      localStorage.removeItem('umbrella_admin_uid');
    }
    if (bootLoading) bootLoading.classList.add('hidden');
    loginScreen.style.display = 'flex';
    dashboard.style.display = 'none';
  }
}

// ══════════════════════════════════════════════════════════════════
// STANDBY PRESENCE + NOTIFIKASI
// ══════════════════════════════════════════════════════════════════
function shouldEnableHeartbeat() {
  if (!currentAdmin) return false;
  return (currentAdmin.role1 === 'leader' || currentAdmin.role1 === 'co-lead');
}

async function sendStandbyAndUpdateAll() {
  if (!currentAdmin) return;
  
  // ═══════════════════════════════════════════════════════════
  // STEP 1: Heartbeat — cek admin masih valid
  // ═══════════════════════════════════════════════════════════
  const status = await checkAdminStatus('standby');
  
  // ═══════════════════════════════════════════════════════════
  // DISTINGUISH REASON
  // ═══════════════════════════════════════════════════════════
  if (!status.valid) {
    if (status.reason === 'network_error') {
      // Network error → JANGAN logout, retry nanti
      console.warn('🌐 Network error (offline?), skip heartbeat');
      return;  // tidak block apa-apa
    }
    if (status.reason === 'session_invalid') {
      // Benar-benar session invalid → logout
      console.warn('🔒 Session invalid, lock dashboard');
      lockDashboard('Sesi berakhir');
      return;
    }
    // Reason lain (no_token, dll)
    console.warn('⚠️ checkAdminStatus gagal:', status.reason);
    return;
  }
  
  if (!status.isAdmin) {
    lockDashboard('Akses admin dicabut');
    return;
  }
  
  if (status.expiresAt) {
    window.__sessionExpiresAt = status.expiresAt;
    window.__sessionSisaMenit = status.sisaMenit;
  }
  
  // ═══════════════════════════════════════════════════════════
  // STEP 2: Notifikasi chat/mail
  // ═══════════════════════════════════════════════════════════
  if (!notificationEnabled) return;
  
  let syncData = null;
  try {
    const token = getMemberToken();
    if (!token) return;
    syncData = await authFetch('getChats', { token: token });
    if (syncData.status === 'rejected' || syncData.status === 'rate_limited') return;
  } catch(e) {
    // Network error saat getChats → skip notifikasi, jangan logout
    console.error('❌ Sync fetch error (non-fatal):', e.message);
    return;
  }
  
  // Chat notifikasi
  try {
    const logs = syncData.logs || [];
    let lastNotified = parseInt(sessionStorage.getItem('umbrella_chat_last_notified') || '0');
    const others = logs.filter(m => m.type !== 'command' && m.uid !== currentAdmin.id);
    let maxTs = 0, newest = null;
    for (const m of others) {
      const t = typeof m.timestamp === 'number' ? m.timestamp : new Date(m.timestamp).getTime();
      if (t > maxTs) { maxTs = t; newest = m; }
    }
    
    if (lastNotified === 0 && maxTs > 0) {
      lastNotified = maxTs;
      sessionStorage.setItem('umbrella_chat_last_notified', maxTs.toString());
    } else if (maxTs > lastNotified && newest) {
      const sender = newest.username || 'Guest';
      const preview = (newest.message || '').substring(0, 50);
      const isChatOpen = window.isChatOpen && window.isChatOpen();
      if (!isWindowFocused) {
        showBrowserNotification(`💬 ${sender}`, preview, 'chat');
        playNotificationSound();
      } else if (!isChatOpen) {
        showToast(`💬 ${sender}: ${preview}`);
      }
      lastNotified = maxTs;
      sessionStorage.setItem('umbrella_chat_last_notified', maxTs.toString());
    }
    if (maxTs > 0) adminPost('markChatRead', { timestamp: maxTs }).catch(() => {});
  } catch(e) { console.error('Chat check:', e); }
  
  // Mail notifikasi
  try {
    const lastMail = parseInt(syncData.lastIncomingMail) || 0;
    let lastNotified = parseInt(sessionStorage.getItem('umbrella_mail_last_notified') || '0');
    
    if (lastNotified === 0 && lastMail > 0) {
      lastNotified = lastMail;
      sessionStorage.setItem('umbrella_mail_last_notified', lastMail.toString());
    } else if (lastMail > lastNotified) {
      let sender = 'Guest', preview = 'Surat baru';
      const cached = sessionStorage.getItem('umbrella_mail_all');
      if (cached) {
        try {
          const mails = JSON.parse(cached);
          const newest = mails.find(m => !m.isFromAdmin && new Date(m.timestamp).getTime() === lastMail);
          if (newest) {
            sender = newest.ign || 'Guest';
            preview = (newest.message || '').substring(0, 50);
          }
        } catch(e) {}
      }
      const isMailTab = document.querySelector('.nav-item.active')?.dataset.nav === 'mailbox';
      if (!isWindowFocused) {
        showBrowserNotification(`📬 ${sender}`, preview, 'mail');
        playNotificationSound();
      } else if (!isMailTab) {
        showToast(`📬 ${sender}: ${preview}`);
      }
      lastNotified = lastMail;
      sessionStorage.setItem('umbrella_mail_last_notified', lastMail.toString());
      if (isMailTab && typeof window.refreshMailbox === 'function') window.refreshMailbox();
    }
    if (lastMail > 0) adminPost('markMailRead', { timestamp: lastMail }).catch(() => {});
  } catch(e) { console.error('Mail check:', e); }
}

// ══════════════════════════════════════════════════════════════════
// INTERVALS
// ══════════════════════════════════════════════════════════════════
function startStandbyPresence() {
  if (!shouldEnableHeartbeat()) return;
  if (standbyInterval) clearInterval(standbyInterval);
  
  if (window.__skipNextStandbyImmediate) {
    window.__skipNextStandbyImmediate = false;
  } else {
    sendStandbyAndUpdateAll();
  }
  
  standbyInterval = setInterval(() => {
    if (currentAdmin) sendStandbyAndUpdateAll();
  }, 60000);
}

function stopStandbyPresence() {
  if (standbyInterval) { clearInterval(standbyInterval); standbyInterval = null; }
}

function startSecretRefreshInterval() {
  if (secretRefreshInterval) clearInterval(secretRefreshInterval);
  secretRefreshInterval = setInterval(async () => {
    if (!currentAdmin) return;
    console.log('⏰ Auto-relogin (55 menit)');
    const result = await relogin();
    
    if (!result.success) {
      // ═══════════════════════════════════════════════════════════
      // FIX: Bedakan reason
      // ═══════════════════════════════════════════════════════════
      if (result.reason === 'auth_unreachable' || result.reason === 'network_error') {
        console.warn('🌐 Auto-relogin: network error, retry next interval');
        return;  // jangan lock, coba lagi 55 menit lagi
      }
      if (result.reason === 'session_expired' || result.reason === 'not_admin' || result.reason === 'invalid') {
        lockDashboard('Sesi berakhir');
      }
    }
  }, SECRET_REFRESH_INTERVAL);
}

// ══════════════════════════════════════════════════════════════════
// FOCUS / BLUR
// ══════════════════════════════════════════════════════════════════
window.addEventListener('blur', function() {
  isWindowFocused = false;
  if (!currentAdmin) return;
  if (shouldEnableHeartbeat()) {
    // Fire-and-forget, jangan lock apapun (background = koneksi mungkin suspend)
    checkAdminStatus('standby').then(status => {
      if (status.reason === 'network_error') {
        console.warn('🌐 Blur check: network error, skip');
        return;
      }
      if (status.valid && !status.isAdmin) {
        lockDashboard('Akses admin dicabut');
      } else if (!status.valid && status.reason === 'session_invalid') {
        lockDashboard('Sesi berakhir');
      }
    }).catch(() => {});
  }
});

window.addEventListener('focus', async function() {
  if (!currentAdmin) return;
  isWindowFocused = true;
  
  const now = Date.now();
  if (now - lastFocusCheckAt < FOCUS_THROTTLE_MS) return;
  lastFocusCheckAt = now;
  
  const status = await checkAdminStatus('active');
  
  // ═══════════════════════════════════════════════════════════
  // FIX: Bedakan reason — network_error jangan lock
  // ═══════════════════════════════════════════════════════════
  if (!status.valid) {
    if (status.reason === 'network_error') {
      console.warn('🌐 Focus check: network error, skip lock');
      return;  // biarkan dashboard hidup, retry di heartbeat berikutnya
    }
    lockDashboard('Sesi berakhir');
    return;
  }
  
  if (!status.isAdmin) {
    lockDashboard('Akses admin dicabut');
    return;
  }
  
  // Re-render tab aktif
  const activeTab = document.querySelector('.nav-item.active')?.dataset.nav;
  if (activeTab === 'kas' && typeof window.loadKasDashboard === 'function') window.loadKasDashboard();
  if (activeTab === 'mailbox' && typeof window.renderMailboxFromCache === 'function') window.renderMailboxFromCache();
  if (activeTab === 'member' && typeof window.loadMemberList === 'function') window.loadMemberList();
});

document.addEventListener('visibilitychange', function() {
  if (document.hidden) {
    // App di-background → jangan fire apa-apa, atau fire standby (fire-and-forget)
    isWindowFocused = false;
    if (currentAdmin && shouldEnableHeartbeat()) {
      checkAdminStatus('standby').catch(() => {});
    }
  } else {
    // App kembali foreground
    isWindowFocused = true;
    
    if (!currentAdmin) return;
    
    const now = Date.now();
    if (now - lastFocusCheckAt < FOCUS_THROTTLE_MS) return;
    lastFocusCheckAt = now;
    
    // Delay 2 detik — beri waktu koneksi Android wake up
    setTimeout(async () => {
      const status = await checkAdminStatus('active');
      
      if (!status.valid) {
        if (status.reason === 'network_error') {
          console.warn('🌐 Visibility resume: network error, skip lock');
          return;
        }
        lockDashboard('Sesi berakhir');
        return;
      }
      
      if (!status.isAdmin) {
        lockDashboard('Akses admin dicabut');
        return;
      }
    }, 2000);
  }
});

// ══════════════════════════════════════════════════════════════════
// SETUP DASHBOARD
// ══════════════════════════════════════════════════════════════════
function setupDashboardAfterLogin() {
  document.getElementById('admin-name-display').innerText = currentAdmin.nama;
  document.getElementById('admin-role-display').innerText = formatRoleDisplay(currentAdmin);
  
  renderBottomNav();
  
  const hasChat = (currentAdmin.role1 === 'leader' || currentAdmin.role1 === 'co-lead');
  if (hasChat) {
    const floatingChat = document.getElementById('floating-chat');
    if (floatingChat) floatingChat.style.display = 'block';
    setTimeout(() => { if (typeof window.initChat === 'function') window.initChat(currentAdmin); }, 300);
    setTimeout(() => { if (typeof window.loadMemberList === 'function') window.loadMemberList(); }, 500);
    setTimeout(() => { if (typeof window.refreshMailbox === 'function') window.refreshMailbox(); }, 750);
  }
  
  const hasKas = (currentAdmin.role1 === 'leader' || currentAdmin.role2 === 'bendahara');
  if (hasKas) {
    setTimeout(() => { if (typeof window.loadKasDashboard === 'function') window.loadKasDashboard(); }, 1000);
  }
  
  if (shouldEnableHeartbeat()) startStandbyPresence();
  if (typeof setupBaseState === 'function') setupBaseState();
  
  getAuthConfig().catch(() => {});
  startSecretRefreshInterval();
}

// ══════════════════════════════════════════════════════════════════
// LOGIN
// ══════════════════════════════════════════════════════════════════
async function doLogin() {
  const passkey = document.getElementById('login-passkey').value.trim();
  if (!passkey) {
    document.getElementById('login-error').innerText = 'Passkey harus diisi!';
    return;
  }
  
  try {
    const res = await fetch(window.GAS_ADMIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'loginAdmin',
        passkey: passkey,
        userAgent: navigator.userAgent
      })
    });
    const data = await res.json();
    
    if (data.status !== 'success') {
      document.getElementById('login-error').innerText = data.message || 'Login gagal!';
      return;
    }
    
    localStorage.setItem('umbrella_safekey', data.safekey);
    localStorage.setItem('umbrella_session_token', data.token);
    if (data.adminInfo.webUid) {
      localStorage.setItem('u_uid', data.adminInfo.webUid);
    }
    
    currentAdmin = {
      id: data.adminInfo.adminUID,
      nama: data.adminInfo.adminName,
      role1: data.adminInfo.role1,
      role2: data.adminInfo.role2,
      webUid: data.adminInfo.webUid
    };
    _adminSecretCode = data.secretCode;
    _secretIssuedAt = Date.now();
    
    sessionStorage.setItem('umbrella_chat_last_notified', String(data.adminInfo.lastChatRead || 0));
    sessionStorage.setItem('umbrella_mail_last_notified', String(data.adminInfo.lastMailRead || 0));
    
    document.getElementById('boot-loading').classList.add('hidden');
    document.getElementById('login-screen').style.display = 'none';
    document.getElementById('dashboard').style.display = 'flex';
    
    if (notificationEnabled && Notification.permission !== 'granted') {
      await Notification.requestPermission();
    }
    
    setupDashboardAfterLogin();
  } catch(err) {
    document.getElementById('login-error').innerText = getFriendlyErrorMessage(err, 'Koneksi gagal!');
  }
}

// ══════════════════════════════════════════════════════════════════
// LOGOUT
// ══════════════════════════════════════════════════════════════════
function logoutWithConfirm() {
  window.showConfirmModal('Yakin ingin keluar dari panel?', () => { logout(); });
}

function logout() {
  if (standbyInterval) { clearInterval(standbyInterval); standbyInterval = null; }
  if (secretRefreshInterval) { clearInterval(secretRefreshInterval); secretRefreshInterval = null; }
  
  const auth = getAuthFromMemory();
  const token = getMemberToken();
  const safekey = getSafekey();
  
  if (auth && safekey) {
    try {
      const payload = JSON.stringify({
        action: 'logout',
        adminUID: auth.adminUID,
        token: token || '',
        safekey: safekey
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon(window.GAS_ADMIN_URL, new Blob([payload], { type: 'text/plain;charset=utf-8' }));
      } else {
        fetch(window.GAS_ADMIN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: payload,
          keepalive: true
        }).catch(() => {});
      }
    } catch(e) {}
  }
  
  Object.keys(sessionStorage).forEach(k => {
    if (k.startsWith('umbrella_')) sessionStorage.removeItem(k);
  });
  
  localStorage.removeItem('umbrella_safekey');
  localStorage.removeItem('umbrella_session_token');
  localStorage.removeItem('u_uid');
  localStorage.removeItem('umbrella_mute_expiry');
  
  currentAdmin = null;
  _adminSecretCode = null;
  _secretIssuedAt = 0;
  
  if (typeof forceCloseAllModals === 'function') forceCloseAllModals();
  cleanupStaleStorage();
  location.reload();
}

// ══════════════════════════════════════════════════════════════════
// CHANGE PASSKEY
// ══════════════════════════════════════════════════════════════════
async function changeMyPasskey() {
  const oldPasskey = document.getElementById('old-passkey').value.trim();
  const newPasskey = document.getElementById('new-passkey').value.trim();
  const confirmPasskey = document.getElementById('confirm-passkey').value.trim();
  
  if (!oldPasskey || !newPasskey) { showToast('Isi semua field', true); return; }
  if (newPasskey !== confirmPasskey) { showToast('Passkey baru tidak cocok', true); return; }
  if (newPasskey.length < 6) { showToast('Passkey minimal 6 karakter', true); return; }
  
  try {
    const res = await adminPost('changeMyPasskey', {
      oldPasskey: oldPasskey,
      newKey: newPasskey,
      token: getMemberToken(),
      userAgent: navigator.userAgent
    });
    const result = await res.json();
    
    if (result.status === 'success') {
      if (result.newSafekey) localStorage.setItem('umbrella_safekey', result.newSafekey);
      if (result.newSecretCode) {
        _adminSecretCode = result.newSecretCode;
        _secretIssuedAt = Date.now();
      }
      showToast('Passkey berhasil diubah! Device lain harus login ulang.');
      setTimeout(() => location.reload(), 1500);
    } else {
      showToast(result.message || 'Gagal', true);
    }
  } catch(e) {
    showToast(getFriendlyErrorMessage(e, 'Gagal koneksi'), true);
  }
}

// ══════════════════════════════════════════════════════════════════
// UTILITY
// ══════════════════════════════════════════════════════════════════
function cleanupStaleStorage() {
  const stale = [
    'umbrella_admin_session', 'umbrella_member_session',
    'u_class', 'u_last_verify', 'u_ign_changed_at',
    'umbrella_last_chat_timestamp', 'umbrella_last_mail_timestamp',
    'umbrella_last_chat_stamp', 'umbrella_mail_last_notified',
    'umbrella_chat_last_notified',
    'umbrella_admin_uid',
    'u_ign'
  ];
  stale.forEach(k => {
    if (localStorage.getItem(k) !== null) localStorage.removeItem(k);
  });
}

function showToast(msg, isError = false) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  if (toastTimeout) { clearTimeout(toastTimeout); toastTimeout = null; }
  toast.innerText = msg;
  toast.style.borderColor = isError ? '#ff4444' : 'var(--color-primary)';
  toast.classList.add('show');
  toastTimeout = setTimeout(() => {
    toast.classList.remove('show');
    toastTimeout = null;
  }, 3000);
}

function escapeHtml(str) {
  if (str === undefined || str === null) return '';
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function escapeJs(str) {
  if (str === undefined || str === null) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function sanitizeHtml(html) {
  if (!html) return '';
  if (typeof DOMPurify === 'undefined') return escapeHtml(html);
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p','br','strong','b','em','i','u','ul','ol','li','h1','h2','h3','h4','h5','h6','a','img','span','div','blockquote','code','pre'],
    ALLOWED_ATTR: ['href','src','alt','title','class'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i
  });
}

function getFriendlyErrorMessage(err, fallback) {
  if (!err) return fallback || 'Terjadi kesalahan';
  const msg = String(err.message || '');
  if (msg.includes('Server sibuk') || msg.includes('Server sedang sibuk')) {
    return '⚠️ Server sedang sibuk. Coba lagi sebentar lagi.';
  }
  if (msg.includes('Timeout') || msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
    return '⚠️ Koneksi lambat. Periksa internet Anda.';
  }
  return fallback || 'Terjadi kesalahan';
}

function formatRoleDisplay(admin) {
  if (!admin) return '-';
  const parts = [];
  if (admin.role1) parts.push(admin.role1.toUpperCase());
  if (admin.role2) parts.push(admin.role2.toUpperCase());
  return parts.join(' + ') || '(no role)';
}

function isNotificationEnabled() { return notificationEnabled; }
function saveNotificationPreference(enabled) {
  notificationEnabled = enabled;
  localStorage.setItem('umbrella_notif_enabled', enabled);
}

async function toggleNotificationSetting() {
  const isChecked = document.getElementById('notif-toggle')?.checked || false;
  if (isChecked && Notification.permission !== 'granted') {
    const granted = await Notification.requestPermission();
    if (granted !== 'granted') {
      document.getElementById('notif-toggle').checked = false;
      saveNotificationPreference(false);
      showToast('Izin ditolak', true);
      return;
    }
  }
  saveNotificationPreference(isChecked);
  notificationEnabled = isChecked;
  showToast(isChecked ? 'Notifikasi aktif' : 'Notifikasi nonaktif');
}

function playNotificationSound() {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.connect(gain); gain.connect(ac.destination);
    osc.frequency.value = 880;
    gain.gain.value = 0.3;
    osc.start();
    gain.gain.exponentialRampToValueAtTime(0.00001, ac.currentTime + 0.5);
    osc.stop(ac.currentTime + 0.5);
    setTimeout(() => ac.close(), 600);
  } catch(e) {}
}

function showBrowserNotification(title, body, type) {
  if (!notificationEnabled) return;
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (isWindowFocused) return;
  
  const n = new Notification(title, { body: body, icon: '/favicon.ico' });
  n.onclick = () => {
    window.focus();
    n.close();
    if (type === 'chat') {
      const widget = document.getElementById('chat-widget');
      if (widget && !widget.classList.contains('show')) {
        if (typeof window.toggleChatWidget === 'function') window.toggleChatWidget();
      }
    } else if (type === 'mail') {
      const tab = document.querySelector('.nav-item[data-nav="mailbox"]');
      if (tab) tab.click();
    }
  };
}

function closeModal() {
  if (typeof closeCurrentView === 'function') closeCurrentView();
  else document.getElementById('modal-overlay').style.display = 'none';
}

window.showConfirmModal = function(pesan, onConfirm, onCancel) {
  const modal = document.getElementById('modal-overlay');
  modal.innerHTML = `
    <div class="modal-content" style="max-width:300px;">
      <button class="modal-close-x" onclick="window.closeModal()">✕</button>
      <h3><i class="fas fa-question-circle"></i> Konfirmasi</h3>
      <p style="margin-bottom:20px;">${escapeHtml(pesan)}</p>
      <div class="modal-buttons">
        <button id="confirm-yes" style="background:var(--color-primary);">Ya</button>
        <button id="confirm-no" style="background:#333;">Batal</button>
      </div>
    </div>`;
  modal.style.display = 'flex';
  if (typeof pushView === 'function') pushView('confirm');
  document.getElementById('confirm-yes').onclick = () => {
    if (typeof closeCurrentView === 'function') closeCurrentView(); else modal.style.display = 'none';
    setTimeout(() => onConfirm && onConfirm(), 150);
  };
  document.getElementById('confirm-no').onclick = () => {
    if (typeof closeCurrentView === 'function') closeCurrentView(); else modal.style.display = 'none';
    setTimeout(() => onCancel && onCancel(), 150);
  };
};

window.requestPasskeyAndConfirm = function(pesan, title) {
  return new Promise(resolve => {
    document.getElementById('reauth-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'reauth-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:20000;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;padding:20px;';
    overlay.innerHTML = `
      <div class="modal-content" style="max-width:400px;position:relative;">
        <button class="modal-close-x" id="reauth-close">✕</button>
        <h3 style="text-align:center;margin-bottom:16px;"><i class="fas fa-shield-alt"></i> ${escapeHtml(title || 'Konfirmasi Passkey')}</h3>
        <p style="margin-bottom:16px;text-align:center;font-size:0.8rem;color:var(--text-muted);">${escapeHtml(pesan)}</p>
        <input type="password" id="reauth-passkey" placeholder="Passkey" autocomplete="off">
        <div id="reauth-error" style="color:#ff8888;text-align:center;min-height:20px;margin-top:8px;"></div>
        <div class="modal-buttons" style="margin-top:16px;">
          <button id="reauth-submit" style="background:var(--color-primary);flex:1;">Konfirmasi</button>
          <button id="reauth-cancel" style="background:#333;flex:1;">Batal</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const cleanup = r => { overlay.remove(); resolve(r); };
    document.getElementById('reauth-submit').onclick = () => {
      const pk = document.getElementById('reauth-passkey')?.value.trim();
      if (!pk) { document.getElementById('reauth-error').innerText = 'Passkey wajib diisi'; return; }
      cleanup(pk);
    };
    document.getElementById('reauth-cancel').onclick = () => cleanup(null);
    document.getElementById('reauth-close').onclick = () => cleanup(null);
    setTimeout(() => document.getElementById('reauth-passkey')?.focus(), 100);
  });
};

function openSettingsModal() {
  document.getElementById('modal-overlay').innerHTML = `
    <div class="modal-content" style="max-width:400px;">
      <button class="modal-close-x" onclick="window.closeModal()">✕</button>
      <h3 style="text-align:center;margin-bottom:20px;"><i class="fas fa-cog"></i> Pengaturan</h3>
      <div class="settings-item">
        <div class="settings-label"><i class="fas fa-bell"></i> Notifikasi</div>
        <label class="toggle-switch">
          <input type="checkbox" id="notif-toggle" ${notificationEnabled ? 'checked' : ''} onchange="toggleNotificationSetting()">
          <span class="toggle-slider"></span>
        </label>
      </div>
      <button onclick="openChangePasskey()" class="settings-btn-action"><i class="fas fa-key"></i> Ganti Passkey</button>
      <button onclick="logoutWithConfirm()" class="settings-btn-logout"><i class="fas fa-sign-out-alt"></i> Keluar</button>
    </div>`;
  document.getElementById('modal-overlay').style.display = 'flex';
  if (typeof pushView === 'function') pushView('settings');
}

function openChangePasskey() {
  document.getElementById('modal-overlay').innerHTML = `
    <div class="modal-content" style="max-width:400px;">
      <button class="modal-close-x" onclick="window.closeModal()">✕</button>
      <h3 style="text-align:center;margin-bottom:20px;"><i class="fas fa-key"></i> Ganti Passkey</h3>
      <input type="password" id="old-passkey" placeholder="Passkey lama">
      <input type="password" id="new-passkey" placeholder="Passkey baru">
      <input type="password" id="confirm-passkey" placeholder="Konfirmasi passkey">
      <div class="modal-buttons" style="margin-top:20px;">
        <button onclick="changeMyPasskey()" style="background:var(--color-primary);flex:1;">Ganti</button>
        <button onclick="closeModal()" style="background:#333;flex:1;">Batal</button>
      </div>
    </div>`;
  document.getElementById('modal-overlay').style.display = 'flex';
  if (typeof pushView === 'function') pushView('change-passkey');
}

function renderBottomNav() {
  const navContainer = document.getElementById('bottom-nav');
  const swipeArea = document.getElementById('tab-swipe-area');
  if (!navContainer || !swipeArea) return;
  
  const tabs = [];
  const r1 = currentAdmin.role1, r2 = currentAdmin.role2;
  if (r1 === 'leader' || r1 === 'co-lead') {
    tabs.push({ id: 'member', icon: 'fa-users', label: 'Member' });
    tabs.push({ id: 'mailbox', icon: 'fa-envelope', label: 'Surat' });
  }
  if (r1 === 'leader' || r2 === 'bendahara') {
    tabs.push({ id: 'kas', icon: 'fa-coins', label: 'Kas' });
  }
  if (r1 === 'leader') {
    tabs.push({ id: 'manage-content', icon: 'fa-edit', label: 'Konten' });
  }
  
  for (let i = 0; i < swipeArea.children.length; i++) {
    const page = swipeArea.children[i];
    if (!tabs.some(t => t.id === page.dataset.tab)) { page.remove(); i--; }
  }
  
  if (tabs.length <= 1) { navContainer.style.display = 'none'; return; }
  navContainer.style.display = 'flex';
  navContainer.innerHTML = tabs.map((t, i) =>
    `<button class="nav-item ${i === 0 ? 'active' : ''}" data-nav="${t.id}"><i class="fas ${t.icon}"></i><span>${t.label}</span></button>`
  ).join('');
  
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.nav;
      const pages = swipeArea.children;
      for (let p of pages) if (p.dataset.tab === tabId) p.scrollIntoView({ behavior: 'smooth', inline: 'start' });
      document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      
      if (tabId === 'manage-content' && typeof window.initContentTab === 'function') window.initContentTab();
      if (tabId === 'kas' && typeof window.loadKasDashboard === 'function') window.loadKasDashboard();
      if (tabId === 'mailbox' && typeof window.refreshMailbox === 'function') window.refreshMailbox();
      if (tabId === 'member' && typeof window.loadMemberList === 'function') window.loadMemberList();
    });
  });
}

// ══════════════════════════════════════════════════════════════════
// EXPOSE
// ══════════════════════════════════════════════════════════════════
window.doLogin = doLogin;
window.logout = logout;
window.logoutWithConfirm = logoutWithConfirm;
window.closeModal = closeModal;
window.showToast = showToast;
window.escapeHtml = escapeHtml;
window.escapeJs = escapeJs;
window.sanitizeHtml = sanitizeHtml;
window.formatRoleDisplay = formatRoleDisplay;
window.toggleNotificationSetting = toggleNotificationSetting;
window.openChangePasskey = openChangePasskey;
window.changeMyPasskey = changeMyPasskey;
window.openSettingsModal = openSettingsModal;
window.requestPasskeyAndConfirm = requestPasskeyAndConfirm;
window.relogin = relogin;
window.checkAdminStatus = checkAdminStatus;
window.stopStandbyPresence = stopStandbyPresence;
window.adminPost = adminPost;
// adminFetch sudah di-assign di atas
// sendPresence sudah di-assign di atas

// ══════════════════════════════════════════════════════════════════
// ENTRY POINT
// ══════════════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', function() {
  const pk = document.getElementById('login-passkey');
  if (pk) pk.addEventListener('keypress', e => {
    if (e.key === 'Enter') { e.preventDefault(); doLogin(); }
  });
});

checkSession();
console.log('✅ admin-core.js');
