const AUTO_REFRESH_MS = 45_000;

const state = {
  config: null,
  accounts: [],
  messages: [],
  selectedKey: "",
  selectedAccountIds: new Set(),
  mailbox: "inbox",
  syncing: false,
  autoRefreshTimer: null,
};

const els = {
  connectGoogle: document.getElementById("connectGoogle"),
  composeEmail: document.getElementById("composeEmail"),
  syncAll: document.getElementById("syncAll"),
  accountList: document.getElementById("accountList"),
  accountFilter: document.getElementById("accountFilter"),
  accountPickerButton: document.getElementById("accountPickerButton"),
  accountPickerPanel: document.getElementById("accountPickerPanel"),
  mailboxTabs: document.getElementById("mailboxTabs"),
  searchInput: document.getElementById("searchInput"),
  unreadOnly: document.getElementById("unreadOnly"),
  refreshMessages: document.getElementById("refreshMessages"),
  messageList: document.getElementById("messageList"),
  reader: document.getElementById("reader"),
  configStatus: document.getElementById("configStatus"),
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed with ${response.status}`);
  }
  return data;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function dateLabel(internalDate) {
  const value = Number(internalDate || 0);
  if (!value) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

function accountName(account) {
  return account?.name || account?.email || "Unknown account";
}

function accountEmail(accountId) {
  return state.accounts.find((account) => account.id === accountId)?.email || "Unknown account";
}

async function loadConfig() {
  state.config = await api("/api/config");
  const oauthReady = state.config.googleDeviceConfigured || state.config.googleConfigured;
  els.configStatus.textContent = oauthReady ? "Google OAuth ready" : "Google OAuth setup needed";
  els.configStatus.classList.toggle("good", oauthReady);
}

async function loadAccounts() {
  const data = await api("/api/accounts");
  state.accounts = data.accounts || [];
  renderAccounts();
}

function selectedAccountIds() {
  return [...state.selectedAccountIds].filter((id) => state.accounts.some((account) => account.id === id));
}

function selectedLabel() {
  const ids = selectedAccountIds();
  if (!ids.length) return "all inboxes";
  if (ids.length === 1) return accountEmail(ids[0]);
  return `${ids.length} inboxes`;
}

function mailboxLabel() {
  if (state.mailbox === "sent") return "outbox";
  if (state.mailbox === "all") return "all mail";
  return "inbox";
}

function isSentMessage(message) {
  return (message.labelIds || []).map((label) => String(label).toUpperCase()).includes("SENT");
}

function messagePrimaryLine(message) {
  if (state.mailbox === "sent" || (state.mailbox === "all" && isSentMessage(message))) {
    return `To: ${message.to || "(no recipient)"}`;
  }
  return message.from || accountEmail(message.accountId);
}

function renderMailboxTabs() {
  for (const button of els.mailboxTabs?.querySelectorAll("[data-mailbox]") || []) {
    const selected = button.dataset.mailbox === state.mailbox;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-selected", selected ? "true" : "false");
  }
}

function totalMessageCount() {
  return state.accounts.reduce((total, account) => total + Number(account.messageCount || 0), 0);
}

function setPickerOpen(open) {
  if (!els.accountPickerPanel || !els.accountPickerButton) return;
  els.accountPickerPanel.hidden = !open;
  els.accountPickerButton.setAttribute("aria-expanded", open ? "true" : "false");
}

async function loadMessages() {
  const params = new URLSearchParams();
  const q = els.searchInput.value.trim();
  if (q) params.set("q", q);
  params.set("mailbox", state.mailbox);
  for (const accountId of selectedAccountIds()) params.append("accountId", accountId);
  if (els.unreadOnly.checked) params.set("unread", "1");
  const data = await api(`/api/messages?${params.toString()}`);
  state.messages = data.messages || [];
  renderMessages();
}

async function selectAccounts(accountIds = []) {
  state.selectedAccountIds = new Set(accountIds.filter(Boolean));
  state.selectedKey = "";
  renderAccounts();
  await loadMessages();
  els.configStatus.textContent = `Viewing ${mailboxLabel()} for ${selectedLabel()}`;
}

async function toggleAccount(accountId) {
  const next = new Set(state.selectedAccountIds);
  if (next.has(accountId)) next.delete(accountId);
  else next.add(accountId);
  await selectAccounts([...next]);
}

async function setMailbox(mailbox) {
  state.mailbox = ["inbox", "sent", "all"].includes(mailbox) ? mailbox : "inbox";
  state.selectedKey = "";
  renderMailboxTabs();
  await loadMessages();
  els.configStatus.textContent = `Viewing ${mailboxLabel()} for ${selectedLabel()}`;
}

function renderAccounts() {
  const validIds = new Set(state.accounts.map((account) => account.id));
  state.selectedAccountIds = new Set([...state.selectedAccountIds].filter((id) => validIds.has(id)));

  const selected = new Set(selectedAccountIds());
  const totalCount = totalMessageCount();
  const accountsMarkup = state.accounts.length
    ? state.accounts.map((account) => `
      <article class="account-item ${selected.has(account.id) ? "is-selected" : ""}">
        <label class="account-select-row">
          <input type="checkbox" data-toggle-account="${escapeHtml(account.id)}" ${selected.has(account.id) ? "checked" : ""}>
          <span>
            <strong>${escapeHtml(accountName(account))}</strong>
            <span class="account-email">${escapeHtml(account.email)}</span>
          </span>
          <em>${Number(account.messageCount || 0)}</em>
        </label>
        <div class="fine-print">${account.lastSyncAt ? `Last sync ${escapeHtml(dateLabel(Date.parse(account.lastSyncAt)))}` : "Not synced yet"}</div>
        ${account.lastError ? `<div class="alert danger">${escapeHtml(account.lastError)}</div>` : ""}
        ${account.sendReady ? "" : `<div class="fine-print">Reconnect to send from this account.</div>`}
        <div class="account-actions">
          <button class="button-secondary" data-only-account="${escapeHtml(account.id)}">Only</button>
          <button class="button-secondary" data-sync-account="${escapeHtml(account.id)}">Refresh</button>
        </div>
      </article>
    `).join("")
    : `<div class="fine-print">No Gmail accounts connected.</div>`;

  els.accountList.innerHTML = `
    <button class="account-filter-row ${selected.size ? "" : "is-selected"}" type="button" data-all-accounts>
      <span>All inboxes</span>
      <strong>${totalCount}</strong>
    </button>
    ${accountsMarkup}
  `;

  if (els.accountPickerButton) {
    const label = selectedLabel();
    const labelEl = els.accountPickerButton.querySelector("span");
    if (labelEl) labelEl.textContent = label;
    else els.accountPickerButton.textContent = label;
    els.accountPickerButton.title = label;
  }

  if (els.accountPickerPanel) {
    const pickerAccounts = state.accounts.length
      ? state.accounts.map((account) => `
        <label class="picker-check ${selected.has(account.id) ? "is-selected" : ""}">
          <input type="checkbox" data-picker-account="${escapeHtml(account.id)}" ${selected.has(account.id) ? "checked" : ""}>
          <span>
            <strong>${escapeHtml(accountName(account))}</strong>
            <small>${escapeHtml(account.email)}</small>
          </span>
          <em>${Number(account.messageCount || 0)}</em>
        </label>
      `).join("")
      : `<div class="fine-print picker-empty">No Gmail accounts connected.</div>`;

    els.accountPickerPanel.innerHTML = `
      <button class="picker-option ${selected.size ? "" : "is-selected"}" type="button" data-picker-all>
        <span>All inboxes</span>
        <strong>${totalCount}</strong>
      </button>
      <div class="picker-list">
        ${pickerAccounts}
      </div>
    `;
  }

  const allButton = els.accountList.querySelector("[data-all-accounts]");
  if (allButton) allButton.addEventListener("click", () => selectAccounts([]));
  for (const checkbox of els.accountList.querySelectorAll("[data-toggle-account]")) {
    checkbox.addEventListener("change", () => toggleAccount(checkbox.dataset.toggleAccount));
  }
  for (const button of els.accountList.querySelectorAll("[data-only-account]")) {
    button.addEventListener("click", () => selectAccounts([button.dataset.onlyAccount]));
  }
  for (const button of els.accountList.querySelectorAll("[data-sync-account]")) {
    button.addEventListener("click", () => sync(button.dataset.syncAccount));
  }

  const pickerAll = els.accountPickerPanel?.querySelector("[data-picker-all]");
  if (pickerAll) pickerAll.addEventListener("click", () => selectAccounts([]));
  for (const checkbox of els.accountPickerPanel?.querySelectorAll("[data-picker-account]") || []) {
    checkbox.addEventListener("change", () => toggleAccount(checkbox.dataset.pickerAccount));
  }
}


function renderMessages() {
  renderMailboxTabs();
  if (!state.messages.length) {
    els.messageList.innerHTML = `<div class="empty">No messages in ${escapeHtml(mailboxLabel())} for ${escapeHtml(selectedLabel())}. Sync, clear filters, or choose another inbox.</div>`;
    return;
  }
  els.messageList.innerHTML = state.messages.map((message) => {
    const key = `${message.accountId}:${message.id}`;
    return `
      <button class="message-row ${message.unread ? "unread" : ""} ${state.selectedKey === key ? "is-selected" : ""}" data-key="${escapeHtml(key)}" data-account-id="${escapeHtml(message.accountId)}" data-id="${escapeHtml(message.id)}">
        <div class="row-top">
          <div class="from">${escapeHtml(messagePrimaryLine(message))}</div>
          <div class="date">${escapeHtml(dateLabel(message.internalDate))}</div>
        </div>
        <div class="subject">${escapeHtml(message.subject)}</div>
        <div class="snippet">${escapeHtml(message.snippet)}</div>
        <div class="message-chips">
          <span class="account-chip">${escapeHtml(message.account?.email || accountEmail(message.accountId))}</span>
          ${isSentMessage(message) ? `<span class="mailbox-chip">Outbox</span>` : ""}
        </div>
      </button>
    `;
  }).join("");

  for (const row of els.messageList.querySelectorAll(".message-row")) {
    row.addEventListener("click", () => openMessage(row.dataset.accountId, row.dataset.id));
  }
}

async function openMessage(accountId, id) {
  state.selectedKey = `${accountId}:${id}`;
  renderMessages();
  els.reader.innerHTML = `<div class="empty">Loading message...</div>`;
  try {
    const data = await api(`/api/message?accountId=${encodeURIComponent(accountId)}&id=${encodeURIComponent(id)}`);
    const message = data.message;
    els.reader.innerHTML = `
      <header class="reader-header">
        <div class="reader-title-row">
          <div>
            <p class="eyebrow">${escapeHtml(data.account?.email || accountEmail(accountId))}</p>
            <h2>${escapeHtml(message.subject)}</h2>
          </div>
          <button class="button-secondary" type="button" data-reply-message>Reply</button>
        </div>
        <div class="message-meta">From: ${escapeHtml(message.headers?.from || message.from || "")}</div>
        <div class="message-meta">To: ${escapeHtml(message.headers?.to || message.to || "")}</div>
        <div class="message-meta">Date: ${escapeHtml(message.headers?.date || message.dateHeader || "")}</div>
      </header>
      <div class="body-text">${escapeHtml(message.bodyText || "")}</div>
      ${message.attachments?.length ? `
        <section class="attachments">
          <p class="eyebrow">Attachments</p>
          ${message.attachments.map((attachment) => `
            <div class="attachment">${escapeHtml(attachment.filename)} · ${escapeHtml(attachment.mimeType)} · ${Number(attachment.size || 0)} bytes</div>
          `).join("")}
        </section>
      ` : ""}
    `;
    els.reader.querySelector("[data-reply-message]")?.addEventListener("click", () => renderReply(message, data.account));
  } catch (error) {
    els.reader.innerHTML = `<div class="alert danger">${escapeHtml(error.message)}</div>`;
  }
}

async function sync(accountId = "", options = {}) {
  if (state.syncing) return;
  state.syncing = true;

  const silent = options.silent === true;
  const controls = document.querySelectorAll("#accountList button, #accountList input, #accountPickerPanel button, #accountPickerPanel input");
  if (!silent) {
    els.configStatus.textContent = accountId ? "Syncing account..." : "Syncing all accounts...";
    els.syncAll.disabled = true;
    for (const control of controls) control.disabled = true;
  }

  try {
    const response = await api("/api/sync", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    });
    const results = response.results || [];
    const syncedCount = results.reduce((total, result) => total + Number(result.count || 0), 0);
    const errors = results.filter((result) => result.error).map((result) => result.error);
    await loadAccounts();
    await loadMessages();
    if (errors.length) {
      els.configStatus.textContent = errors[0];
      els.configStatus.classList.remove("good");
      return;
    }
    els.configStatus.textContent = silent ? "Auto refreshed just now" : `Sync complete: ${syncedCount} messages`;
    els.configStatus.classList.add("good");
    if (!state.messages.length && syncedCount) {
      els.messageList.innerHTML = `<div class="empty">Synced ${syncedCount} messages, but the current filters are hiding them.</div>`;
    }
  } catch (error) {
    els.configStatus.textContent = error.message;
    els.configStatus.classList.remove("good");
  } finally {
    state.syncing = false;
    if (!silent) {
      els.syncAll.disabled = false;
      for (const control of controls) control.disabled = false;
    }
  }
}

function startAutoRefresh() {
  if (state.autoRefreshTimer) window.clearInterval(state.autoRefreshTimer);
  state.autoRefreshTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden") return;
    if (!state.accounts.length) return;
    sync("", { silent: true });
  }, AUTO_REFRESH_MS);
}

function defaultComposeAccountId() {
  const selected = selectedAccountIds();
  if (selected.length === 1) return selected[0];
  return state.accounts.find((account) => account.sendReady)?.id || state.accounts[0]?.id || "";
}

function replySubject(subject) {
  const clean = String(subject || "").trim() || "(no subject)";
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

function replyRecipient(message) {
  return message.headers?.replyTo || message.headers?.from || message.from || "";
}

function quotedBody(message) {
  const from = message.headers?.from || message.from || "sender";
  const date = message.headers?.date || message.dateHeader || "";
  const body = String(message.bodyText || "").split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  return `\n\nOn ${date}, ${from} wrote:\n${body}`;
}

function renderReply(message, account) {
  renderCompose({
    mode: "reply",
    accountId: message.accountId || account?.id || "",
    to: replyRecipient(message),
    subject: replySubject(message.subject),
    bodyText: quotedBody(message),
    inReplyTo: message.headers?.messageId || "",
    references: message.headers?.references || message.headers?.messageId || "",
  });
}

function renderCompose(initial = {}) {
  if (!state.accounts.length) {
    els.reader.innerHTML = `<div class="empty">Connect a Gmail account before composing.</div>`;
    return;
  }

  const defaultAccountId = initial.accountId || defaultComposeAccountId();
  const title = initial.mode === "reply" ? "Reply" : "New email";
  els.reader.innerHTML = `
    <header class="reader-header">
      <p class="eyebrow">Compose</p>
      <h2>${escapeHtml(title)}</h2>
    </header>
    <form id="composeForm" class="compose-form">
      <input type="hidden" name="inReplyTo" value="${escapeHtml(initial.inReplyTo || "")}">
      <input type="hidden" name="references" value="${escapeHtml(initial.references || "")}">
      <label>From
        <select name="accountId" required>
          ${state.accounts.map((account) => `
            <option value="${escapeHtml(account.id)}" ${account.id === defaultAccountId ? "selected" : ""}>
              ${escapeHtml(account.email)}${account.sendReady ? "" : " - reconnect to send"}
            </option>
          `).join("")}
        </select>
      </label>
      <label>To<input name="to" type="text" autocomplete="email" placeholder="name@example.com" value="${escapeHtml(initial.to || "")}" required></label>
      <div class="compose-grid">
        <label>Cc<input name="cc" type="text" autocomplete="email" value="${escapeHtml(initial.cc || "")}"></label>
        <label>Bcc<input name="bcc" type="text" autocomplete="email" value="${escapeHtml(initial.bcc || "")}"></label>
      </div>
      <label>Subject<input name="subject" type="text" autocomplete="off" value="${escapeHtml(initial.subject || "")}"></label>
      <label>Message<textarea name="bodyText" rows="12" required>${escapeHtml(initial.bodyText || "")}</textarea></label>
      <div class="compose-actions">
        <button class="button" type="submit">Send</button>
        <button class="button-secondary" type="button" data-cancel-compose>Cancel</button>
      </div>
    </form>
  `;

  const form = els.reader.querySelector("#composeForm");
  form.addEventListener("submit", sendCompose);
  els.reader.querySelector("[data-cancel-compose]")?.addEventListener("click", () => {
    els.reader.innerHTML = `<div class="empty">Select a message.</div>`;
  });
}

async function sendCompose(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button[type='submit']");
  const data = Object.fromEntries(new FormData(form).entries());
  submit.disabled = true;
  els.configStatus.textContent = "Sending email...";
  try {
    const response = await api("/api/send", {
      method: "POST",
      body: JSON.stringify(data),
    });
    els.configStatus.textContent = "Email sent";
    els.configStatus.classList.add("good");
    await loadAccounts();
    state.mailbox = "sent";
    renderMailboxTabs();
    await loadMessages();
    if (response.message?.id && response.message?.accountId) {
      await openMessage(response.message.accountId, response.message.id);
    } else {
      els.reader.innerHTML = `<div class="empty">Email sent.</div>`;
    }
  } catch (error) {
    els.configStatus.textContent = error.message;
    els.configStatus.classList.remove("good");
    const existing = form.querySelector(".compose-error");
    if (existing) existing.remove();
    form.insertAdjacentHTML("afterbegin", `<div class="alert danger compose-error">${escapeHtml(error.message)}</div>`);
  } finally {
    submit.disabled = false;
  }
}

async function removeAccount(id) {
  if (!confirm("Remove this Gmail account from the dashboard? Local cached headers for it will be deleted.")) return;
  await api("/api/accounts/remove", {
    method: "POST",
    body: JSON.stringify({ id }),
  });
  await loadAccounts();
  await loadMessages();
}

function renderDeviceConnect(device) {
  const link = device.verificationUrlComplete || device.verificationUrl;
  els.reader.innerHTML = `
    <header class="reader-header">
      <p class="eyebrow">Connect Gmail</p>
      <h2>Authorize this private mail reader</h2>
      <div class="message-meta">Open Google, enter the code, then approve Gmail read-only access.</div>
    </header>
    <div class="device-card">
      <div class="device-code">${escapeHtml(device.userCode)}</div>
      <a class="button" href="${escapeHtml(link)}" target="_blank" rel="noopener">Open Google</a>
      <div class="fine-print">This code expires in about ${Math.round(Number(device.expiresIn || 900) / 60)} minutes.</div>
    </div>
  `;
}

async function startDeviceConnect() {
  els.configStatus.textContent = "Starting Google connection...";
  const device = await api("/api/device/start", { method: "POST", body: "{}" });
  renderDeviceConnect(device);
  const link = device.verificationUrlComplete || device.verificationUrl;
  if (link) window.open(link, "_blank", "noopener");
  let interval = Math.max(3, Number(device.interval || 5));
  const startedAt = Date.now();
  const expiresAt = startedAt + Number(device.expiresIn || 900) * 1000;

  async function poll() {
    if (Date.now() > expiresAt) {
      els.configStatus.textContent = "Google connection expired";
      return;
    }
    try {
      const result = await api("/api/device/poll", {
        method: "POST",
        body: JSON.stringify({ id: device.id }),
      });
      interval = Math.max(3, Number(result.interval || interval));
      if (result.connected) {
        els.configStatus.textContent = "Gmail connected";
        els.configStatus.classList.add("good");
        await loadAccounts();
        await loadMessages();
        els.reader.innerHTML = `<div class="empty">Connected ${escapeHtml(result.account?.email || "Gmail account")}. Run Sync All to load messages.</div>`;
        return;
      }
      els.configStatus.textContent = "Waiting for Google approval...";
      window.setTimeout(poll, interval * 1000);
    } catch (error) {
      els.configStatus.textContent = error.message;
      els.reader.innerHTML = `<div class="alert danger">${escapeHtml(error.message)}</div>`;
    }
  }

  window.setTimeout(poll, interval * 1000);
}

els.connectGoogle.addEventListener("click", async () => {
  try {
    if (state.config?.googleConfigured) {
      window.location.href = "/auth/google/start";
      return;
    }
    if (state.config?.googleDeviceConfigured) {
      await startDeviceConnect();
      return;
    }
    els.configStatus.textContent = "Google setup needed";
    els.reader.innerHTML = `
      <div class="empty">
        Google sign-in needs one-time setup.<br>
        <a class="button setup-link" href="/google-setup">Open Google setup</a>
      </div>
    `;
    window.location.href = "/google-setup";
  } catch (error) {
    els.configStatus.textContent = error.message;
  }
});
els.composeEmail.addEventListener("click", renderCompose);
els.syncAll.addEventListener("click", () => sync());
els.refreshMessages.addEventListener("click", () => sync());
for (const button of els.mailboxTabs?.querySelectorAll("[data-mailbox]") || []) {
  button.addEventListener("click", () => setMailbox(button.dataset.mailbox));
}
if (els.accountPickerButton) {
  els.accountPickerButton.addEventListener("click", () => setPickerOpen(els.accountPickerPanel?.hidden ?? true));
}
document.addEventListener("click", (event) => {
  if (els.accountFilter && !els.accountFilter.contains(event.target)) setPickerOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setPickerOpen(false);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.accounts.length) sync("", { silent: true });
});
els.unreadOnly.addEventListener("change", loadMessages);
els.searchInput.addEventListener("input", () => {
  clearTimeout(window.__mailSearchTimer);
  window.__mailSearchTimer = setTimeout(loadMessages, 180);
});

async function init() {
  try {
    await loadConfig();
    await loadAccounts();
    renderMailboxTabs();
    await loadMessages();
    startAutoRefresh();
  } catch (error) {
    els.messageList.innerHTML = `<div class="alert danger">${escapeHtml(error.message)}</div>`;
  }
}

init();
