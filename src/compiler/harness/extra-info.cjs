'use strict';

const FOOTER = '__SBFTR\0';
const CHUNK_NAMES = ['VAR\0', 'FLAG\0', 'SRC\0'];

function readExtraInfo(buf) {
  const len = buf.length;
  if (len < 21) return null;
  if (buf.toString('latin1', len - 8, len) !== FOOTER) return null;

  const tableStart = buf.readUInt32LE(len - 12);
  const tableEnd = len - 12;
  if (tableStart < 0 || tableStart >= tableEnd) return null;

  const info = { tableStart, codeLength: tableStart, version: null, variables: [], source: null };
  let pos = tableStart;

  while (pos < tableEnd) {
    let end = pos;
    while (end < tableEnd && buf[end] !== 0x00) end++;
    if (end >= tableEnd) return null;
    const name = buf.toString('latin1', pos, end);
    pos = end + 1;

    if (name === 'VAR') {
      const count = buf.readUInt32LE(pos);
      pos += 4;
      for (let i = 0; i < count; i++) {
        let n = pos;
        while (n < tableEnd && buf[n] !== 0x00) n++;
        if (n >= tableEnd) return null;
        info.variables.push({ name: buf.toString('latin1', pos, n), slot: buf.readUInt32LE(n + 1) });
        pos = n + 5;
      }
    } else if (name === 'FLAG') {
      if (buf[pos] !== 0x04) return null;
      info.version = buf[pos + 1] | (buf[pos + 2] << 8) | (buf[pos + 3] << 16);
      pos += 4;
    } else if (name === 'SRC') {
      const srcLen = buf.readUInt32LE(pos);
      pos += 4;
      if (pos + srcLen > tableEnd) return null;
      info.source = buf.toString('latin1', pos, pos + srcLen);
      info.sourceOffset = pos;
      info.sourceLength = srcLen;
      pos += srcLen;
    } else {
      return null;
    }
  }

  if (pos !== tableEnd) return null;
  return info;
}

function looksLikeScriptSource(text) {
  if (!text || text.indexOf('\0') !== -1) return false;
  return /\{\$(CLEO|EXTERNAL|VERSION)|^\s*(thread|goto|wait|printstring|if)\b/m.test(text);
}

function extractEmbeddedSource(buf) {
  const info = readExtraInfo(buf);
  if (info && info.source !== null && looksLikeScriptSource(info.source)) return info.source;
  return null;
}

module.exports = { readExtraInfo, extractEmbeddedSource, looksLikeScriptSource, FOOTER, CHUNK_NAMES };
