import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const STORE_VERSION = 1;
const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const DEFAULT_STORE = {
  version: STORE_VERSION,
  settings: {},
  users: [],
  accounts: [],
  messages: {},
  syncLog: [],
};

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function loadKey(config) {
  const envKey = process.env.APP_ENCRYPTION_KEY?.trim();
  if (envKey) {
    const decoded = Buffer.from(envKey, "base64");
    if (decoded.length !== 32) throw new Error("APP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
    return decoded;
  }

  await ensureDir(config.dataDir);
  const keyPath = path.join(config.dataDir, "key.bin");
  try {
    const existing = await fs.readFile(keyPath);
    if (existing.length !== 32) throw new Error("data/key.bin must contain 32 bytes.");
    return existing;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const key = crypto.randomBytes(32);
    await fs.writeFile(keyPath, key, { mode: 0o600 });
    return key;
  }
}

async function keyMaterial(config) {
  const key = await loadKey(config);
  const sessionSecret = process.env.APP_SESSION_SECRET?.trim()
    ? Buffer.from(process.env.APP_SESSION_SECRET)
    : crypto.createHash("sha256").update(key).update("session-secret").digest();
  return { key, sessionSecret };
}

function encryptJson(key, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    version: STORE_VERSION,
    alg: "A256GCM",
    iv: base64url(iv),
    tag: base64url(tag),
    ciphertext: base64url(ciphertext),
  });
}

function decryptJson(key, text) {
  const payload = JSON.parse(text);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(payload.tag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

export async function createStore(config) {
  const { key, sessionSecret } = await keyMaterial(config);
  const storePath = path.join(config.dataDir, "mail-store.enc");
  let writeQueue = Promise.resolve();

  async function read() {
    await ensureDir(config.dataDir);
    try {
      const encrypted = await fs.readFile(storePath, "utf8");
      return { ...DEFAULT_STORE, ...decryptJson(key, encrypted) };
    } catch (error) {
      if (error.code === "ENOENT") return structuredClone(DEFAULT_STORE);
      throw error;
    }
  }

  async function write(nextStore) {
    writeQueue = writeQueue.then(async () => {
      await ensureDir(config.dataDir);
      const encrypted = encryptJson(key, { ...nextStore, version: STORE_VERSION });
      const tmp = `${storePath}.tmp`;
      await fs.writeFile(tmp, encrypted, { mode: 0o600 });
      await fs.rename(tmp, storePath);
    });
    return writeQueue;
  }

  async function mutate(mutator) {
    const current = await read();
    const result = await mutator(current);
    await write(current);
    return result;
  }

  return {
    sessionSecret,
    read,
    write,
    mutate,
  };
}

function accountHasScope(account, scope) {
  return String(account?.scope || "").split(/\s+/).includes(scope);
}

export function publicAccount(account) {
  return {
    id: account.id,
    email: account.email,
    name: account.name || account.email,
    picture: account.picture || "",
    connectedAt: account.connectedAt,
    lastSyncAt: account.lastSyncAt || null,
    lastError: account.lastError || null,
    messageCount: account.messageCount || 0,
    sendReady: accountHasScope(account, GMAIL_SEND_SCOPE),
  };
}

export function publicUser(user) {
  return {
    id: user.id,
    name: user.name || user.email || "User",
    email: user.email || "",
    google_id: user.google_id || "",
    avatar_url: user.avatar_url || "",
    auth_provider: user.auth_provider || "password",
    role: user.role || "staff",
    status: user.status || "active",
    created_at: user.created_at || null,
    updated_at: user.updated_at || null,
  };
}

export function normalizeStoreMessages(store) {
  return Object.values(store.messages || {})
    .flatMap((byAccount) => Object.values(byAccount || {}))
    .sort((left, right) => Number(right.internalDate || 0) - Number(left.internalDate || 0));
}
