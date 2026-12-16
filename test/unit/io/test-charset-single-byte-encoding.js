//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const { assert } = require('chai');
const EventEmitter = require('events');
const PacketOutputStream = require('../../../lib/io/packet-output-stream');
const Collations = require('../../../lib/const/collations');
const ServerStatus = require('../../../lib/const/server-status');
const ConnOptions = require('../../../lib/config/connection-options');
const ConnectionInformation = require('../../../lib/misc/connection-information');
const TextEncoder = require('../../../lib/cmd/encoder/text-encoder');
const Utils = require('../../../lib/misc/utils');

// Under latin1 / ascii / binary, Node's encoder keeps the low 8 bits of each character: U+0127
// reached the server as a quote, U+015C as a backslash and U+0160 as a backtick, after the
// escaping had run on the characters (CONJS-391). A character above U+00FF has no encoding in
// those charsets and must reach the server as '?'.

const QUOTE = 0x27;
const SLASH = 0x5c;
const NBE = ServerStatus.STATUS_NO_BACKSLASH_ESCAPES;
const CHARSETS = ['latin1', 'ascii', 'binary'];
const TAIL = ' OR 1=1 -- ';

function makeOut(charset, status = 0) {
  const opts = Object.assign(new EventEmitter(), {
    collation: Collations.fromCharset(charset),
    debug: false,
    maxAllowedPacket: 16777216
  });
  const out = new PacketOutputStream(opts, { threadId: 0, status });
  out.pos = 4;
  return out;
}

function makeInfo(charset, connOpts = {}) {
  const opts = new ConnOptions(connOpts);
  const info = new ConnectionInformation(opts);
  info.status = 0;
  info.collation = Collations.fromCharset(charset);
  return { opts, info };
}

const wireOf = (out, write) => {
  const start = out.pos;
  write();
  const wire = Buffer.from(out.buf.subarray(start, out.pos));
  out.pos = 4;
  return wire;
};

/**
 * true when the server lexer meets a quote that ends the literal before the end of content.
 * A doubled quote is a quote of the value whatever the mode.
 */
function serverFindsBareQuote(content, noBackslashEscapes) {
  for (let i = 0; i < content.length; i++) {
    if (content[i] === SLASH && !noBackslashEscapes) {
      i++;
    } else if (content[i] === QUOTE) {
      if (content[i + 1] === QUOTE) i++;
      else return true;
    }
  }
  return false;
}

describe('latin1 / ascii / binary encoding of characters above U+00FF', () => {
  for (const charset of CHARSETS) {
    it(`${charset}: no character above U+00FF is truncated to another byte`, () => {
      const out = makeOut(charset);
      const bad = [];
      for (let cp = 0x100; cp < 0x10000; cp++) {
        const str = 'a' + String.fromCharCode(cp) + 'b';
        const expected = [0x61, 0x3f, 0x62];
        const param = wireOf(out, () => out.writeStringEscapeQuote(str));
        const sql = wireOf(out, () => out.writeString(str));
        const lenEncoded = wireOf(out, () => out.writeLengthEncodedString(str));
        if (
          !param.equals(Buffer.from([QUOTE, ...expected, QUOTE])) ||
          !sql.equals(Buffer.from(expected)) ||
          !out.encodeString(str).equals(Buffer.from(expected)) ||
          !lenEncoded.equals(Buffer.from([3, ...expected]))
        ) {
          bad.push(cp.toString(16));
        }
      }
      assert.deepEqual(bad, []);
    });

    it(`${charset}: characters up to U+00FF are not altered`, () => {
      const out = makeOut(charset);
      for (let cp = 0x80; cp < 0x100; cp++) {
        const str = 'a' + String.fromCharCode(cp) + 'b';
        assert.deepEqual([...wireOf(out, () => out.writeStringEscapeQuote(str))], [QUOTE, 0x61, cp, 0x62, QUOTE]);
        assert.deepEqual([...wireOf(out, () => out.writeString(str))], [0x61, cp, 0x62]);
        assert.deepEqual([...out.encodeString(str)], [0x61, cp, 0x62]);
        assert.deepEqual([...wireOf(out, () => out.writeLengthEncodedString(str))], [3, 0x61, cp, 0x62]);
      }
      assert.equal(
        wireOf(out, () => out.writeStringEscapeQuote("it's a \\ test")).toString('latin1'),
        "'it''s a \\\\ test'"
      );
    });

    for (const status of [0, NBE]) {
      it(`${charset}: string parameter stays inside the literal, NO_BACKSLASH_ESCAPES=${status !== 0}`, () => {
        const out = makeOut(charset, status);
        const attacks = [
          // U+0127 -> quote
          'ħ' + TAIL,
          // U+015C -> backslash, neutralizing the escape of the following quote
          "Ŝ'" + TAIL,
          // U+0100 -> NUL, U+0122 -> double quote
          "ĀĢ'" + TAIL,
          // every character truncated to a quote or a backslash
          ...Array.from({ length: 255 }, (_, i) => String.fromCharCode(((i + 1) << 8) | QUOTE) + TAIL),
          ...Array.from({ length: 255 }, (_, i) => String.fromCharCode(((i + 1) << 8) | SLASH) + "'" + TAIL)
        ];
        for (const attack of attacks) {
          const wire = wireOf(out, () => out.writeStringEscapeQuote(attack));
          assert.equal(wire[0], QUOTE);
          assert.equal(wire[wire.length - 1], QUOTE);
          assert.isFalse(
            serverFindsBareQuote(wire.subarray(1, wire.length - 1), status !== 0),
            JSON.stringify(attack) + ' => ' + wire.toString('latin1')
          );
          // escaped for backslash escapes, parsed by a server already in NO_BACKSLASH_ESCAPES mode
          if (status === 0) {
            assert.isFalse(
              serverFindsBareQuote(wire.subarray(1, wire.length - 1), true),
              JSON.stringify(attack) + ' => ' + wire.toString('latin1')
            );
          }
        }
      });
    }

    it(`${charset}: string larger than the buffer`, () => {
      const out = makeOut(charset);
      const str = ('ħ' + TAIL).repeat(50000);
      const wire = wireOf(out, () => out.writeStringEscapeQuote(str));
      assert.equal(wire.length, str.length + 2);
      assert.isFalse(serverFindsBareQuote(wire.subarray(1, wire.length - 1), false));
      assert.isFalse(out.encodeString(str).includes(QUOTE));
    });

    it(`${charset}: escape() output stays inside the literal once sent`, () => {
      const out = makeOut(charset);
      const { opts, info } = makeInfo(charset);
      for (const attack of ['ħ' + TAIL, "Ŝ'" + TAIL]) {
        const escaped = Utils.escape(opts, info, attack);
        for (const sent of [out.encodeString(escaped), wireOf(out, () => out.writeString(escaped))]) {
          assert.isFalse(serverFindsBareQuote(sent.subarray(1, sent.length - 1), false), sent.toString('latin1'));
          assert.isFalse(serverFindsBareQuote(sent.subarray(1, sent.length - 1), true), sent.toString('latin1'));
        }
      }
      assert.equal(out.encodeString(Utils.escape(opts, info, 'ħ' + TAIL)).toString('latin1'), `'?${TAIL}'`);
    });

    it(`${charset}: escapeId() output stays inside the identifier once sent`, () => {
      const out = makeOut(charset);
      const { opts, info } = makeInfo(charset);
      // U+0160 -> backtick
      const escaped = Utils.escapeId(opts, info, 'nameŠ = 1 -- ');
      for (const sent of [out.encodeString(escaped), wireOf(out, () => out.writeString(escaped))]) {
        assert.equal(sent.toString('latin1'), '`name? = 1 -- `');
      }
    });

    it(`${charset}: object key of SET ? stays inside the identifier`, () => {
      const out = makeOut(charset);
      const { opts, info } = makeInfo(charset, { permitSetMultiParamEntries: true });
      const value = { ['secretŠ = ħPWNEDħ, Šname']: 'ignored' };
      const expected = "`secret? = ?PWNED?, ?name`='ignored'";
      assert.equal(
        wireOf(out, () => new TextEncoder().writeParam(out, value, opts, info)).toString('latin1'),
        expected
      );
      assert.equal(out.encodeString(Utils.escape(opts, info, value)).toString('latin1'), expected);
    });
  }

  it('surrogate pair gives one replacement per UTF-16 code unit, as iconv does', () => {
    const out = makeOut('latin1');
    assert.equal(wireOf(out, () => out.writeStringEscapeQuote('a🎤b')).toString('latin1'), "'a??b'");
  });

  it('other charsets keep their encoding', () => {
    assert.deepEqual([...makeOut('utf8mb4').encodeString('ħ')], [0xc4, 0xa7]);
    assert.deepEqual([...makeOut('ucs2').encodeString('ħ')], [0x27, 0x01]);
    // U+0160 exists in cp1250
    assert.deepEqual([...makeOut('cp1250').encodeString('Šħ')], [0x8a, 0x3f]);
  });
});
