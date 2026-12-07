//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import Collations from '../../../lib/const/collations.js';
import Iconv from 'iconv-lite';
import ConnOptions from '../../../lib/config/connection-options.js';
import ConnectionInformation from '../../../lib/misc/connection-information.js';
import * as Utils from '../../../lib/misc/utils.js';
import { getMbRecognizer, escapeMb } from '../../../lib/misc/charset-mb.js';

// Escaping under big5 / gbk / sjis / cp932 / gb18030 / gb2312, checked against the SERVER's definition
// of the charsets (strings/ctype-*.c), not the connector's recognizer: a lead byte the
// connector takes for a head but the server reads alone (big5 0xFA-0xFE, CONJS-379) lets an
// inserted 0x5C be eaten as an escape and a bare quote end the literal.
// Also for strings (CONJS-380): the encoder (iconv-lite's big5 is Big5-HKSCS) produces sequences
// the server reads as single bytes, so the escape must be applied to the encoded bytes.
// Same for gb2312, which iconv-lite encodes as its superset GBK: a character that is not in gb2312
// is sent as two bytes the server reads one by one, the second possibly being a backslash.
// The quote is doubled, never backslash-escaped, so the literal must also hold for a server that
// runs with NO_BACKSLASH_ESCAPES while the connector believes it does not (status not yet read).

const QUOTE = 0x27;
const SLASH = 0x5c;

// server-side lexer definitions (strings/ctype-big5.c, ctype-gbk.c, ctype-sjis.c, ctype-cp932.c,
// ctype-gb2312.c;
// gb18030 as in MySQL ctype-gb18030.cc)
const SERVER = {
  big5: {
    head: (b) => b >= 0xa1 && b <= 0xf9,
    len: (w, i) => ((w[i + 1] >= 0x40 && w[i + 1] <= 0x7e) || (w[i + 1] >= 0xa1 && w[i + 1] <= 0xfe) ? 2 : 1)
  },
  gbk: {
    head: (b) => b >= 0x81 && b <= 0xfe,
    len: (w, i) => ((w[i + 1] >= 0x40 && w[i + 1] <= 0x7e) || (w[i + 1] >= 0x80 && w[i + 1] <= 0xfe) ? 2 : 1)
  },
  sjis: {
    head: (b) => (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc),
    len: (w, i) => ((w[i + 1] >= 0x40 && w[i + 1] <= 0x7e) || (w[i + 1] >= 0x80 && w[i + 1] <= 0xfc) ? 2 : 1)
  },
  gb18030: {
    head: (b) => b >= 0x81 && b <= 0xfe,
    len: (w, i) => {
      const t = w[i + 1];
      if ((t >= 0x40 && t <= 0x7e) || (t >= 0x80 && t <= 0xfe)) return 2;
      if (t >= 0x30 && t <= 0x39 && w[i + 2] >= 0x81 && w[i + 2] <= 0xfe && w[i + 3] >= 0x30 && w[i + 3] <= 0x39)
        return 4;
      return 1;
    }
  },
  gb2312: {
    head: (b) => b >= 0xa1 && b <= 0xf7,
    len: (w, i) => (w[i + 1] >= 0xa1 && w[i + 1] <= 0xfe ? 2 : 1)
  }
};
SERVER.cp932 = SERVER.sjis;

/**
 * true when the server lexer meets a quote that ends the literal before the end of wire.
 * A doubled quote is a quote of the value whatever the mode; a backslash escapes the next byte
 * unless the server runs with NO_BACKSLASH_ESCAPES.
 */
export function serverFindsBareQuote(wire, charset, noBackslashEscapes = false) {
  const lex = SERVER[charset];
  let i = 0;
  while (i < wire.length) {
    const b = wire[i];
    if (lex.head(b) && i + 1 < wire.length) {
      i += lex.len(wire, i);
      continue;
    }
    if (b === SLASH && !noBackslashEscapes) {
      i += 2;
      continue;
    }
    if (b === QUOTE) {
      if (wire[i + 1] !== QUOTE) return true;
      i += 2;
      continue;
    }
    i++;
  }
  return false;
}

/** the literal holds whether or not the server really runs with NO_BACKSLASH_ESCAPES */
const breaksOut = (wire, charset) =>
  serverFindsBareQuote(wire, charset, false) || serverFindsBareQuote(wire, charset, true);

export function makeOut(charset) {
  const opts = Object.assign(new EventEmitter(), {
    collation: Collations.fromCharset(charset),
    debug: false,
    maxAllowedPacket: 16777216
  });
  const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
  out.pos = 4;
  return out;
}

export const wireOf = (out, write) => {
  const start = out.pos;
  write();
  return Buffer.from(out.buf.subarray(start, out.pos));
};

export const CHARSETS = ['big5', 'gbk', 'sjis', 'cp932', 'gb18030', 'gb2312'];
const TAIL = Buffer.from(' OR 1=1 -- ', 'latin1');

describe('multibyte charset escaping against the server lexer', () => {
  for (const charset of CHARSETS) {
    test(`${charset}: every lead byte followed by 0x5C 0x27 stays inside the literal (Buffer)`, () => {
      const out = makeOut(charset);
      const bad = [];
      for (let lead = 0x80; lead <= 0xff; lead++) {
        const attack = Buffer.concat([Buffer.from([lead, SLASH, QUOTE]), TAIL]);
        const wire = wireOf(out, () => out.writeBufferEscape(attack));
        if (breaksOut(wire, charset)) bad.push(lead.toString(16));
        out.pos = 4;
      }
      assert.deepEqual(bad, [], `${charset}: injecting lead bytes`);
    });

    test(`${charset}: every lead byte followed by 0x27 stays inside the literal (Buffer)`, () => {
      const out = makeOut(charset);
      const bad = [];
      for (let lead = 0x80; lead <= 0xff; lead++) {
        const wire = wireOf(out, () => out.writeBufferEscape(Buffer.concat([Buffer.from([lead, QUOTE]), TAIL])));
        if (breaksOut(wire, charset)) bad.push(lead.toString(16));
        out.pos = 4;
      }
      assert.deepEqual(bad, [], `${charset}: injecting lead bytes`);
    });

    test(`${charset}: every encodable character followed by a quote stays inside the literal (string)`, () => {
      const out = makeOut(charset);
      const opts = new ConnOptions({});
      const info = new ConnectionInformation(opts);
      info.status = 0;
      info.collation = Collations.fromCharset(charset);
      const bad = [];
      const badEscape = [];
      for (let cp = 0x80; cp < 0x10000; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const ch = String.fromCharCode(cp);
        const enc = Iconv.encode(ch, charset);
        // not encodable: iconv replaces by '?'
        if (enc.length === 1 && enc[0] === 0x3f) continue;
        const str = ch + "' OR 1=1 -- ";
        // parameter of a text-protocol query: quotes included
        const wire = wireOf(out, () => out.writeStringEscapeQuote(str));
        if (breaksOut(wire.subarray(1, wire.length - 1), charset)) bad.push(cp.toString(16));
        out.pos = 4;
        // escape(): the application sends the returned string, encoded with the session charset
        const escaped = Iconv.encode(Utils.escape(opts, info, str), charset);
        if (breaksOut(escaped.subarray(1, escaped.length - 1), charset)) badEscape.push(cp.toString(16));
      }
      assert.deepEqual(bad, [], `${charset}: injecting code points in query parameter`);
      assert.deepEqual(badEscape, [], `${charset}: injecting code points in escape()`);
    });

    test(`${charset}: escape() gives the same bytes as the parameter escaping`, () => {
      const out = makeOut(charset);
      const opts = new ConnOptions({});
      const info = new ConnectionInformation(opts);
      info.status = 0;
      info.collation = Collations.fromCharset(charset);
      for (const str of ["a'b", 'a\\b', "\u56ed'x", '\u4e00"\\\u0000z', "\u011a'", "日本語の'テスト\\", 'plain']) {
        const wire = wireOf(out, () => out.writeStringEscapeQuote(str));
        out.pos = 4;
        // escape() still backslashes the double quote, which the writer no longer does: the one
        // accepted difference, a double quote needing no escaping inside a single-quoted literal
        assert.equal(
          Utils.escape(opts, info, str).replace(/\\"/g, '"'),
          Iconv.decode(wire, charset),
          JSON.stringify(str)
        );
      }
    });
  }

  test('escapeMb(): valid multibyte character verbatim, lone head and specials escaped', () => {
    const mb = getMbRecognizer('big5');
    assert.deepEqual([...escapeMb(mb, Buffer.from([0xa1, 0x5c, QUOTE]))], [0xa1, 0x5c, QUOTE, QUOTE]);
    assert.deepEqual([...escapeMb(mb, Buffer.from([0xfa, 0x5c, QUOTE]))], [0xfa, SLASH, SLASH, QUOTE, QUOTE]);
    assert.deepEqual([...escapeMb(mb, Buffer.from('a"b\0'))], [0x61, SLASH, 0x22, 0x62, SLASH, 0x00]);
    assert.deepEqual([...escapeMb(mb, Buffer.from([0xa1]))], [SLASH, 0xa1]);
    assert.deepEqual([...escapeMb(mb, Buffer.from('ab'))], [0x61, 0x62]);
  });

  test('gb2312: characters iconv encodes as GBK only are escaped as the single bytes the server reads', () => {
    const out = makeOut('gb2312');
    // U+4E57 -> 81 5C: 0x81 is not a gb2312 head, 0x5C is a backslash for the server
    assert.deepEqual(
      [...wireOf(out, () => out.writeStringEscapeQuote("\u4e57'"))],
      [QUOTE, 0x81, SLASH, SLASH, QUOTE, QUOTE, QUOTE]
    );
    // U+2010 -> A9 5C: 0xA9 is a gb2312 head, but 0x5C is not a gb2312 trail
    assert.deepEqual(
      [...wireOf(out, () => out.writeStringEscapeQuote("\u2010'"))],
      [QUOTE, SLASH, 0xa9, SLASH, SLASH, QUOTE, QUOTE, QUOTE]
    );
    // U+4E00 -> D2 BB, a gb2312 character, is not altered
    assert.deepEqual(
      [...wireOf(out, () => out.writeStringEscapeQuote("\u4e00'"))],
      [QUOTE, 0xd2, 0xbb, QUOTE, QUOTE, QUOTE]
    );
  });

  test('big5: lead bytes 0xFA-0xFE are single bytes, as for the server', () => {
    const mb = getMbRecognizer('big5');
    for (let lead = 0xfa; lead <= 0xfe; lead++) assert.isFalse(mb.isHead(lead), lead.toString(16));
    assert.isTrue(mb.isHead(0xf9));
    assert.isTrue(mb.isHead(0xa1));
  });
});
