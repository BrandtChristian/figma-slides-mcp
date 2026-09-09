import { readFileSync } from 'fs';
import { extname } from 'path';

// Figma colours are 0-1 floats and SOLID paints carry alpha as paint.opacity,
// never inside color. Shorthand (#rgb / #rgba) has to be expanded before
// slicing, or substring() reads half a channel and yields NaN.
const HEX_LENGTHS = new Set([3, 4, 6, 8]);

export function hexToPaint(input) {
  const hex = input.replace('#', '').trim();
  if (!HEX_LENGTHS.has(hex.length) || /[^0-9a-fA-F]/.test(hex)) {
    throw new Error(`Invalid hex colour "${input}". Expected #rgb, #rgba, #rrggbb or #rrggbbaa.`);
  }
  const full = hex.length <= 4 ? hex.split('').map(c => c + c).join('') : hex;
  const channel = (offset) => parseInt(full.substring(offset, offset + 2), 16) / 255;
  const paint = {
    type: 'SOLID',
    color: { r: channel(0), g: channel(2), b: channel(4) },
    opacity: full.length === 8 ? channel(6) : 1
  };
  return paint;
}

// Hex string, or array of hex strings and Paint objects, to a Figma Paint array
export function expandFills(fills) {
  if (!fills) return undefined;
  if (typeof fills === 'string') fills = [fills];
  if (!Array.isArray(fills)) return fills;
  return fills.map(f => (typeof f === 'string' && f.startsWith('#') ? hexToPaint(f) : f));
}

// Resolve $N.field references in batch params.
// Failure has to name the command index and the field: the previous behaviour
// interpolated a bare `undefined` into the JSON and surfaced as an anonymous
// JSON.parse syntax error, long after the actual mistake.
export function resolveBatchRefs(params, results) {
  const json = JSON.stringify(params);
  const resolved = json.replace(/"\$(\d+)\.(\w+)"/g, (match, idx, field) => {
    const i = parseInt(idx, 10);
    if (i >= results.length) {
      throw new Error(`Batch reference ${match} points at command ${i}, but only ${results.length} command(s) have run. References may only look backwards.`);
    }
    const entry = results[i];
    if (entry.error) {
      throw new Error(`Batch reference ${match} is unusable: command ${i} failed with "${entry.error}".`);
    }
    if (entry.result === undefined || entry.result === null) {
      throw new Error(`Batch reference ${match} is unusable: command ${i} returned no result object.`);
    }
    if (!(field in entry.result)) {
      const available = Object.keys(entry.result);
      throw new Error(`Batch reference ${match} is unusable: command ${i} returned no "${field}". Available fields: ${available.length ? available.join(', ') : '(none)'}.`);
    }
    return JSON.stringify(entry.result[field]);
  });
  return JSON.parse(resolved);
}

const MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
};

// The plugin fetches media by URL from its iframe, and fetch() accepts data
// URIs. So a local file becomes a data URI here rather than being marshalled
// through MCP as a JSON array of byte integers, which is unusable past a few
// hundred KB and was the only local-file route the tools previously offered.
export function pathToDataUri(path) {
  const ext = extname(path).toLowerCase();
  const mime = MEDIA_MIME[ext];
  if (!mime) {
    throw new Error(`Unsupported media extension "${ext || path}". Supported: ${Object.keys(MEDIA_MIME).join(', ')}.`);
  }
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    throw new Error(`Could not read media file "${path}": ${err.message}`);
  }
  return { uri: `data:${mime};base64,${bytes.toString('base64')}`, bytes: bytes.length, mime };
}
