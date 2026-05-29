import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { URL } from "node:url";
import { appConfig, isTailscaleIPv4 } from "./env.mjs";
import {
  clearSessionCookie,
  createCookie,
  createSession,
  hashPassword,
  parseCookies,
  readSession,
  sessionCookie,
  verifyPassword,
} from "./auth.mjs";
import { createStore, normalizeStoreMessages, publicAccount, publicUser } from "./store.mjs";
import {
  GMAIL_SEND_SCOPE,
  accountIdForEmail,
  authorizationUrl,
  ensureAccessToken,
  exchangeCode,
  fullMessageView,
  getGmailProfile,
  getGoogleUser,
  getGoogleLoginProfile,
  getMessageFull,
  getMessageMetadata,
  googleConfigured,
  googleDeviceConfigured,
  hasOAuthScope,
  listMessageIds,
  pollDeviceAuthorization,
  messageRecord,
  redirectUri,
  sendGmailMessage,
  startDeviceAuthorization,
} from "./gmail.mjs";
import { hasSmtpAccountForEmail, sendSmtpMessage } from "./smtp.mjs";

const config = appConfig();
const store = await createStore(config);
const deviceFlows = new Map();
const authHandoffs = new Map();

if (!config.host) {
  throw new Error("No Tailscale IPv4 address found. Set HOST in .env or connect Tailscale.");
}
if (!config.allowNonTailscaleBind && !isTailscaleIPv4(config.host)) {
  throw new Error(`Refusing to bind to non-Tailscale host ${config.host}. Set ALLOW_NON_TAILSCALE_BIND=true to override.`);
}

function normalizeIp(address = "") {
  return address.replace(/^::ffff:/, "").replace(/^::1$/, "127.0.0.1");
}

function requestIsAllowed(req) {
  const ip = normalizeIp(req.socket.remoteAddress || "");
  return ip === "127.0.0.1" || ip === config.host || isTailscaleIPv4(ip);
}

function securityHeaders(contentType = "text/html; charset=utf-8") {
  return {
    "Content-Type": contentType,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": [
      "default-src 'self'",
      "img-src 'self' data: https://lh3.googleusercontent.com",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...securityHeaders(), ...headers });
  res.end(body);
}

function sendJson(res, status, body) {
  res.writeHead(status, securityHeaders("application/json; charset=utf-8"));
  res.end(JSON.stringify(body));
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, ...headers });
  res.end();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function readBody(req, maxBytes = 1_000_000) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readForm(req) {
  return new URLSearchParams(await readBody(req));
}

async function readJson(req) {
  const text = await readBody(req);
  return text ? JSON.parse(text) : {};
}

async function isSetupNeeded() {
  const data = await store.read();
  return !data.settings?.adminPasswordHash && !(data.users || []).length;
}

async function currentSession(req) {
  if (await isSetupNeeded()) return null;
  return readSession(store.sessionSecret, req.headers.cookie || "");
}

function publicMailAccount(account) {
  const view = publicAccount(account);
  return {
    ...view,
    sendReady: view.sendReady || hasSmtpAccountForEmail(account.email),
  };
}

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | Mail Hub</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>${body}</body>
</html>`;
}

function authPage({ mode, error = "" }) {
  const isSetup = mode === "setup";
  const passwordForm = isSetup
    ? '<label>New admin password<input name="password" type="password" minlength="10" autocomplete="new-password" required></label><label>Confirm password<input name="confirm" type="password" minlength="10" autocomplete="new-password" required></label><button class="button-secondary full" type="submit">Create Admin Password</button>'
    : '<label>Admin password<input name="password" type="password" autocomplete="current-password" required></label><button class="button-secondary full" type="submit">Sign In With Password</button>';
  return page(isSetup ? "Setup" : "Sign In", `
    <main class="auth-shell">
      <section class="auth-panel simple-login">
        <div class="brand-lockup">
          <span class="brand-mark">MH</span>
          <div>
            <h1>Mail Hub</h1>
            <p>Sign in with Google.</p>
          </div>
        </div>
        ${error ? `<div class="alert danger">${escapeHtml(error)}</div>` : ""}
        <a class="button google-button primary-google" href="/auth/google">Continue with Google</a>
        <details class="password-fallback">
          <summary>Use admin password</summary>
          <form method="post" action="${isSetup ? "/setup" : "/login"}" class="auth-form">
            ${passwordForm}
          </form>
        </details>
        <p class="fine-print"><a href="/google-setup">Google setup</a></p>
      </section>
    </main>`);
}

function dashboardPage() {
  return page("Unified Inbox", `
    <div class="app-shell">
      <aside class="sidebar">
        <div class="brand-lockup compact">
          <span class="brand-mark">MH</span>
          <div>
            <h1>Mail Hub</h1>
            <p>Tailscale-only Gmail reader</p>
          </div>
        </div>
        <button id="connectGoogle" class="button full">Connect Gmail</button>
        <button id="composeEmail" class="button-secondary full">Compose</button>
        <button id="syncAll" class="button-secondary full">Sync All</button>
        <div class="side-section">
          <h2>Accounts</h2>
          <div id="accountList" class="account-list"></div>
        </div>
        <div class="side-section">
          <h2>Access</h2>
          <p class="fine-print">Bound to ${escapeHtml(config.host)}. Remote access should go through your tailnet.</p>
          <a class="logout-link" href="/logout">Sign out</a>
        </div>
      </aside>
      <main class="workspace">
        <header class="topbar">
          <div>
            <p class="eyebrow">Unified Inbox</p>
            <h1>All connected Gmail accounts</h1>
          </div>
          <div id="configStatus" class="status-pill">Loading</div>
        </header>
        <section class="toolbar">
          <input id="searchInput" type="search" placeholder="Search sender, subject, snippet">
          <div id="accountFilter" class="inbox-picker">
            <button id="accountPickerButton" class="inbox-picker-button" type="button" aria-haspopup="true" aria-expanded="false"><span>All inboxes</span></button>
            <div id="accountPickerPanel" class="inbox-picker-panel" hidden></div>
          </div>
          <div id="mailboxTabs" class="mailbox-tabs" role="tablist" aria-label="Mailbox">
            <button type="button" data-mailbox="inbox" class="is-selected">Inbox</button>
            <button type="button" data-mailbox="sent">Outbox</button>
            <button type="button" data-mailbox="all">All</button>
          </div>
          <label class="checkline"><input id="unreadOnly" type="checkbox"> Unread only</label>
          <button id="refreshMessages" class="button-secondary">Refresh</button>
        </section>
        <section class="split-view">
          <div class="message-list" id="messageList"></div>
          <article class="reader" id="reader">
            <div class="empty">Select a message.</div>
          </article>
        </section>
      </main>
    </div>
    <script src="/assets/app.js"></script>`);
}

function oauthState(flow = "connect_gmail") {
  const payload = Buffer.from(JSON.stringify({
    iat: Date.now(),
    nonce: crypto.randomBytes(16).toString("base64url"),
    flow,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", store.sessionSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function readOAuthState(state) {
  const [payload, sig] = String(state || "").split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", store.sessionSecret).update(payload).digest("base64url");
  if (sig !== expected) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (Date.now() - Number(parsed.iat || 0) >= 10 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function googleOAuthConfig() {
  const data = await store.read();
  const saved = data.settings?.googleOAuth || {};
  return {
    ...config,
    googleClientId: saved.clientId || config.googleClientId,
    googleClientSecret: saved.clientSecret || config.googleClientSecret,
    googleRedirectUri: saved.redirectUri || config.googleRedirectUri || `${config.baseUrl}/auth/google/callback`,
    googleDeviceClientId: saved.deviceClientId || config.googleDeviceClientId,
    googleDeviceClientSecret: saved.deviceClientSecret || config.googleDeviceClientSecret,
  };
}

async function googleSetupError() {
  const googleConfig = await googleOAuthConfig();
  const missing = [];
  if (!googleConfig.googleClientId) missing.push("Google Client ID");
  if (!googleConfig.googleClientSecret) missing.push("Google Client Secret");
  if (!googleConfig.googleRedirectUri) missing.push("Google Redirect URI");
  if (!missing.length) return "";
  return "Google sign-in needs one-time setup.";
}

async function googleSetupPage({ error = "" } = {}) {
  const googleConfig = await googleOAuthConfig();
  const hasSecret = Boolean(googleConfig.googleClientSecret);
  return page("Google Setup", `
    <main class="auth-shell">
      <section class="auth-panel simple-login">
        <div class="brand-lockup">
          <span class="brand-mark">MH</span>
          <div>
            <h1>Google Setup</h1>
            <p>Save your Google sign-in app once.</p>
          </div>
        </div>
        ${error ? `<div class="alert danger">${escapeHtml(error)}</div>` : ""}
        <form method="post" action="/google-setup" class="auth-form">
          <label>Client ID<input name="clientId" value="${escapeHtml(googleConfig.googleClientId)}" autocomplete="off" required></label>
          <label>Client Secret<input name="clientSecret" type="password" placeholder="${hasSecret ? "Saved - leave blank to keep" : "Required"}" autocomplete="off" ${hasSecret ? "" : "required"}></label>
          <label>Redirect URI<input name="redirectUri" value="${escapeHtml(redirectUri(googleConfig))}" autocomplete="off" required></label>
          <button class="button full" type="submit">Save and Continue</button>
        </form>
        <p class="fine-print">Use this redirect URI in Google Cloud: ${escapeHtml(redirectUri(googleConfig))}</p>
      </section>
    </main>`);
}

function googleErrorPage(message, backHref = "/login") {
  return page("Google Sign-In Error", `<main class="auth-shell"><section class="auth-panel simple-login"><div class="alert danger">${escapeHtml(message)}</div><a class="button full" href="${escapeHtml(backHref)}">Back</a></section></main>`);
}

function authCookiesForUser(user) {
  return [
    sessionCookie(createSession(store.sessionSecret, user), config.cookieSecure),
    createCookie("oauth_state", "", { maxAge: 0, secure: config.cookieSecure, sameSite: "Lax" }),
  ];
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function userIdForEmail(email) {
  return `user_${crypto.createHash("sha256").update(normalizeEmail(email)).digest("hex").slice(0, 16)}`;
}

function hostFromHeader(req) {
  return String(req.headers.host || "").split(":")[0];
}

function isLoopbackHost(host) {
  return ["localhost", "127.0.0.1"].includes(String(host || "").toLowerCase());
}

function oauthCallbackHost(googleConfig) {
  return new URL(redirectUri(googleConfig)).hostname;
}

async function upsertGoogleUser(profile) {
  const email = normalizeEmail(profile.email);
  if (!email) throw new Error("Google did not return an email address.");
  if (!profile.emailVerified) throw new Error("Google email is not verified. Use a verified Google account email.");
  if (!profile.googleId) throw new Error("Google did not return a profile ID.");

  let savedUser = null;
  await store.mutate((data) => {
    data.users ||= [];
    const byEmail = data.users.find((user) => normalizeEmail(user.email) === email);
    const byGoogleId = data.users.find((user) => user.google_id === profile.googleId);
    if (byEmail && byGoogleId && byEmail.id !== byGoogleId.id) {
      throw new Error("This Google account is already linked to another user.");
    }
    if (byGoogleId && normalizeEmail(byGoogleId.email) && normalizeEmail(byGoogleId.email) !== email) {
      throw new Error("This Google account is linked to a different email address.");
    }

    const existing = byEmail || byGoogleId;
    const now = new Date().toISOString();
    if (existing) {
      existing.name = profile.name || existing.name || email;
      existing.email = email;
      existing.google_id = profile.googleId;
      existing.avatar_url = profile.picture || existing.avatar_url || "";
      existing.auth_provider = existing.auth_provider === "password" ? "google" : (existing.auth_provider || "google");
      existing.role ||= "staff";
      existing.status ||= "active";
      existing.updated_at = now;
      savedUser = existing;
      return;
    }

    const user = {
      id: userIdForEmail(email),
      name: profile.name || email,
      email,
      google_id: profile.googleId,
      avatar_url: profile.picture || "",
      auth_provider: "google",
      role: data.users.length === 0 ? "admin" : "staff",
      status: "active",
      created_at: now,
      updated_at: now,
    };
    data.users.push(user);
    savedUser = user;
  });

  if (!savedUser || savedUser.status !== "active") {
    throw new Error("This user account is not active.");
  }
  return publicUser(savedUser);
}

async function syncOneAccount(account) {
  const googleConfig = await googleOAuthConfig();
  let activeAccount = await ensureAccessToken(googleConfig, account);
  const recentIds = await listMessageIds(activeAccount.accessToken, config.syncMaxResults);
  const sentIds = await listMessageIds(activeAccount.accessToken, config.syncMaxResults, "newer_than:180d", ["SENT"]);
  const ids = [...new Map([...recentIds, ...sentIds].map((item) => [item.id, item])).values()];
  const records = [];
  for (const item of ids) {
    const metadata = await getMessageMetadata(activeAccount.accessToken, item.id);
    records.push(messageRecord(activeAccount.id, metadata));
  }

  activeAccount = {
    ...activeAccount,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
    messageCount: records.length,
  };

  await store.mutate((data) => {
    const existingIndex = data.accounts.findIndex((entry) => entry.id === activeAccount.id);
    if (existingIndex !== -1) data.accounts[existingIndex] = activeAccount;
    data.messages[activeAccount.id] ||= {};
    for (const record of records) data.messages[activeAccount.id][record.id] = record;
    data.syncLog = [
      { at: new Date().toISOString(), accountId: activeAccount.id, email: activeAccount.email, count: records.length, ok: true },
      ...(data.syncLog || []),
    ].slice(0, 100);
  });

  return { account: publicMailAccount(activeAccount), count: records.length };
}

async function syncAccounts(accountId = "") {
  const data = await store.read();
  const accounts = accountId ? data.accounts.filter((account) => account.id === accountId) : data.accounts;
  const results = [];

  for (const account of accounts) {
    try {
      results.push(await syncOneAccount(account));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await store.mutate((current) => {
        const found = current.accounts.find((entry) => entry.id === account.id);
        if (found) found.lastError = message;
        current.syncLog = [
          { at: new Date().toISOString(), accountId: account.id, email: account.email, error: message, ok: false },
          ...(current.syncLog || []),
        ].slice(0, 100);
      });
      results.push({ account: publicMailAccount(account), error: message });
    }
  }

  return results;
}

function labelSet(message) {
  return new Set((message.labelIds || []).map((label) => String(label).toUpperCase()));
}

function messageMatchesMailbox(message, mailbox) {
  const labels = labelSet(message);
  if (mailbox === "all") return true;
  if (mailbox === "sent" || mailbox === "outbox") return labels.has("SENT");
  return labels.has("INBOX");
}

function fallbackSentRecord(account, sent, body) {
  return {
    id: sent.id,
    accountId: account.id,
    threadId: sent.threadId || "",
    subject: String(body.subject || "(no subject)").trim() || "(no subject)",
    from: account.email,
    to: String(body.to || "").trim(),
    cc: String(body.cc || "").trim(),
    dateHeader: new Date().toUTCString(),
    internalDate: Date.now(),
    snippet: String(body.bodyText || "").replace(/\s+/g, " ").trim().slice(0, 180),
    labelIds: ["SENT"],
    unread: false,
    syncedAt: new Date().toISOString(),
  };
}

async function saveActiveAccountIfChanged(account, activeAccount) {
  if (activeAccount.accessToken === account.accessToken && activeAccount.expiresAt === account.expiresAt) return;
  await store.mutate((current) => {
    const index = current.accounts.findIndex((entry) => entry.id === account.id);
    if (index !== -1) current.accounts[index] = activeAccount;
  });
}

async function upsertOAuthAccount(token) {
  const [profile, user] = await Promise.all([
    getGmailProfile(token.accessToken),
    getGoogleUser(token.accessToken).catch(() => ({})),
  ]);
  const email = profile.emailAddress || user.email;
  if (!email) throw new Error("Google did not return an email address.");
  const id = accountIdForEmail(email);
  let savedAccount = null;
  await store.mutate((data) => {
    const existing = data.accounts.find((account) => account.id === id);
    const account = {
      id,
      email,
      name: user.name || existing?.name || email,
      picture: user.picture || existing?.picture || "",
      accessToken: token.accessToken,
      refreshToken: token.refreshToken || existing?.refreshToken || "",
      expiresAt: token.expiresAt,
      scope: token.scope,
      oauthClientId: token.clientId || existing?.oauthClientId || config.googleClientId || config.googleDeviceClientId || "",
      connectedAt: existing?.connectedAt || new Date().toISOString(),
      lastSyncAt: existing?.lastSyncAt || null,
      lastError: null,
      messageCount: existing?.messageCount || 0,
    };
    if (existing) {
      Object.assign(existing, account);
      savedAccount = existing;
    } else {
      data.accounts.push(account);
      savedAccount = account;
    }
  });
  return publicAccount(savedAccount);
}

async function requireSession(req, res) {
  if (await isSetupNeeded()) {
    redirect(res, "/setup");
    return null;
  }
  const session = await currentSession(req);
  if (!session) {
    redirect(res, "/login");
    return null;
  }
  return session;
}

async function handleApi(req, res, url) {
  const session = await currentSession(req);
  if (!session) return sendJson(res, 401, { error: "Unauthorized." });

  if (req.method === "GET" && url.pathname === "/api/config") {
    const data = await store.read();
    const googleConfig = await googleOAuthConfig();
    return sendJson(res, 200, {
      googleConfigured: googleConfigured(googleConfig),
      googleDeviceConfigured: googleDeviceConfigured(googleConfig),
      redirectUri: redirectUri(googleConfig),
      baseUrl: config.baseUrl,
      host: config.host,
      accountCount: data.accounts.length,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/device/start") {
    const googleConfig = await googleOAuthConfig();
    if (!googleDeviceConfigured(googleConfig)) {
      return sendJson(res, 400, { error: "Set device OAuth credentials in Google OAuth setup first." });
    }
    const device = await startDeviceAuthorization(googleConfig);
    const id = `dev_${crypto.randomBytes(12).toString("hex")}`;
    deviceFlows.set(id, {
      deviceCode: device.deviceCode,
      expiresAt: Date.now() + device.expiresIn * 1000,
      interval: Math.max(1, device.interval || 5),
      lastPollAt: 0,
    });
    return sendJson(res, 200, {
      ok: true,
      id,
      userCode: device.userCode,
      verificationUrl: device.verificationUrl,
      verificationUrlComplete: device.verificationUrlComplete,
      expiresIn: device.expiresIn,
      interval: device.interval,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/device/poll") {
    const body = await readJson(req);
    const id = String(body.id || "");
    const flow = deviceFlows.get(id);
    if (!flow) return sendJson(res, 404, { error: "Connection flow not found." });
    if (Date.now() > flow.expiresAt) {
      deviceFlows.delete(id);
      return sendJson(res, 410, { error: "Connection code expired. Start again." });
    }

    const minimumDelay = Math.max(1000, flow.interval * 1000 - 500);
    if (flow.lastPollAt && Date.now() - flow.lastPollAt < minimumDelay) {
      return sendJson(res, 200, { ok: true, pending: true, interval: flow.interval });
    }
    flow.lastPollAt = Date.now();

    const result = await pollDeviceAuthorization(await googleOAuthConfig(), flow.deviceCode);
    if (result.pending) {
      if (result.error === "slow_down") flow.interval += 5;
      if (result.error === "expired_token") {
        deviceFlows.delete(id);
        return sendJson(res, 410, { error: "Connection code expired. Start again." });
      }
      if (result.error === "access_denied") {
        deviceFlows.delete(id);
        return sendJson(res, 403, { error: "Google account connection was denied." });
      }
      return sendJson(res, 200, { ok: true, pending: true, error: result.error, interval: flow.interval });
    }

    const account = await upsertOAuthAccount(result);
    deviceFlows.delete(id);
    return sendJson(res, 200, { ok: true, connected: true, account });
  }

  if (req.method === "GET" && url.pathname === "/api/accounts") {
    const data = await store.read();
    return sendJson(res, 200, { accounts: data.accounts.map(publicMailAccount) });
  }

  if (req.method === "POST" && url.pathname === "/api/accounts/remove") {
    const body = await readJson(req);
    await store.mutate((data) => {
      data.accounts = data.accounts.filter((account) => account.id !== body.id);
      delete data.messages[body.id];
    });
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/sync") {
    const body = await readJson(req);
    return sendJson(res, 200, { ok: true, results: await syncAccounts(String(body.accountId || "")) });
  }

  if (req.method === "POST" && url.pathname === "/api/send") {
    const body = await readJson(req);
    const accountId = String(body.accountId || "").trim();
    const to = String(body.to || "").trim();
    const subject = String(body.subject || "").trim();
    const bodyText = String(body.bodyText || "");
    if (!accountId) return sendJson(res, 422, { error: "Choose a sending account." });
    if (!to) return sendJson(res, 422, { error: "At least one recipient is required." });
    if (!bodyText.trim() && !subject) return sendJson(res, 422, { error: "Add a subject or message body before sending." });

    const data = await store.read();
    const account = data.accounts.find((entry) => entry.id === accountId);
    if (!account) return sendJson(res, 404, { error: "Sending account not found." });
    const canSendViaGmail = hasOAuthScope(account.scope, GMAIL_SEND_SCOPE);
    const canSendViaSmtp = hasSmtpAccountForEmail(account.email);
    if (!canSendViaGmail && !canSendViaSmtp) {
      return sendJson(res, 403, { error: `No sending method is configured for ${account.email}.` });
    }

    let activeAccount = account;
    let sent;
    let sentVia = "smtp";
    if (canSendViaGmail) {
      activeAccount = await ensureAccessToken(await googleOAuthConfig(), account);
      await saveActiveAccountIfChanged(account, activeAccount);
      sent = await sendGmailMessage(activeAccount.accessToken, {
        fromName: activeAccount.name || activeAccount.email,
        fromEmail: activeAccount.email,
        to,
        cc: body.cc || "",
        bcc: body.bcc || "",
        subject,
        bodyText,
        inReplyTo: body.inReplyTo || "",
        references: body.references || "",
      });
      sentVia = "gmail";
    } else {
      sent = await sendSmtpMessage({
        fromName: activeAccount.name || activeAccount.email,
        fromEmail: activeAccount.email,
        to,
        cc: body.cc || "",
        bcc: body.bcc || "",
        subject,
        bodyText,
        inReplyTo: body.inReplyTo || "",
        references: body.references || "",
      });
    }

    let record = fallbackSentRecord(activeAccount, sent, { ...body, to, subject, bodyText });
    if (sentVia === "gmail") {
      try {
        const metadata = await getMessageMetadata(activeAccount.accessToken, sent.id);
        record = messageRecord(activeAccount.id, metadata);
      } catch {
        // Keep the locally sent record even if Gmail metadata is briefly unavailable.
      }
    }

    await store.mutate((current) => {
      const found = current.accounts.find((entry) => entry.id === activeAccount.id);
      current.messages[activeAccount.id] ||= {};
      current.messages[activeAccount.id][record.id] = record;
      if (found) {
        found.lastError = null;
        found.messageCount = Object.keys(current.messages[activeAccount.id] || {}).length;
      }
      current.syncLog = [
        { at: new Date().toISOString(), accountId: activeAccount.id, email: activeAccount.email, sentId: record.id, sentVia, ok: true },
        ...(current.syncLog || []),
      ].slice(0, 100);
    });

    return sendJson(res, 200, { ok: true, message: { ...record, account: publicMailAccount(activeAccount) } });
  }

  if (req.method === "GET" && url.pathname === "/api/messages") {
    const data = await store.read();
    const accountsById = new Map(data.accounts.map((account) => [account.id, publicMailAccount(account)]));
    const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
    const mailbox = String(url.searchParams.get("mailbox") || "inbox").trim().toLowerCase();
    const accountIds = url.searchParams.getAll("accountId").map((id) => String(id || "").trim()).filter(Boolean);
    const allowedAccountIds = new Set(accountIds);
    const unreadOnly = url.searchParams.get("unread") === "1";
    const messages = normalizeStoreMessages(data)
      .filter((message) => messageMatchesMailbox(message, mailbox))
      .filter((message) => !allowedAccountIds.size || allowedAccountIds.has(message.accountId))
      .filter((message) => !unreadOnly || message.unread)
      .filter((message) => {
        if (!q) return true;
        return [message.subject, message.from, message.to, message.snippet, accountsById.get(message.accountId)?.email]
          .some((value) => String(value || "").toLowerCase().includes(q));
      })
      .slice(0, 500)
      .map((message) => ({ ...message, account: accountsById.get(message.accountId) || null }));
    return sendJson(res, 200, { messages });
  }

  if (req.method === "GET" && url.pathname === "/api/message") {
    const accountId = String(url.searchParams.get("accountId") || "");
    const id = String(url.searchParams.get("id") || "");
    const data = await store.read();
    const account = data.accounts.find((entry) => entry.id === accountId);
    if (!account || !id) return sendJson(res, 404, { error: "Message not found." });
    const activeAccount = await ensureAccessToken(await googleOAuthConfig(), account);
    await saveActiveAccountIfChanged(account, activeAccount);
    const full = await getMessageFull(activeAccount.accessToken, id);
    return sendJson(res, 200, { message: fullMessageView(accountId, full), account: publicMailAccount(activeAccount) });
  }

  return sendJson(res, 404, { error: "Not found." });
}

async function handleOAuthCallback(req, res, url) {
  const cookies = parseCookies(req.headers.cookie || "");
  const state = url.searchParams.get("state") || "";
  const parsedState = readOAuthState(state);
  const backHref = parsedState?.flow === "connect_gmail" ? "/" : "/login";

  if (url.searchParams.get("error")) {
    const error = url.searchParams.get("error") === "access_denied"
      ? "Google sign-in was cancelled or denied."
      : `Google returned an OAuth error: ${url.searchParams.get("error")}`;
    return send(res, 400, googleErrorPage(error, backHref));
  }

  if (!state || state !== cookies.oauth_state || !parsedState) {
    return send(res, 400, googleErrorPage("Invalid or expired Google OAuth state.", backHref));
  }

  const setupError = await googleSetupError();
  if (setupError) {
    return send(res, 400, googleErrorPage(setupError, backHref));
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return send(res, 400, googleErrorPage("Google did not return an authorization code.", backHref));
  }

  try {
    const googleConfig = await googleOAuthConfig();
    const token = await exchangeCode(googleConfig, code);
    if (parsedState.flow === "login") {
      const profile = await getGoogleLoginProfile(token.accessToken);
      const user = await upsertGoogleUser(profile);
      await upsertOAuthAccount(token);
      return redirect(res, "/", { "Set-Cookie": authCookiesForUser(user) });
    }

    const session = await currentSession(req);
    if (!session) {
      return send(res, 401, googleErrorPage("Sign in before connecting a Gmail inbox.", "/login"));
    }
    await upsertOAuthAccount(token);
    return redirect(res, "/", { "Set-Cookie": createCookie("oauth_state", "", { maxAge: 0, secure: config.cookieSecure, sameSite: "Lax" }) });
  } catch (error) {
    return send(res, 500, googleErrorPage(error instanceof Error ? error.message : String(error), backHref));
  }
}

async function handleRequest(req, res) {
  if (!requestIsAllowed(req)) {
    return sendJson(res, 403, { error: "Only loopback and Tailscale clients are allowed." });
  }

  const url = new URL(req.url || "/", config.baseUrl);
  try {
    if (url.pathname.startsWith("/assets/")) {
      const filename = url.pathname.endsWith("app.js") ? "app.js" : url.pathname.endsWith("app.css") ? "app.css" : "";
      if (!filename) return send(res, 404, "Not found.");
      const content = await fs.readFile(path.join(config.rootDir, "public", filename), "utf8");
      return send(res, 200, content, { "Content-Type": filename.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8" });
    }

    if (url.pathname === "/health") return sendJson(res, 200, { ok: true, host: config.host });

    if (url.pathname === "/setup") {
      if (!(await isSetupNeeded())) return redirect(res, "/login");
      if (req.method === "GET") return send(res, 200, authPage({ mode: "setup" }));
      if (req.method === "POST") {
        const form = await readForm(req);
        const password = String(form.get("password") || "");
        const confirm = String(form.get("confirm") || "");
        if (password.length < 10 || password !== confirm) {
          return send(res, 422, authPage({ mode: "setup", error: "Password must be at least 10 characters and both fields must match." }));
        }
        const adminPasswordHash = await hashPassword(password);
        await store.mutate((data) => {
          data.settings.adminPasswordHash = adminPasswordHash;
          data.settings.createdAt = new Date().toISOString();
        });
        return redirect(res, "/login");
      }
    }

    if (url.pathname === "/google-setup") {
      const setupNeeded = await isSetupNeeded();
      const session = await currentSession(req);
      const needsGoogleSetup = Boolean(await googleSetupError());
      if (!setupNeeded && !session && !needsGoogleSetup) return redirect(res, "/login");
      if (req.method === "GET") return send(res, 200, await googleSetupPage());
      if (req.method === "POST") {
        const existing = await googleOAuthConfig();
        const form = await readForm(req);
        const clientId = String(form.get("clientId") || "").trim();
        const clientSecret = String(form.get("clientSecret") || "").trim() || existing.googleClientSecret;
        const redirectUriValue = String(form.get("redirectUri") || "").trim() || redirectUri(existing);
        if (!clientId || !clientSecret || !redirectUriValue) {
          return send(res, 422, await googleSetupPage({ error: "Client ID, client secret, and redirect URI are required." }));
        }
        let parsedRedirect;
        try {
          parsedRedirect = new URL(redirectUriValue);
        } catch {
          return send(res, 422, await googleSetupPage({ error: "Redirect URI must be a valid URL." }));
        }
        if (parsedRedirect.pathname !== "/auth/google/callback") {
          return send(res, 422, await googleSetupPage({ error: "Redirect URI path must be /auth/google/callback." }));
        }
        await store.mutate((data) => {
          data.settings ||= {};
          data.settings.googleOAuth = {
            ...(data.settings.googleOAuth || {}),
            clientId,
            clientSecret,
            redirectUri: redirectUriValue.replace(/\/+$/, ""),
            updatedAt: new Date().toISOString(),
          };
        });
        return redirect(res, setupNeeded ? "/auth/google" : "/");
      }
    }

    if (url.pathname === "/login") {
      if (await isSetupNeeded()) return redirect(res, "/setup");
      if (req.method === "GET") return send(res, 200, authPage({ mode: "login" }));
      if (req.method === "POST") {
        const form = await readForm(req);
        const password = String(form.get("password") || "");
        const data = await store.read();
        if (!(await verifyPassword(password, data.settings.adminPasswordHash))) {
          return send(res, 401, authPage({ mode: "login", error: "Invalid password." }));
        }
        return redirect(res, "/", { "Set-Cookie": sessionCookie(createSession(store.sessionSecret, { id: "local_admin", name: "Admin", role: "admin", auth_provider: "password" }), config.cookieSecure) });
      }
    }

    if (url.pathname === "/logout") {
      return redirect(res, "/login", { "Set-Cookie": clearSessionCookie(config.cookieSecure) });
    }

    if (url.pathname === "/auth/google") {
      const setupError = await googleSetupError();
      if (setupError) return redirect(res, "/google-setup");
      const googleConfig = await googleOAuthConfig();
      const callbackHost = oauthCallbackHost(googleConfig);
      const requestHost = hostFromHeader(req);
      if (isLoopbackHost(callbackHost) && !isLoopbackHost(requestHost)) {
        return redirect(res, `http://localhost:${config.port}/auth/google`);
      }
      const state = oauthState("login");
      return redirect(res, authorizationUrl(googleConfig, state), {
        "Set-Cookie": createCookie("oauth_state", state, { maxAge: 600, secure: config.cookieSecure, sameSite: "Lax" }),
      });
    }

    if (url.pathname === "/auth/google/start") {
      const setupError = await googleSetupError();
      const googleConfig = await googleOAuthConfig();
      if (setupError) {
        return send(res, 400, page("Google Setup Needed", `<main class="auth-shell"><section class="auth-panel"><div class="alert danger">${escapeHtml(setupError)}</div><p class="fine-print">Redirect URI: ${escapeHtml(redirectUri(googleConfig))}</p><a class="button" href="/">Back</a></section></main>`));
      }

      let session = await currentSession(req);
      const handoff = url.searchParams.get("handoff") || "";
      if (!session && handoff) {
        const saved = authHandoffs.get(handoff);
        authHandoffs.delete(handoff);
        if (saved && saved.expiresAt > Date.now()) session = saved.session;
      }
      if (!session) return redirect(res, "/login");

      const callbackHost = oauthCallbackHost(googleConfig);
      const requestHost = hostFromHeader(req);
      if (isLoopbackHost(callbackHost) && !isLoopbackHost(requestHost)) {
        const token = crypto.randomBytes(18).toString("base64url");
        authHandoffs.set(token, { session, expiresAt: Date.now() + 60_000 });
        return redirect(res, `http://localhost:${config.port}/auth/google/start?handoff=${token}`);
      }

      const state = oauthState("connect_gmail");
      const cookies = [createCookie("oauth_state", state, { maxAge: 600, secure: config.cookieSecure, sameSite: "Lax" })];
      if (handoff) cookies.unshift(sessionCookie(createSession(store.sessionSecret, session), config.cookieSecure));
      return redirect(res, authorizationUrl(googleConfig, state), { "Set-Cookie": cookies });
    }

    if (url.pathname === "/auth/google/callback") {
      return handleOAuthCallback(req, res, url);
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(req, res, url);
    }

    const session = await requireSession(req, res);
    if (!session) return;
    return send(res, 200, dashboardPage());
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { error: error instanceof Error ? error.message : "Internal server error." });
  }
}

async function createAppServer() {
  return config.tlsCertPath && config.tlsKeyPath
    ? https.createServer({
        cert: await fs.readFile(config.tlsCertPath),
        key: await fs.readFile(config.tlsKeyPath),
      }, handleRequest)
    : http.createServer(handleRequest);
}

const server = await createAppServer();
server.listen(config.port, config.host, () => {
  console.log(`Mail Hub listening on ${config.baseUrl}`);
});

if (config.host !== "127.0.0.1") {
  const loopbackServer = await createAppServer();
  loopbackServer.listen(config.port, "127.0.0.1", () => {
    console.log(`Mail Hub listening on http://localhost:${config.port}`);
  });
}

console.log(`Google OAuth redirect URI: ${redirectUri(await googleOAuthConfig())}`);
