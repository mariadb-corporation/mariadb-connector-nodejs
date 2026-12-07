//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB Corporation Ab

'use strict';

const { assert } = require('chai');
const EventEmitter = require('node:events');
const PacketOutputStream = require('../../../lib/io/packet-output-stream');
const Collations = require('../../../lib/const/collations');
const Utils = require('../../../lib/misc/utils');
const ServerStatus = require('../../../lib/const/server-status');
const ConnOptions = require('../../../lib/config/connection-options');
const ConnectionInformation = require('../../../lib/misc/connection-information');

// When the session runs with NO_BACKSLASH_ESCAPES, backslash is an ordinary
// character server-side. Escaping a quote as \' therefore leaves the quote
// closing the string literal, and any text-protocol parameter becomes
// injectable. The quote must be doubled instead (CONJS-368).
// The connector only knows the mode from the status of the last answer read, which can be
// out of date (a command changing sql_mode still pipelined ahead, a stored routine, a proxy).
// A doubled quote is read as a quote in both modes, so the quote is doubled whatever the
// status: only the backslash still depends on it.

const NBE = ServerStatus.STATUS_NO_BACKSLASH_ESCAPES;

function makeOut(charset, status) {
  const opts = Object.assign(new EventEmitter(), {
    collation: Collations.fromCharset(charset),
    debug: false,
    maxAllowedPacket: 16777216
  });
  const out = new PacketOutputStream(opts, { threadId: 0, status });
  out.pos = 4;
  return out;
}

function escapedString(charset, status, str) {
  const out = makeOut(charset, status);
  const start = out.pos;
  out.writeStringEscapeQuote(str);
  return out.buf.subarray(start, out.pos).toString('latin1');
}

function escapedBuffer(charset, status, buf) {
  const out = makeOut(charset, status);
  const start = out.pos;
  out.writeBufferEscape(buf);
  return out.buf.subarray(start, out.pos).toString('latin1');
}

describe('NO_BACKSLASH_ESCAPES escaping', () => {
  // utf8 uses writeUtf8StringEscapeQuote, latin1 writeDefaultStringEscapeQuote
  ['utf8mb4', 'latin1'].forEach((charset) => {
    it(`${charset}: quote is doubled, backslash left alone`, () => {
      assert.equal(escapedString(charset, NBE, "a'b"), "'a''b'");
      assert.equal(escapedString(charset, NBE, 'a\\b'), "'a\\b'");
      assert.equal(escapedString(charset, NBE, "a\\'b"), "'a\\''b'");
    });

    it(`${charset}: default mode doubles the quote too, and escapes the backslash`, () => {
      assert.equal(escapedString(charset, 0, "a'b"), "'a''b'");
      assert.equal(escapedString(charset, 0, 'a\\b'), "'a\\\\b'");
      assert.equal(escapedString(charset, 0, "a\\'b"), "'a\\\\''b'");
      assert.equal(escapedString(charset, 0, 'a\0b'), "'a\\\0b'");
    });

    it(`${charset}: a quote is never backslash-escaped, whatever the mode`, () => {
      for (const status of [0, NBE]) {
        for (const str of ["'", "''", "x' OR 1=1 -- ", "\\' OR 1=1 -- ", "a'".repeat(40), "'" + 'a'.repeat(40) + "'"]) {
          const body = escapedString(charset, status, str).slice(1, -1);
          // every quote of the literal body is part of a doubled pair
          assert.equal(body.replace(/''/g, '').indexOf("'"), -1, JSON.stringify(str));
          assert.equal(body.split("''").length - 1, str.split("'").length - 1, JSON.stringify(str));
        }
      }
    });

    it(`${charset}: escaped for backslash escapes, one literal for a server in NO_BACKSLASH_ESCAPES mode`, () => {
      // SET sql_mode=...NO_BACKSLASH_ESCAPES pipelined just before the query
      assert.equal(escapedString(charset, 0, "x' OR 1=1 -- "), "'x'' OR 1=1 -- '");
    });

    it(`${charset}: injection payload cannot close the literal`, () => {
      // a bare quote would end the literal and let "OR 1=1 --" be parsed as SQL
      const escaped = escapedString(charset, NBE, "x' OR 1=1 -- ");
      assert.equal(escaped, "'x'' OR 1=1 -- '");
      // every quote inside the literal body must be part of a doubled pair
      const body = escaped.slice(1, -1);
      assert.notMatch(body, /(^|[^'])'([^']|$)/);
    });
  });

  it('long string (buffer path) is escaped with doubled quotes', () => {
    const long = "z'".repeat(5000);
    const escaped = escapedString('utf8mb4', NBE, long);
    assert.equal(escaped.indexOf("''"), 2);
    assert.notInclude(escaped, "\\'");
  });

  it('buffer parameter: quote doubled, backslash untouched', () => {
    assert.equal(escapedBuffer('latin1', NBE, Buffer.from("a'b\\c")), "a''b\\c");
  });

  it('buffer parameter, default mode: quote doubled, backslash escaped', () => {
    assert.equal(escapedBuffer('latin1', 0, Buffer.from("a'b\\c")), "a''b\\\\c");
    assert.equal(escapedBuffer('utf8mb4', 0, Buffer.from("a'b\\c\0")), "a''b\\\\c\\\0");
  });

  it('multi-byte charset, default mode: quote doubled, lone head escaped', () => {
    // 0xa4 0x27 is not a big5 character: the head is escaped alone, the quote doubled
    assert.equal(escapedBuffer('big5', 0, Buffer.from([0xa4, 0x27, 0x41])), "\\¤''A");
    // 0xa4 0x5c is a big5 character, copied as is
    assert.equal(escapedBuffer('big5', 0, Buffer.from([0xa4, 0x5c, 0x27])), "¤\\''");
    assert.equal(escapedString('big5', 0, "a'b\\c"), "'a''b\\\\c'");
  });

  it('buffer larger than the buffer: quote doubled in both modes', function () {
    this.timeout(30000);
    const buf = Buffer.from("z'".repeat(9000000));
    for (const status of [0, NBE]) {
      const out = makeOut('utf8mb4', status);
      const chunks = [];
      out.setStream({ writeBuf: (b) => chunks.push(Buffer.from(b)), flush: () => {} });
      out.startPacket({ sequenceNo: -1, compressSequenceNo: -1 });
      out.writeBufferEscape(buf);
      chunks.push(Buffer.from(out.buf.subarray(4, out.pos)));
      // packet headers removed
      const sent = Buffer.concat(chunks.map((c, i) => (i < chunks.length - 1 ? c.subarray(4) : c))).toString('latin1');
      assert.equal(sent.length, buf.length * 1.5);
      assert.equal(sent.replace(/z''/g, ''), '');
    }
  });

  it('multi-byte charset: no backslash emitted, quote doubled', () => {
    // 0xa4 is a big5 head byte; 0x5c would be its trail. No escape byte may be
    // inserted, and the following quote must be doubled.
    const escaped = escapedBuffer('big5', NBE, Buffer.from([0xa4, 0x27, 0x41]));
    assert.notInclude(escaped, '\\');
    assert.equal(escaped, "¤''A");
  });

  it('conn.escape() honours the flag', () => {
    const opts = new ConnOptions({});
    const info = new ConnectionInformation(opts);

    info.status = 0;
    assert.equal(Utils.escape(opts, info, "x' OR 1=1 -- "), "'x'' OR 1=1 -- '");
    assert.equal(Utils.escape(opts, info, 'a\\b'), "'a\\\\b'");

    info.status = NBE;
    assert.equal(Utils.escape(opts, info, "x' OR 1=1 -- "), "'x'' OR 1=1 -- '");
    assert.equal(Utils.escape(opts, info, 'a\\b'), "'a\\b'");
  });

  it('escape() tolerates a missing info (pool with no connection yet)', () => {
    const opts = new ConnOptions({});
    assert.equal(Utils.escape(opts, null, "a'b"), "'a''b'");
    assert.equal(Utils.escape(opts, {}, "a'b"), "'a''b'");
    assert.equal(Utils.escape(opts, null, 'a\\b'), "'a\\\\b'");
  });
});
