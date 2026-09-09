import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Bridge, isMutating } from '../server/bridge.js';
import { hexToPaint, expandFills, resolveBatchRefs, pathToDataUri } from '../server/utils.js';

const near = (a, b) => Math.abs(a - b) < 1e-9;

describe('hexToPaint', () => {
  it('expands 3-digit shorthand instead of producing a NaN channel', () => {
    const p = hexToPaint('#fff');
    assert.ok(near(p.color.r, 1) && near(p.color.g, 1) && near(p.color.b, 1),
      `#fff gave ${JSON.stringify(p.color)}`);
  });

  it('expands 4-digit shorthand with alpha', () => {
    const p = hexToPaint('#f008');
    assert.ok(near(p.color.r, 1) && near(p.color.g, 0) && near(p.color.b, 0));
    assert.ok(near(p.opacity, 0x88 / 255));
  });

  it('carries 8-digit alpha as paint opacity, never inside color', () => {
    const p = hexToPaint('#f6f5f380');
    assert.ok(near(p.opacity, 0x80 / 255));
    assert.strictEqual(p.color.a, undefined);
  });

  it('keeps 6-digit values exact', () => {
    const p = hexToPaint('#f6f5f3');
    assert.ok(near(p.color.r, 0xf6 / 255));
    assert.ok(near(p.color.g, 0xf5 / 255));
    assert.ok(near(p.color.b, 0xf3 / 255));
    assert.strictEqual(p.opacity, 1);
  });

  it('rejects malformed hex loudly rather than silently', () => {
    assert.throws(() => hexToPaint('#ff'), /Invalid hex colour/);
    assert.throws(() => hexToPaint('#gggggg'), /Invalid hex colour/);
  });

  it('still round-trips through expandFills', () => {
    const [p] = expandFills('#000');
    assert.ok(near(p.color.r, 0) && near(p.color.b, 0));
  });
});

describe('resolveBatchRefs error messages', () => {
  const results = [{ result: { nodeId: 'a:1' } }];

  it('names the command and field when the field is missing', () => {
    assert.throws(
      () => resolveBatchRefs({ id: '$0.frameId' }, results),
      /command 0 returned no "frameId".*Available fields: nodeId/s
    );
  });

  it('names the command when it produced no result object', () => {
    assert.throws(
      () => resolveBatchRefs({ id: '$0.nodeId' }, [{ result: undefined }]),
      /command 0 returned no result object/
    );
  });

  it('explains a forward reference', () => {
    assert.throws(
      () => resolveBatchRefs({ id: '$3.nodeId' }, results),
      /only 1 command\(s\) have run/
    );
  });

  it('surfaces the upstream failure text', () => {
    assert.throws(
      () => resolveBatchRefs({ id: '$0.nodeId' }, [{ error: 'boom' }]),
      /command 0 failed with "boom"/
    );
  });
});

describe('pathToDataUri', () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), 'fsmcp-')); });

  it('reads a local file into a data URI', () => {
    const f = join(dir, 'x.png');
    writeFileSync(f, Buffer.from([1, 2, 3, 4]));
    const { uri, bytes, mime } = pathToDataUri(f);
    assert.strictEqual(mime, 'image/png');
    assert.strictEqual(bytes, 4);
    assert.ok(uri.startsWith('data:image/png;base64,'));
  });

  it('rejects an unsupported extension', () => {
    assert.throws(() => pathToDataUri(join(dir, 'x.txt')), /Unsupported media extension/);
  });

  it('reports an unreadable file by path', () => {
    assert.throws(() => pathToDataUri(join(dir, 'nope.png')), /Could not read media file/);
  });
});

describe('isMutating', () => {
  it('classifies writes', () => {
    for (const c of ['setText', 'createNode', 'placeImage', 'batch', 'runScript', 'deleteSlide']) {
      assert.strictEqual(isMutating(c), true, c);
    }
  });
  it('leaves reads and viewport moves alone', () => {
    for (const c of ['getEditorInfo', 'getSlideGrid', 'exportSlide', 'listVariables', 'zoomToFit', 'focusSlide']) {
      assert.strictEqual(isMutating(c), false, c);
    }
  });
});

describe('Bridge document safety', () => {
  let bridge;
  const open = async (port) => {
    const ws = new WebSocket(`ws://localhost:${port}`);
    await new Promise(r => ws.on('open', r));
    return ws;
  };
  // Answer getEditorInfo so status()/pinDocument() can complete.
  const autoReply = (ws, documentName) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.cmd === 'getEditorInfo') {
        ws.send(JSON.stringify({ id: msg.id, result: { editorType: 'slides', documentName, pageCount: 1 } }));
      }
    });
  };

  before(() => { bridge = new Bridge({ port: 0 }); bridge.start(); });
  after(() => { bridge.close(); });

  it('refuses a second plugin in a different document', async () => {
    const port = bridge.address().port;
    const a = await open(port);
    a.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Deck A' }));
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(bridge.documentName(), 'Deck A');

    const b = await open(port);
    const refusal = new Promise(r => b.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'refused') r(m);
    }));
    b.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Deck B' }));
    const msg = await refusal;

    assert.match(msg.reason, /already connected to "Deck A"/);
    // The incumbent keeps the slot: this is the whole point.
    assert.strictEqual(bridge.documentName(), 'Deck A');
    a.close(); b.close();
    await new Promise(r => setTimeout(r, 80));
  });

  it('allows the same document to reconnect', async () => {
    const port = bridge.address().port;
    const a = await open(port);
    a.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Deck A' }));
    await new Promise(r => setTimeout(r, 80));

    const b = await open(port);
    b.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Deck A' }));
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(bridge.documentName(), 'Deck A');
    assert.strictEqual(bridge.isConnected(), true);
    b.close();
    await new Promise(r => setTimeout(r, 80));
  });

  it('reports the live document rather than the handshake value', async () => {
    const port = bridge.address().port;
    const ws = await open(port);
    // Lie at handshake, tell the truth when asked live.
    autoReply(ws, 'Renamed Live');
    ws.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Stale Name' }));
    await new Promise(r => setTimeout(r, 80));

    const status = await bridge.status();
    assert.strictEqual(status.documentName, 'Renamed Live');
    assert.strictEqual(status.live, true);
    ws.close();
    await new Promise(r => setTimeout(r, 80));
  });

  it('refuses a mutating command when the pin no longer matches', async () => {
    const port = bridge.address().port;
    const ws = await open(port);
    autoReply(ws, 'Pinned Deck');
    ws.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Pinned Deck' }));
    await new Promise(r => setTimeout(r, 80));

    await bridge.pinDocument('Pinned Deck');

    // Simulate the connected file changing underneath us.
    bridge._documentName = 'Some Other Deck';
    await assert.rejects(
      () => bridge.send('setText', { nodeId: 'x', text: 'y' }),
      /Refusing to run "setText": pinned to "Pinned Deck"/
    );
    // Reads stay allowed, so inspection still works while pinned.
    bridge._documentName = 'Pinned Deck';
    bridge.unpinDocument();
    ws.close();
    await new Promise(r => setTimeout(r, 80));
  });

  it('says a timed-out command may still have completed', async () => {
    const port = bridge.address().port;
    const ws = await open(port);
    ws.send(JSON.stringify({ type: 'hello', editorType: 'slides', documentName: 'Quiet Deck' }));
    await new Promise(r => setTimeout(r, 80));
    // No auto-reply: let it time out.
    await assert.rejects(
      () => bridge.send('createNode', { type: 'TEXT' }, { timeout: 120 }),
      /may still have completed in Figma/
    );
    ws.close();
    await new Promise(r => setTimeout(r, 80));
  });
});
