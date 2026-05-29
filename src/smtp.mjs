import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

const FALLBACK_ENV_FILES = [
  path.resolve(new URL("..", import.meta.url).pathname, ".env"),
];

function parseEnvFile(filePath) {
  try {
    const values = {};
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      values[match[1]] = value;
    }
    return values;
  } catch {
    return {};
  }
}

function smtpAccountsRaw() {
  if (process.env.SMTP_ACCOUNTS_JSON) return process.env.SMTP_ACCOUNTS_JSON;
  for (const filePath of FALLBACK_ENV_FILES) {
    const values = parseEnvFile(filePath);
    if (values.SMTP_ACCOUNTS_JSON) return values.SMTP_ACCOUNTS_JSON;
  }
  return "";
}

function parseSmtpAccounts() {
  const raw = smtpAccountsRaw();
  if (!raw) return [];

  for (const candidate of [raw, raw.replace(/\\"/g, '"')]) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.smtpAccounts)) return parsed.smtpAccounts;
    } catch {
      // Try the next representation.
    }
  }

  return [];
}

function cleanEmail(value) {
  const match = String(value || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match?.[0]?.toLowerCase() || "";
}

function resolveSmtpAccount(fromEmail) {
  const requested = cleanEmail(fromEmail);
  return (
    parseSmtpAccounts().find((account) =>
      Array.isArray(account.senderAddresses) &&
      account.senderAddresses.some((address) => cleanEmail(address) === requested)
    ) ||
    parseSmtpAccounts().find((account) => cleanEmail(account.username) === requested) ||
    null
  );
}

export function hasSmtpAccountForEmail(email) {
  return Boolean(resolveSmtpAccount(email));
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
    .split(/[;\n,]+/)
    .map((entry) => cleanEmail(entry))
    .filter(Boolean);
}

function recipientHeader(value) {
  return normalizeRecipients(value).join(", ");
}

function formatMailbox(name, email) {
  const cleanName = encodeHeader(name);
  const cleanEmailAddress = cleanEmail(email);
  return cleanName && cleanEmailAddress ? `${cleanName} <${cleanEmailAddress}>` : cleanEmailAddress;
}

function messageIdDomain() {
  return String(process.env.SMTP_MESSAGE_ID_DOMAIN || "localhost").replace(/[^A-Za-z0-9.-]/g, "") || "localhost";
}

function ehloDomain() {
  return String(process.env.SMTP_EHLO_DOMAIN || messageIdDomain()).replace(/[^A-Za-z0-9.-]/g, "") || "localhost";
}

function buildRawMessage({ fromName = "", fromEmail = "", to = "", cc = "", subject = "", bodyText = "", inReplyTo = "", references = "" }) {
  const headers = [
    ["From", formatMailbox(fromName, fromEmail)],
    ["To", recipientHeader(to)],
    ["Cc", recipientHeader(cc)],
    ["Subject", encodeHeader(subject || "(no subject)")],
    ["Date", new Date().toUTCString()],
    ["Message-ID", `<${Date.now()}.${Math.random().toString(16).slice(2)}@${messageIdDomain()}>`],
    ["In-Reply-To", sanitizeHeader(inReplyTo)],
    ["References", sanitizeHeader(references || inReplyTo)],
    ["MIME-Version", "1.0"],
    ["Content-Type", 'text/plain; charset="UTF-8"'],
    ["Content-Transfer-Encoding", "8bit"],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value}`);

  return `${headers.join("\r\n")}\r\n\r\n${String(bodyText || "")}`;
}

function waitFor(socket, matcher, timeoutMs = 15000) {
  let buffer = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SMTP connection timed out."));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
    }

    function onError(error) {
      cleanup();
      reject(error);
    }

    function onData(chunk) {
      buffer += String(chunk);
      if (matcher(buffer)) {
        cleanup();
        resolve(buffer);
      }
    }

    socket.on("data", onData);
    socket.on("error", onError);
  });
}

function responseDone(expectedCode) {
  return (buffer) => {
    const lines = buffer.split(/\r?\n/).filter(Boolean);
    const last = lines.at(-1) || "";
    return last.startsWith(`${expectedCode} `);
  };
}

async function smtpCommand(socket, command, expectedCode, timeoutMs = 15000) {
  socket.write(`${command}\r\n`);
  const response = await waitFor(socket, responseDone(expectedCode), timeoutMs);
  if (!response.split(/\r?\n/).filter(Boolean).at(-1)?.startsWith(String(expectedCode))) {
    throw new Error(`SMTP command failed: ${response.slice(-240)}`);
  }
  return response;
}

function connectSocket(account) {
  const host = String(account.host || "").trim();
  const port = Number(account.port || 587);
  if (account.secure === true || port === 465) {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host, port, servername: host }, () => resolve(socket));
      socket.once("error", reject);
    });
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => resolve(socket));
    socket.once("error", reject);
  });
}

async function upgradeStartTls(socket, account) {
  const host = String(account.host || "").trim();
  await smtpCommand(socket, "STARTTLS", 220);
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect({ socket, servername: host }, () => resolve(secureSocket));
    secureSocket.once("error", reject);
  });
}

function dotStuff(rawMessage) {
  return rawMessage
    .replace(/\r?\n/g, "\r\n")
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

export async function sendSmtpMessage(message) {
  const account = resolveSmtpAccount(message.fromEmail);
  if (!account) {
    throw new Error(`No SMTP account is configured for ${message.fromEmail}.`);
  }

  const fromEmail = cleanEmail(message.fromEmail);
  const recipients = [
    ...normalizeRecipients(message.to),
    ...normalizeRecipients(message.cc),
    ...normalizeRecipients(message.bcc),
  ];
  if (!recipients.length) throw new Error("At least one recipient is required.");

  let socket = await connectSocket(account);
  try {
    await waitFor(socket, responseDone(220));
    await smtpCommand(socket, `EHLO ${ehloDomain()}`, 250);
    if (account.secure !== true && Number(account.port || 587) !== 465) {
      socket = await upgradeStartTls(socket, account);
      await smtpCommand(socket, `EHLO ${ehloDomain()}`, 250);
    }
    await smtpCommand(socket, `AUTH PLAIN ${Buffer.from(`\0${account.username}\0${account.password}`).toString("base64")}`, 235);
    await smtpCommand(socket, `MAIL FROM:<${fromEmail}>`, 250);
    for (const recipient of recipients) {
      await smtpCommand(socket, `RCPT TO:<${recipient}>`, 250);
    }
    await smtpCommand(socket, "DATA", 354);
    socket.write(`${dotStuff(buildRawMessage(message))}\r\n.\r\n`);
    await waitFor(socket, responseDone(250), 30000);
    socket.write("QUIT\r\n");
    return {
      id: `smtp_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      threadId: "",
    };
  } finally {
    socket.end();
  }
}
