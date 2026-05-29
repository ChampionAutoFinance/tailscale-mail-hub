import crypto from "node:crypto";

const LOGIN_OAUTH_SCOPES = ["openid", "email", "profile"];
export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const GMAIL_OAUTH_SCOPES = [...LOGIN_OAUTH_SCOPES, GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE];

function jsonHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
}

function jsonWriteHeaders(token) {
  return {
    ...jsonHeaders(token),
    "content-type": "application/json",
  };
}

export function hasOAuthScope(scopeValue, scope) {
  return String(scopeValue || "").split(/\s+/).includes(scope);
}

async function readJsonResponse(response, label) {
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`${label} returned non-JSON ${response.status}: ${text.slice(0, 180)}`);
    }
  }
  if (!response.ok) {
    throw new Error(`${label} failed with ${response.status}: ${data.error_description || data.error?.message || data.error || response.statusText}`);
  }
  return data;
}

export function googleConfigured(config) {
  return Boolean(config.googleClientId && config.googleClientSecret && config.googleRedirectUri);
}

export function googleDeviceConfigured(config) {
  return Boolean(config.googleDeviceClientId && config.googleDeviceClientSecret);
}

function deviceClientId(config) {
  return config.googleDeviceClientId;
}

export function redirectUri(config) {
  return config.googleRedirectUri || `${config.baseUrl}/auth/google/callback`;
}

function buildAuthorizationUrl(config, state, scopes, { accessType = "", prompt = "" } = {}) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", config.googleClientId);
  url.searchParams.set("redirect_uri", redirectUri(config));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  if (accessType) url.searchParams.set("access_type", accessType);
  if (prompt) url.searchParams.set("prompt", prompt);
  return url.toString();
}

export function loginAuthorizationUrl(config, state) {
  return buildAuthorizationUrl(config, state, LOGIN_OAUTH_SCOPES, { prompt: "select_account" });
}

export function authorizationUrl(config, state) {
  return buildAuthorizationUrl(config, state, GMAIL_OAUTH_SCOPES, { accessType: "offline", prompt: "consent" });
}

export async function exchangeCode(config, code) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: redirectUri(config),
      grant_type: "authorization_code",
    }),
  });
  const token = await readJsonResponse(response, "OAuth token exchange");
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    scope: token.scope,
    tokenType: token.token_type,
    clientId: config.googleClientId,
    expiresAt: Date.now() + Number(token.expires_in || 3600) * 1000,
  };
}

export async function startDeviceAuthorization(config) {
  const response = await fetch("https://oauth2.googleapis.com/device/code", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: deviceClientId(config),
      scope: GMAIL_OAUTH_SCOPES.join(" "),
    }),
  });
  const data = await readJsonResponse(response, "Device authorization start");
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: data.verification_url,
    verificationUrlComplete: data.verification_url_complete || data.verification_uri_complete || "",
    expiresIn: Number(data.expires_in || 900),
    interval: Number(data.interval || 5),
  };
}

export async function pollDeviceAuthorization(config, deviceCode) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: deviceClientId(config),
      client_secret: config.googleDeviceClientSecret,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Device authorization returned non-JSON ${response.status}: ${text.slice(0, 180)}`);
    }
  }
  if (!response.ok) {
    const code = data.error || response.statusText;
    if (["authorization_pending", "slow_down", "expired_token", "access_denied"].includes(code)) {
      return { pending: true, error: code };
    }
    throw new Error(`Device authorization failed with ${response.status}: ${data.error_description || code}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    scope: data.scope,
    tokenType: data.token_type,
    clientId: deviceClientId(config),
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
}

export async function refreshToken(config, account) {
  const clientId = account.oauthClientId || config.googleClientId || deviceClientId(config);
  const body = new URLSearchParams({
    client_id: clientId,
    refresh_token: account.refreshToken,
    grant_type: "refresh_token",
  });
  if (config.googleClientSecret && clientId === config.googleClientId) {
    body.set("client_secret", config.googleClientSecret);
  }
  if (config.googleDeviceClientSecret && clientId === config.googleDeviceClientId) {
    body.set("client_secret", config.googleDeviceClientSecret);
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const token = await readJsonResponse(response, `Refresh token for ${account.email}`);
  return {
    ...account,
    accessToken: token.access_token,
    expiresAt: Date.now() + Number(token.expires_in || 3600) * 1000,
  };
}

export async function ensureAccessToken(config, account) {
  if (account.accessToken && Number(account.expiresAt || 0) > Date.now() + 90_000) {
    return account;
  }
  if (!account.refreshToken) {
    throw new Error(`Missing refresh token for ${account.email}. Reconnect the account.`);
  }
  return refreshToken(config, account);
}

export async function getGmailProfile(accessToken) {
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: jsonHeaders(accessToken),
  });
  return readJsonResponse(response, "Gmail profile");
}

export async function getGoogleUser(accessToken) {
  const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: jsonHeaders(accessToken),
  });
  return readJsonResponse(response, "Google userinfo");
}

export async function getGoogleLoginProfile(accessToken) {
  const user = await getGoogleUser(accessToken);
  const email = String(user.email || "").trim().toLowerCase();
  return {
    googleId: String(user.id || user.sub || ""),
    email,
    emailVerified: user.verified_email === true || user.email_verified === true || user.verified_email === "true" || user.email_verified === "true",
    name: user.name || email,
    picture: user.picture || "",
  };
}

function headerValue(headers, name) {
  const found = (headers || []).find((header) => header.name?.toLowerCase() === name.toLowerCase());
  return found?.value || "";
}

export function messageRecord(accountId, message) {
  const headers = message.payload?.headers || [];
  return {
    id: message.id,
    accountId,
    threadId: message.threadId,
    subject: headerValue(headers, "Subject") || "(no subject)",
    from: headerValue(headers, "From"),
    to: headerValue(headers, "To"),
    cc: headerValue(headers, "Cc"),
    dateHeader: headerValue(headers, "Date"),
    internalDate: Number(message.internalDate || 0),
    snippet: message.snippet || "",
    labelIds: message.labelIds || [],
    unread: (message.labelIds || []).includes("UNREAD"),
    syncedAt: new Date().toISOString(),
  };
}

export async function listMessageIds(accessToken, maxResults, query = "in:anywhere newer_than:30d", labelIds = []) {
  const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  url.searchParams.set("maxResults", String(maxResults));
  if (query) url.searchParams.set("q", query);
  for (const labelId of labelIds) url.searchParams.append("labelIds", labelId);
  const response = await fetch(url, { headers: jsonHeaders(accessToken) });
  const data = await readJsonResponse(response, "Gmail message list");
  return data.messages || [];
}

export async function getMessageMetadata(accessToken, id) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}`);
  url.searchParams.set("format", "metadata");
  for (const header of ["Subject", "From", "To", "Cc", "Date", "Reply-To"]) {
    url.searchParams.append("metadataHeaders", header);
  }
  const response = await fetch(url, { headers: jsonHeaders(accessToken) });
  return readJsonResponse(response, `Gmail message ${id}`);
}

export async function getMessageFull(accessToken, id) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}`);
  url.searchParams.set("format", "full");
  const response = await fetch(url, { headers: jsonHeaders(accessToken) });
  return readJsonResponse(response, `Gmail message ${id}`);
}

function decodeBody(data) {
  if (!data) return "";
  return Buffer.from(String(data).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function walkParts(part, result) {
  if (!part) return;
  const mimeType = String(part.mimeType || "").toLowerCase();
  if (part.filename) {
    result.attachments.push({
      filename: part.filename,
      mimeType: part.mimeType || "application/octet-stream",
      size: part.body?.size || 0,
      attachmentId: part.body?.attachmentId || "",
    });
  }
  if (mimeType === "text/plain" && part.body?.data && !result.text) {
    result.text = decodeBody(part.body.data);
  }
  if (mimeType === "text/html" && part.body?.data && !result.htmlFallback) {
    result.htmlFallback = decodeBody(part.body.data)
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  for (const child of part.parts || []) {
    walkParts(child, result);
  }
}

export function fullMessageView(accountId, message) {
  const headers = message.payload?.headers || [];
  const result = { text: "", htmlFallback: "", attachments: [] };
  walkParts(message.payload, result);
  return {
    ...messageRecord(accountId, message),
    bodyText: result.text || result.htmlFallback || message.snippet || "",
    attachments: result.attachments,
    headers: {
      subject: headerValue(headers, "Subject"),
      from: headerValue(headers, "From"),
      to: headerValue(headers, "To"),
      cc: headerValue(headers, "Cc"),
      replyTo: headerValue(headers, "Reply-To"),
      date: headerValue(headers, "Date"),
      messageId: headerValue(headers, "Message-ID"),
      references: headerValue(headers, "References"),
    },
  };
}


function sanitizeHeader(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function encodeHeader(value) {
  const clean = sanitizeHeader(value);
  if (!clean) return "";
  if (/[^\x20-\x7E]/.test(clean)) {
    return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
  }
  return clean;
}

function normalizeRecipients(value) {
  return String(value || "")
    .split(/[;\n]+/)
    .map((entry) => sanitizeHeader(entry))
    .filter(Boolean)
    .join(", ");
}

function formatMailbox(name, email) {
  const cleanEmail = sanitizeHeader(email);
  const cleanName = encodeHeader(name);
  return cleanName && cleanEmail ? `${cleanName} <${cleanEmail}>` : cleanEmail;
}

function base64UrlUtf8(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function buildRawEmail({ fromName = "", fromEmail = "", to = "", cc = "", bcc = "", subject = "", bodyText = "", inReplyTo = "", references = "" }) {
  const toHeader = normalizeRecipients(to);
  if (!toHeader) throw new Error("At least one recipient is required.");

  const headers = [
    ["From", formatMailbox(fromName, fromEmail)],
    ["To", toHeader],
    ["Cc", normalizeRecipients(cc)],
    ["Bcc", normalizeRecipients(bcc)],
    ["Subject", encodeHeader(subject || "(no subject)")],
    ["Date", new Date().toUTCString()],
    ["In-Reply-To", sanitizeHeader(inReplyTo)],
    ["References", sanitizeHeader(references || inReplyTo)],
    ["MIME-Version", "1.0"],
    ["Content-Type", 'text/plain; charset="UTF-8"'],
    ["Content-Transfer-Encoding", "8bit"],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value}`);

  return base64UrlUtf8(`${headers.join("\r\n")}\r\n\r\n${String(bodyText || "")}`);
}

export async function sendGmailMessage(accessToken, message) {
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: jsonWriteHeaders(accessToken),
    body: JSON.stringify({ raw: buildRawEmail(message) }),
  });
  return readJsonResponse(response, "Gmail send");
}

export function accountIdForEmail(email) {
  return `acct_${crypto.createHash("sha256").update(String(email).toLowerCase()).digest("hex").slice(0, 16)}`;
}
