import { WebSocketServer } from 'ws';

// Commands that change document content. Only these are gated on the document
// pin, so read-only inspection and viewport moves never fail closed.
const MUTATING = new Set([
  'createSlide', 'clearSlide', 'createNode', 'setProperties', 'deleteNode',
  'cloneNode', 'reparentNode', 'groupNodes', 'ungroupNode', 'setText',
  'setTextRangeStyle', 'createSlideRow', 'duplicateSlide', 'deleteSlide',
  'deleteSlideRow', 'reorderSlides', 'moveSlideToRow', 'setSlideTransition',
  'setSlideSkipped', 'setSlideTheme', 'createTable', 'setCellContent',
  'insertTableRow', 'insertTableColumn', 'deleteTableRow', 'deleteTableColumn',
  'createShapeWithText', 'createGif', 'createVideo', 'replaceMedia',
  'createNodeFromSvg', 'placeImage', 'renderHtml', 'batch', 'runScript'
]);

export function isMutating(cmd) {
  return MUTATING.has(cmd);
}

export class Bridge {
  constructor(options = {}) {
    this.port = options.port !== undefined ? options.port : 3055;
    this._ws = null;
    this._wss = null;
    this._editorType = null;
    this._documentName = null;
    this._pinnedDocument = null;
    this._pending = new Map();
    // Ids whose caller already gave up. The plugin keeps working after a
    // timeout, so its late reply must be recognised rather than silently
    // dropped as an unknown id.
    this._abandoned = new Map();
    this._reqCounter = 0;
    this._started = false;
    this._startError = null;
    this._bindSettled = Promise.resolve();
    this._refusedCount = 0;
  }

  _ensureStarted() {
    if (this._started) return;
    this._started = true;
    try {
      const wss = new WebSocketServer({ port: this.port });
      this._wss = wss;
      wss.on('connection', (ws) => this._onConnection(ws));
      wss.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          this._startError = `Port ${this.port} already in use by another bridge, usually another Claude session's. Stop that one and call start_session again, or set FIGMA_WS_PORT and restart.`;
          console.error(`[bridge] ${this._startError}`);
        } else {
          console.error('[bridge] WebSocket server error:', err.message);
        }
      });
      this._bindSettled = new Promise((resolve) => {
        wss.once('listening', resolve);
        wss.once('error', resolve);
      });
      console.error(`[bridge] WebSocket server binding ws://localhost:${this.port}`);
    } catch (err) {
      this._startError = err.message;
      this._bindSettled = Promise.resolve();
      console.error('[bridge] Failed to start:', err.message);
    }
  }

  // A second plugin instance in a different file used to take over the single
  // connection slot, and the evicted instance reconnected forever on a backoff,
  // so two open files traded the slot indefinitely and commands landed in
  // whichever file happened to hold it. Now the incumbent wins and the
  // newcomer is refused with a reason it can display.
  _onConnection(ws) {
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        console.error('[bridge] Failed to parse message:', e.message);
        return;
      }

      if (msg.type === 'hello') {
        const incoming = msg.documentName;
        const holderLive = this._ws && this._ws !== ws && this._ws.readyState === 1;

        if (holderLive && this._documentName && incoming !== this._documentName) {
          this._refusedCount++;
          console.error(`[bridge] REFUSED "${incoming}": "${this._documentName}" already holds the connection`);
          try {
            ws.send(JSON.stringify({
              type: 'refused',
              reason: `This bridge is already connected to "${this._documentName}". Close that file's plugin panel first, then reopen this one.`
            }));
          } catch {}
          ws.close(4001, 'document-conflict');
          return;
        }

        // Same document reconnecting, or the slot is free. Retire the incumbent
        // explicitly so its close handler cannot null out the new state.
        if (holderLive) {
          const old = this._ws;
          this._ws = null;
          try { old.close(4002, 'superseded'); } catch {}
        }

        this._ws = ws;
        this._editorType = msg.editorType;
        this._documentName = incoming;
        console.error(`[bridge] Plugin connected: ${incoming} (${msg.editorType})`);
        return;
      }

      if (!msg.id) return;

      if (this._pending.has(msg.id)) {
        const { resolve, reject, timer, cmd } = this._pending.get(msg.id);
        clearTimeout(timer);
        this._pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message);
          err.code = msg.error.code;
          reject(err);
        } else {
          // Every write names the file it landed in, so a wrong-file write is
          // visible in the very first result instead of ten slides later.
          if (isMutating(cmd) && msg.result && typeof msg.result === 'object'
              && !Array.isArray(msg.result) && msg.result.document === undefined) {
            msg.result.document = this._documentName;
          }
          resolve(msg.result);
        }
        return;
      }

      const abandoned = this._abandoned.get(msg.id);
      if (abandoned) {
        this._abandoned.delete(msg.id);
        console.error(`[bridge] Late reply for timed-out ${abandoned.cmd} (${msg.id}): it ${msg.error ? 'failed' : 'SUCCEEDED'} after the caller gave up`);
      }
    });

    ws.on('close', () => {
      if (this._ws === ws) {
        console.error('[bridge] Plugin disconnected');
        this._ws = null;
        this._editorType = null;
        this._documentName = null;
        for (const [, { reject, timer }] of this._pending) {
          clearTimeout(timer);
          const err = new Error('Plugin disconnected');
          err.code = 'NOT_CONNECTED';
          reject(err);
        }
        this._pending.clear();
      }
    });

    ws.on('error', (err) => {
      console.error('[bridge] WebSocket error:', err.message);
    });
  }

  isConnected() {
    return this._ws !== null && this._ws.readyState === 1;
  }

  // Bind without waiting for a status round-trip, so the port is listening
  // before anyone opens the plugin panel.
  listen() {
    this._ensureStarted();
    return { started: this._started, port: this.port, error: this._startError };
  }

  // Every session's bridge binds at startup, so the one that lost the port
  // stayed failed for the life of its process even after the winner was gone.
  // An explicit start is the moment to try the port again.
  async start() {
    if (this._startError) {
      this._started = false;
      this._startError = null;
      this._wss = null;
    }
    this._ensureStarted();
    await this._bindSettled;
    return this.status();
  }

  // Live, not the handshake cache. The cached name was previously reported as
  // if it were current, which let an agent believe it was pointed at one file
  // while commands executed against another.
  async status() {
    if (this._startError) return { started: false, connected: false, error: this._startError };
    if (!this._started) {
      return { started: false, connected: false, note: 'WebSocket server not yet started. Use start_session to initialize.' };
    }
    const base = {
      started: true,
      connected: this.isConnected(),
      port: this.port,
      pinnedDocument: this._pinnedDocument,
      refusedConnections: this._refusedCount
    };
    if (!this.isConnected()) {
      return { ...base, editorType: null, documentName: null };
    }
    try {
      const live = await this.send('getEditorInfo', {}, { timeout: 5000, skipPinCheck: true });
      this._editorType = live.editorType;
      this._documentName = live.documentName;
      return { ...base, editorType: live.editorType, documentName: live.documentName, live: true };
    } catch (err) {
      return { ...base, editorType: this._editorType, documentName: this._documentName, live: false, liveError: err.message };
    }
  }

  async pinDocument(name) {
    const live = await this.send('getEditorInfo', {}, { timeout: 5000, skipPinCheck: true });
    this._editorType = live.editorType;
    this._documentName = live.documentName;
    if (name && name !== live.documentName) {
      const err = new Error(`Cannot pin "${name}": the connected document is "${live.documentName}". Run the plugin in the file you meant.`);
      err.code = 'DOCUMENT_MISMATCH';
      throw err;
    }
    this._pinnedDocument = live.documentName;
    console.error(`[bridge] Pinned to "${this._pinnedDocument}"`);
    return { pinnedDocument: this._pinnedDocument, editorType: live.editorType };
  }

  unpinDocument() {
    this._pinnedDocument = null;
    return { pinnedDocument: null };
  }

  editorType() {
    return this._editorType;
  }

  documentName() {
    return this._documentName;
  }

  address() {
    this._ensureStarted();
    return this._wss ? this._wss.address() : null;
  }

  send(cmd, params = {}, options = {}) {
    return new Promise((resolve, reject) => {
      this._ensureStarted();
      if (this._startError) {
        const err = new Error(this._startError);
        err.code = 'NOT_CONNECTED';
        return reject(err);
      }
      if (!this.isConnected()) {
        const err = new Error('Plugin not connected. Open Figma Slides and run the FigmaSlideMCP Bridge plugin.');
        err.code = 'NOT_CONNECTED';
        return reject(err);
      }
      if (this._pinnedDocument && !options.skipPinCheck && isMutating(cmd)
          && this._documentName !== this._pinnedDocument) {
        const err = new Error(`Refusing to run "${cmd}": pinned to "${this._pinnedDocument}" but connected to "${this._documentName}". Use pin_document to retarget deliberately.`);
        err.code = 'DOCUMENT_MISMATCH';
        return reject(err);
      }

      const id = `req-${++this._reqCounter}`;
      const isExport = cmd.startsWith('export');
      const timeout = options.timeout || (isExport ? 30000 : 10000);

      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        this._abandoned.set(id, { cmd, at: Date.now() });
        const err = new Error(`Command ${cmd} timed out after ${timeout}ms. It may still have completed in Figma: re-read the document state before retrying, or you risk duplicating work.`);
        err.code = 'TIMEOUT';
        reject(err);
      }, timeout);

      this._pending.set(id, { resolve, reject, timer, cmd });
      this._ws.send(JSON.stringify({ id, cmd, params }));
    });
  }

  close() {
    for (const [, { reject, timer }] of this._pending) {
      clearTimeout(timer);
      const err = new Error('Bridge closing');
      err.code = 'NOT_CONNECTED';
      reject(err);
    }
    this._pending.clear();
    if (this._ws) this._ws.close();
    if (this._wss) this._wss.close();
  }
}
