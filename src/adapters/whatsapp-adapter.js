'use strict';
const path = require('node:path');
const { ensureBaileysMacOSPlatform } = require('./baileys-platform-compat');
const { claimSession, releaseSession } = require('./whatsapp-session-owner');
const { inspectSessionDir, assertSessionStartable, classifyCreds, restoreAccountBytes, assertPairingAllowed } = require('./whatsapp-session-state');
const CONNECTION_STATES = Object.freeze({ DISCONNECTED:'DISCONNECTED', CONNECTING:'CONNECTING', CONNECTED:'CONNECTED', RECONNECTING:'RECONNECTING', LOGGED_OUT:'LOGGED_OUT', ERROR:'ERROR', STOPPED:'STOPPED' });
class WhatsAppAdapter {
  constructor({ employee, sessionDir, baileys, groqClient, deliveryLedger = null, logger = console, timers = globalThis, reconnectOptions = {}, pairingReadyTimeoutMs = 15000, pairingHandshakeGraceMs = 500 } = {}) {
    if (!employee?.id) throw new TypeError('WhatsAppAdapter requires an employee with an id.');
    this.employee = employee;
    const messaging = employee.config?.messaging || {};
    this.allowedSenders = messaging.allowedSenders === undefined ? null : new Set(messaging.allowedSenders);
    this.blockedSenders = new Set(messaging.blockedSenders || []);
    this.logMessages = messaging.logMessages !== false;
    this.loggedMessageKeys = new Set();
    this.botOutboundMessageIds = new Set();
    this.sessionDir = path.resolve(sessionDir || path.join(process.cwd(), 'runtime-data', 'whatsapp-sessions', employee.id));
    this.baileys = baileys || null; this.groqClient = groqClient || null; this.deliveryLedger = deliveryLedger; this.logger = logger; this.timers = timers;
    this.maxReconnectAttempts = Math.max(0, Number.isInteger(reconnectOptions.maxReconnectAttempts) ? reconnectOptions.maxReconnectAttempts : 5);
    this.pairingReadyTimeoutMs = Math.max(1000, Number.isInteger(pairingReadyTimeoutMs) ? pairingReadyTimeoutMs : 15000);
    this.pairingHandshakeGraceMs = Math.max(0, Math.min(5000, Number.isInteger(pairingHandshakeGraceMs) ? pairingHandshakeGraceMs : 500));
    this.baseReconnectDelayMs = Math.max(1, Number.isFinite(reconnectOptions.baseReconnectDelayMs) ? reconnectOptions.baseReconnectDelayMs : 1000);
    this.connectionState = CONNECTION_STATES.DISCONNECTED; this.socket = null; this.pairingHandshakePromise = null; this.cancelPairingHandshakeWait = null; this.saveCreds = null; this.authState = null; this.sessionInspection = null; this.authInspection = null; this.handlers = []; this.reconnectTimer = null; this.reconnectAttempts = 0; this.seenMessageKeys = new Set(); this.customerQueues = new Map(); this.started = false; this.resumePromise = null; this.pendingResume = null; this.pendingRecovery = Promise.resolve();
    claimSession(employee.id, this.sessionDir);
    this.sessionClaimed = true;
  }
  getConnectionState() { return this.connectionState; }
  _setState(state) { this.connectionState = state; }
  _listen(event, handler) { this.socket.ev.on(event, handler); this.handlers.push([event, handler]); }
  _loadBaileys() {
    if (this.baileys) return this.baileys;
    ensureBaileysMacOSPlatform();
    return require('@whiskeysockets/baileys');
  }
  _createSocket(baileys, auth) {
    const macOSBrowser = baileys?.Browsers?.macOS;
    if (typeof macOSBrowser !== 'function') throw new Error('Installed Baileys does not expose the required macOS browser identity.');
    const browser = macOSBrowser('Chrome');
    if (!Array.isArray(browser) || browser[0] !== 'Mac OS' || browser[1] !== 'Chrome') throw new Error('Baileys returned an unexpected macOS browser identity.');
    return baileys.makeWASocket({ auth, printQRInTerminal: false, browser, markOnlineOnConnect: false });
  }
  async start() {
    if (this.started) return { state: this.connectionState, alreadyStarted: true };
    if (!this.sessionClaimed) { claimSession(this.employee.id, this.sessionDir); this.sessionClaimed = true; }
    this.started = true; this._setState(CONNECTION_STATES.CONNECTING);
    try {
      this.sessionInspection = await inspectSessionDir(this.sessionDir);
      assertSessionStartable(this.sessionInspection);
      const baileys = this._loadBaileys();
      const auth = await baileys.useMultiFileAuthState(this.sessionDir);
      this.saveCreds = auth.saveCreds; this.authState = auth.state;
      this.authInspection = classifyCreds(this.authState?.creds);
      assertSessionStartable(this.authInspection);
      if (this.authState?.creds?.account) {
        restoreAccountBytes(this.authState.creds.account);
        this.authInspection = classifyCreds(this.authState.creds);
        assertSessionStartable(this.authInspection);
      }
      if (this.sessionInspection.state !== this.authInspection.state) throw new Error('WhatsApp session changed during startup; refusing to continue.');
      if (this.deliveryLedger) {
        const held = await this.deliveryLedger.holdPending(this.employee.id);
        if (held.held > 0) this.logger?.warn?.('[' + this.employee.id + '] Held ' + held.held + ' old pending WhatsApp delivery record(s) for manual review. Nothing was resent.');
      }
      this.socket = this._createSocket(baileys, auth.state);
      this._observePairingHandshake(this.socket);
      this._listen('creds.update', () => { Promise.resolve(this.saveCreds?.()).catch(e => this.logger?.error?.('Failed to persist WhatsApp credentials:', e.message)); });
      this._listen('connection.update', update => this._onConnectionUpdate(update, baileys));
      this._listen('messages.upsert', payload => this._handleUpsert(payload));
      return { state: this.connectionState, alreadyStarted: false };
    } catch (error) { this._setState(CONNECTION_STATES.ERROR); this.started = false; releaseSession(this.employee.id, this.sessionDir); this.sessionClaimed = false; throw error; }
  }
  _onConnectionUpdate(update, baileys) {
    if (update?.connection === 'open') {
      this.reconnectAttempts = 0;
      this._setState(CONNECTION_STATES.CONNECTED);
      this.logger?.info?.('[' + this.employee.id + '] WhatsApp CONNECTED. Phone notifications and manual replies remain enabled; automatic read receipts are not used.');
      this.pendingRecovery = this._prepareConnection().catch(error => {
        this.logger?.error?.('WhatsApp pending delivery review failed:', error.message);
      });
      this.pendingResume = this.pendingRecovery;
      return;
    }
    if (update?.connection !== 'close') return;
    const disconnectError = update?.lastDisconnect?.error;
    const statusCode = disconnectError?.output?.statusCode;
    this.logger?.warn?.('WhatsApp connection closed:', {
      statusCode: statusCode ?? null,
      message: disconnectError?.message || 'Unknown disconnect reason',
      reason: disconnectError?.data?.reason || disconnectError?.output?.payload?.message || null
    });
    const loggedOutCode = baileys?.DisconnectReason?.loggedOut ?? 401;
    if (statusCode === loggedOutCode || statusCode === 401 || statusCode === 403) { this._clearReconnectTimer(); this._setState(CONNECTION_STATES.LOGGED_OUT); return; }
    if (this.reconnectAttempts >= this.maxReconnectAttempts) { this._setState(CONNECTION_STATES.ERROR); return; }
    this.reconnectAttempts++;
    const delay = this.baseReconnectDelayMs * (2 ** (this.reconnectAttempts - 1));
    this._setState(CONNECTION_STATES.RECONNECTING);
    this._clearReconnectTimer();
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started || this.connectionState === CONNECTION_STATES.STOPPED || this.connectionState === CONNECTION_STATES.LOGGED_OUT) return;
      this._reconnect().catch(error => { this.logger?.error?.('WhatsApp reconnect failed:', error.message); this._setState(CONNECTION_STATES.ERROR); });
    }, delay);
  }
  _detachListeners() {
    if (this.socket?.ev) for (const [event, handler] of this.handlers) {
      if (typeof this.socket.ev.off === 'function') this.socket.ev.off(event, handler);
      else if (typeof this.socket.ev.removeListener === 'function') this.socket.ev.removeListener(event, handler);
    }
    this.handlers = [];
  }
  async _reconnect() {
    if (!this.started) return;
    const baileys = this._loadBaileys();
    const sessionInspection = await inspectSessionDir(this.sessionDir);
    assertSessionStartable(sessionInspection);
    const auth = await baileys.useMultiFileAuthState(this.sessionDir);
    let authInspection = classifyCreds(auth.state?.creds);
    assertSessionStartable(authInspection);
    if (auth.state?.creds?.account) {
      restoreAccountBytes(auth.state.creds.account);
      authInspection = classifyCreds(auth.state.creds);
      assertSessionStartable(authInspection);
    }
    if (sessionInspection.state !== authInspection.state) throw new Error('WhatsApp session changed during reconnect; refusing to continue.');
    this.sessionInspection = sessionInspection; this.authInspection = authInspection;
    this.saveCreds = auth.saveCreds; this.authState = auth.state;
    this._detachListeners();
    this.cancelPairingHandshakeWait?.(new Error('WhatsApp socket replaced during reconnect.'));
    try { await this.socket?.end?.(new Error('Reconnecting WhatsApp socket')); } catch {}
    this.socket = this._createSocket(baileys, auth.state);
    this._observePairingHandshake(this.socket);
    this._listen('creds.update', () => { Promise.resolve(this.saveCreds?.()).catch(e => this.logger?.error?.('Failed to persist WhatsApp credentials:', e.message)); });
    this._listen('connection.update', update => this._onConnectionUpdate(update, baileys));
    this._listen('messages.upsert', payload => this._handleUpsert(payload));
    this._setState(CONNECTION_STATES.CONNECTING);
  }
  _observePairingHandshake(socket) {
    const transport = socket?.ws;
    this.pairingHandshakePromise = new Promise((resolve, reject) => {
      if (!transport || typeof transport.once !== 'function') {
        reject(new Error('The active WhatsApp socket cannot expose its handshake event safely.'));
        return;
      }

      let settled = false;
      let graceTimer;
      const cleanup = () => {
        if (graceTimer !== undefined) this.timers.clearTimeout(graceTimer);
        transport.removeListener?.('frame', onFrame);
        transport.removeListener?.('close', onClose);
        transport.removeListener?.('error', onClose);
        if (this.cancelPairingHandshakeWait === cancel) this.cancelPairingHandshakeWait = null;
      };
      const finish = error => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onFrame = () => {
        // Baileys 6.7.24 emits the initial server handshake frame on this EventEmitter.
        // Defer its own frame processing, then allow the async Noise handshake to settle.
        setImmediate(() => {
          if (!this.started || this.socket !== socket || this.connectionState !== CONNECTION_STATES.CONNECTING) {
            finish(new Error('WhatsApp connection changed before pairing became ready.'));
            return;
          }
          if (transport.isOpen === false) {
            finish(new Error('WhatsApp transport closed before pairing became ready.'));
            return;
          }
          graceTimer = this.timers.setTimeout(() => {
            if (!this.started || this.socket !== socket || this.connectionState !== CONNECTION_STATES.CONNECTING || transport.isOpen === false) {
              finish(new Error('WhatsApp connection changed during handshake readiness grace period.'));
              return;
            }
            finish();
          }, this.pairingHandshakeGraceMs);
        });
      };
      const onClose = error => finish(new Error(`WhatsApp connection closed before pairing became ready: ${error?.message || 'connection closed'}`));
      const cancel = error => finish(error || new Error('Pairing readiness wait cancelled.'));
      this.cancelPairingHandshakeWait = cancel;
      transport.once('frame', onFrame);
      transport.once('close', onClose);
      transport.once('error', onClose);
    });
    // A socket can close before the operator asks for a pairing code.
    // Mark the rejection as handled; requestPairingCode still awaits and reports it.
    this.pairingHandshakePromise.catch(() => {});
  }

  async _waitForPairingReadiness(socket) {
    if (typeof socket.waitForSocketOpen !== 'function') {
      throw new Error('The active WhatsApp socket cannot confirm transport readiness.');
    }
    if (!this.pairingHandshakePromise) {
      throw new Error('WhatsApp handshake readiness is unavailable; refusing to request a pairing code.');
    }

    const timeoutMs = this.pairingReadyTimeoutMs;
    let timeout;
    try {
      await Promise.race([
        Promise.all([socket.waitForSocketOpen(), this.pairingHandshakePromise]),
        new Promise((_, reject) => {
          timeout = this.timers.setTimeout(
            () => reject(new Error(`Timed out waiting for WhatsApp pairing readiness after ${timeoutMs}ms.`)),
            timeoutMs
          );
        })
      ]);
    } catch (error) {
      this.cancelPairingHandshakeWait?.(error);
      throw error;
    } finally {
      if (timeout !== undefined) this.timers.clearTimeout(timeout);
    }

    if (!this.started || this.socket !== socket || this.connectionState !== CONNECTION_STATES.CONNECTING) {
      throw new Error('WhatsApp connection is not ready for pairing.');
    }
    if (socket.ws?.isOpen === false) {
      throw new Error('WhatsApp transport is closed; refusing to request a pairing code.');
    }
  }

  async requestPairingCode(phoneNumber) {
    if (!this.started || !this.socket) throw new Error('Start the WhatsApp adapter before requesting a pairing code.');
    assertPairingAllowed(this.sessionInspection, this.authState?.creds);
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(digits)) throw new TypeError('Provide a valid international phone number with 8-15 digits.');
    if (typeof this.socket.requestPairingCode !== 'function') throw new Error('The active WhatsApp socket does not support pairing codes.');
    const socket = this.socket;
    await this._waitForPairingReadiness(socket);
    if (!this.started || this.socket !== socket || this.connectionState !== CONNECTION_STATES.CONNECTING) {
      throw new Error('WhatsApp connection is not ready for pairing.');
    }
    return socket.requestPairingCode(digits);
  }
  _extractMessageText(message) {
    const body = message?.message || {};
    return body.conversation ||
      body.extendedTextMessage?.text ||
      body.imageMessage?.caption ||
      body.videoMessage?.caption ||
      body.documentMessage?.caption ||
      null;
  }

  _logMessage(direction, customerId, text, messageId) {
    if (!this.logMessages) return;
    if (messageId) {
      const key = direction + ':' + messageId;
      if (this.loggedMessageKeys.has(key)) return;
      this.loggedMessageKeys.add(key);
      if (this.loggedMessageKeys.size > 10000) this.loggedMessageKeys.delete(this.loggedMessageKeys.values().next().value);
    }
    const timestamp = new Date().toISOString();
    const sender = typeof customerId === 'string' ? customerId : 'unknown-sender';
    const printable = typeof text === 'string' ? text : '[non-text message]';
    const line = '[' + timestamp + '] [' + this.employee.id + '] [' + direction + '] [' + sender + '] ' + JSON.stringify(printable);
    const output = this.logger?.info || this.logger?.log;
    output?.call(this.logger, line);
  }

  _handleUpsert(payload) {
    const eventType = payload?.type;
    const messages = payload?.messages || [];
    this.logger?.info?.('[' + this.employee.id + '] WhatsApp UPSERT received: type=' + String(eventType || 'unknown') + ', count=' + messages.length + '.');
    const tasks = [];
    for (const message of messages) {
      const customerId = message?.key?.remoteJid;
      const messageId = message?.key?.id;
      const text = this._extractMessageText(message);

      if (message?.key?.fromMe) {
        if (messageId && this.botOutboundMessageIds.has(messageId)) {
          this.botOutboundMessageIds.delete(messageId);
          continue;
        }
        this._logMessage('MANUAL OUTBOUND', customerId, text || '[non-text message]', messageId);
        continue;
      }

      if (eventType === 'append') {
        this._logMessage('HISTORY — NOT AUTO-REPLIED', customerId, text || '[non-text message]', messageId);
        continue;
      }

      if (eventType !== 'notify') {
        this._logMessage('IGNORED EVENT TYPE — NOT AUTO-REPLIED', customerId, text || String(eventType || 'unknown'), messageId);
        continue;
      }

      tasks.push(this._handleMessage(message, { requireConnected: true })
        .catch(error => this.logger?.error?.('WhatsApp message handler failed:', error.message)));
    }
    return Promise.all(tasks);
  }

  async _prepareConnection() {
    if (!this.deliveryLedger) return { held: 0, needsReview: 0 };
    const held = await this.deliveryLedger.holdPending(this.employee.id);
    const records = await this.deliveryLedger.list(this.employee.id);
    const needsReview = records.filter(record => record.status === 'NEEDS_REVIEW').length;
    if (held.held > 0 || needsReview > 0) {
      this.logger?.warn?.('[' + this.employee.id + '] Pending delivery review: ' + needsReview + ' record(s) held. No historical reply will be sent automatically.');
    }
    return { held: held.held, needsReview };
  }

  async _processWithLedger({ messageId, customerId, text }) {
    const record = await this.deliveryLedger.begin({ employeeId: this.employee.id, messageId, customerId, inboundText: text });
    if (record.status === 'COMPLETED' || record.status === 'SEND_UNCERTAIN' || record.status === 'NEEDS_REVIEW') return true;
    if (record.status === 'SENT_PENDING_SAVE') { await this.deliveryLedger.complete(this.employee.id, messageId); return true; }
    let reply = record.replyText;
    if (record.status === 'PROCESSING') {
      if (!this.groqClient || typeof this.groqClient.complete !== 'function') throw new Error('Groq client is not configured.');
      reply = await this.groqClient.complete({ employeeId: this.employee.id, customerId, text, systemPrompt: this.employee.config?.instructions?.systemPrompt });
      if (typeof reply !== 'string' || !reply.trim()) return false;
      await this.deliveryLedger.saveReply(this.employee.id, messageId, reply);
    }
    if (typeof reply !== 'string' || !reply.trim()) throw new Error('Delivery ledger has no saved reply for a sendable message.');
    // A disconnect/stop before the send boundary is safe to retry after the next open event.
    if (!this.started || this.connectionState !== CONNECTION_STATES.CONNECTED) return false;
    // Persist uncertainty BEFORE calling WhatsApp: a timeout or process crash must never trigger an automatic duplicate send.
    await this.deliveryLedger.markSendUncertain(this.employee.id, messageId);
    // No await between this check and sendMessage: if the adapter stopped before the call, restore the known-unsent reply.
    if (!this.started || this.connectionState !== CONNECTION_STATES.CONNECTED) {
      await this.deliveryLedger.resolveUncertain(this.employee.id, messageId, 'confirmed_not_sent');
      return false;
    }
    const sentMessage = await this.socket.sendMessage(customerId, { text: reply });
    if (sentMessage?.key?.id) this.botOutboundMessageIds.add(sentMessage.key.id);
    this._logMessage('BOT OUTBOUND', customerId, reply, sentMessage?.key?.id || ('reply-to-' + messageId));
    await this.deliveryLedger.markSentPendingSave(this.employee.id, messageId);
    await this.deliveryLedger.complete(this.employee.id, messageId);
    return true;
  }
  _enqueueCustomer(customerId, handler) {
    const previous = this.customerQueues.get(customerId) || Promise.resolve();
    const task = previous.catch(() => {}).then(handler);
    this.customerQueues.set(customerId, task);
    return task.finally(() => { if (this.customerQueues.get(customerId) === task) this.customerQueues.delete(customerId); });
  }
  async _handleMessage(message, { requireConnected = false } = {}) {
    if (!message?.message) return false;
    const customerId = message?.key?.remoteJid;
    const id = message?.key?.id;
    const text = message.message.conversation || message.message.extendedTextMessage?.text;

    if (message?.key?.fromMe) {
      if (id && this.botOutboundMessageIds.has(id)) {
        this.botOutboundMessageIds.delete(id);
        return false;
      }
      this._logMessage('MANUAL OUTBOUND', customerId, this._extractMessageText(message) || '[non-text message]', id);
      return false;
    }

    if (typeof customerId !== 'string') return false;
    // Baileys 6.7.24 exposes senderPn/senderLid; remoteJidAlt was added in a later 6.x line.
    // Use every available identity so a phone-number allowlist also matches LID-addressed DMs.
    const alternateSenderId = message?.key?.remoteJidAlt;
    const senderPn = message?.key?.senderPn;
    const senderLid = message?.key?.senderLid;
    const senderIds = [...new Set([customerId, alternateSenderId, senderPn, senderLid].filter(value => typeof value === 'string' && value))];
    const logSender = senderPn || alternateSenderId || customerId;
    if (customerId.endsWith('@g.us') || customerId.endsWith('@broadcast') || customerId === 'status@broadcast') {
      this._logMessage('IGNORED GROUP/BROADCAST', logSender, text || '[non-text message]', id);
      return false;
    }

    const displayText = typeof text === 'string' && text.trim() ? text : '[non-text message]';
    if (senderIds.some(senderId => this.blockedSenders.has(senderId))) {
      this._logMessage('BLOCKED INBOUND — NOT PROCESSED', logSender, displayText, id);
      return false;
    }
    if (this.allowedSenders && !senderIds.some(senderId => this.allowedSenders.has(senderId))) {
      this._logMessage('FILTERED INBOUND — NOT ALLOWED', logSender, displayText, id);
      return false;
    }

    this._logMessage(text ? 'INBOUND' : 'INBOUND NON-TEXT — NOT AUTO-REPLIED', logSender, displayText, id);
    if (typeof text !== 'string' || !text.trim()) return false;

    if (requireConnected) {
      if (this.pendingRecovery) await this.pendingRecovery;
      if (!this.started || this.connectionState !== CONNECTION_STATES.CONNECTED) {
        this._logMessage('NOT AUTO-REPLIED — WHATSAPP NOT CONNECTED', customerId, text, id);
        return false;
      }
    }

    if (this.deliveryLedger && (typeof id !== 'string' || !id.trim())) {
      this.logger?.warn?.('Skipping WhatsApp message without a stable message ID; durable delivery cannot be guaranteed.');
      return false;
    }

    if (!this.deliveryLedger && id) {
      const dedupeKey = this.employee.id + ':' + id;
      if (this.seenMessageKeys.has(dedupeKey)) return true;
      this.seenMessageKeys.add(dedupeKey);
      if (this.seenMessageKeys.size > 5000) this.seenMessageKeys.delete(this.seenMessageKeys.values().next().value);
    }

    return this._enqueueCustomer(customerId, async () => {
      if (this.deliveryLedger) {
        const existing = await this.deliveryLedger.get(this.employee.id, id);
        if (existing) {
          this.logger?.info?.('[' + this.employee.id + '] Duplicate/previous WhatsApp message ignored; ledger status=' + existing.status + '. No historical reply was regenerated or resent.');
          return true;
        }
        return this._processWithLedger({ messageId: id, customerId, text });
      }
      if (!this.groqClient || typeof this.groqClient.complete !== 'function') throw new Error('Groq client is not configured.');
      const reply = await this.groqClient.complete({ employeeId: this.employee.id, customerId, text, systemPrompt: this.employee.config?.instructions?.systemPrompt });
      if (typeof reply === 'string' && reply.trim()) {
        const sentMessage = await this.socket.sendMessage(customerId, { text: reply });
        if (sentMessage?.key?.id) this.botOutboundMessageIds.add(sentMessage.key.id);
        this._logMessage('BOT OUTBOUND', customerId, reply, sentMessage?.key?.id || ('reply-' + id));
      }
      return true;
    });
  }
  _clearReconnectTimer() { if (this.reconnectTimer !== null) { this.timers.clearTimeout(this.reconnectTimer); this.reconnectTimer = null; } }
  async stop() {
    this.started = false; this._clearReconnectTimer(); this.cancelPairingHandshakeWait?.(new Error('WhatsApp adapter stopped before pairing readiness.')); this._detachListeners();
    try { await this.socket?.end?.(); } catch (error) { this.logger?.warn?.('WhatsApp socket close failed:', error.message); }
    this.socket = null; this._setState(CONNECTION_STATES.STOPPED); releaseSession(this.employee.id, this.sessionDir); this.sessionClaimed = false;
    return { state: this.connectionState };
  }
}
module.exports = { WhatsAppAdapter, CONNECTION_STATES };
