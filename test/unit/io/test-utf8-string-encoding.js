//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const { assert } = require('chai');
const EventEmitter = require('node:events');
const PacketOutputStream = require('../../../lib/io/packet-output-stream');
const Utils = require('../../../lib/misc/utils');
const ConnOptions = require('../../../lib/config/connection-options');
const ConnectionInformation = require('../../../lib/misc/connection-information');

// An encoder keeping the low 8 bits of each character, as Node does for latin1 / ascii / binary, sends U+0127 as
// a quote, U+015C as a backslash and U+0160 as a backtick, after escaping has run on the characters (CONJS-391).
// Strings are written in UTF-8 only: a character above U+007F is a sequence of bytes above 0x7F, that the server
// cannot read as a quote, a backslash or a backtick.

const QUOTE = 0x27;

function makeOut() {
  const opts = Object.assign(new EventEmitter(), { debug: false, maxAllowedPacket: 16777216 });
  const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
  out.pos = 4;
  return out;
}

const wireOf = (write) => {
  const out = makeOut();
  write(out);
  return Buffer.from(out.buf.subarray(4, out.pos));
};

// characters whose low byte is a quote, a backslash or a backtick
const LOW_BYTE_SPECIALS = [];
for (let hi = 0x01; hi <= 0xff; hi++) {
  if (hi >= 0xd8 && hi <= 0xdf) continue; // surrogates
  for (const low of [0x27, 0x5c, 0x60]) LOW_BYTE_SPECIALS.push(String.fromCharCode((hi << 8) | low));
}

// short string, string above the size written by the native encoder, string larger than the initial buffer
const VALUES = [
  '\u0127',
  '\u015c',
  '\u0160',
  '\u0127 OR 1=1 -- ',
  'a\u0127\u015c\u0160b',
  LOW_BYTE_SPECIALS.join(''),
  'abcdefghijklmnopqrstuvwxyz0123456789' + LOW_BYTE_SPECIALS.join('x'),
  LOW_BYTE_SPECIALS.join('').repeat(200)
];

describe('strings are written in UTF-8, no character being reduced to its low byte', () => {
  it('value of a text protocol parameter', () => {
    for (const value of VALUES) {
      const wire = wireOf((out) => out.writeStringEscapeQuote(value));
      assert.equal(wire[0], QUOTE);
      assert.equal(wire[wire.length - 1], QUOTE);
      const content = wire.subarray(1, wire.length - 1);
      // ascii part of the values has no character to escape
      assert.isTrue(content.equals(Buffer.from(value, 'utf8')), value.substring(0, 20));
      assert.equal(content.toString('utf8'), value);
    }
  });

  it('no byte of a character above U+007F is below 0x80', () => {
    let all = '';
    for (let c = 0x80; c <= 0xffff; c++) {
      if (c < 0xd800 || c > 0xdfff) all += String.fromCharCode(c);
    }
    all += '\u{1F600}\u{10FFFF}';
    const wire = wireOf((out) => out.writeStringEscapeQuote(all));
    const content = wire.subarray(1, wire.length - 1);
    assert.isTrue(content.equals(Buffer.from(all, 'utf8')));
    for (let i = 0; i < content.length; i++) {
      if (content[i] < 0x80) assert.fail(`byte 0x${content[i].toString(16)} at ${i}`);
    }
  });

  it('other string writers', () => {
    for (const value of VALUES) {
      const expected = Buffer.from(value, 'utf8');
      assert.isTrue(wireOf((out) => out.writeString(value)).equals(expected));
      const lengthEncoded = wireOf((out) => out.writeLengthEncodedString(value));
      assert.isTrue(lengthEncoded.subarray(lengthEncoded.length - expected.length).equals(expected));
    }
  });

  it('escape()', () => {
    const opts = new ConnOptions({});
    const info = new ConnectionInformation(opts);
    info.status = 0;
    for (const value of VALUES) {
      assert.equal(Utils.escape(opts, info, value), `'${value}'`);
    }
  });
});
