//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import Iconv from 'iconv-lite';
import { log } from '../misc/utils.js';
import * as Errors from '../misc/errors.js';
import Collations from '../const/collations.js';
import { getMbRecognizer } from '../misc/charset-mb.js';
import { DEFAULT_MAX_ALLOWED_PACKET } from '../config/connection-options.js';
import * as ServerStatus from '../const/server-status.js';

const QUOTE = 0x27;
const ZERO_BYTE = 0x00;
const SLASH = 0x5c;

//increase by level to avoid buffer copy.
const SMALL_BUFFER_SIZE = 256;
const MEDIUM_BUFFER_SIZE = 16384; //16k
const LARGE_BUFFER_SIZE = 131072; //128k
const BIG_BUFFER_SIZE = 1048576; //1M
const MAX_BUFFER_SIZE = 16777219; //16M + 4
const CHARS_GLOBAL_REGEXP = /[\000\032'\\\n\r\t]/g;
const QUOTE_GLOBAL_REGEXP = /'/g;

const ESCAPE_BACKSLASH = new Uint8Array(256);
ESCAPE_BACKSLASH[QUOTE] = QUOTE;
ESCAPE_BACKSLASH[SLASH] = SLASH;
ESCAPE_BACKSLASH[ZERO_BYTE] = SLASH;

const NATIVE_ENCODER_THRESHOLD = 32;

// Buffer.write(str, pos, encoding) searches the encoding and checks its arguments on each call, to end
// calling this native function for utf8.
const writeUtf8 =
  typeof Buffer.prototype.utf8Write === 'function'
    ? (buf, str, pos) => buf.utf8Write(str, pos)
    : (buf, str, pos) => buf.write(str, pos, 'utf8');

const ESCAPE_DOUBLE_QUOTE = new Uint8Array(256);
ESCAPE_DOUBLE_QUOTE[QUOTE] = QUOTE;

// Node encodes latin1 / ascii / binary by keeping the low 8 bits of each UTF-16 code unit: a
// character above U+00FF reaches the server as an unrelated byte, U+0127 as a quote, U+015C as a
// backslash, U+0160 as a backtick, after escaping has run on the characters (CONJS-391). Such a
// character has no encoding in those charsets: it is replaced by '?' before encoding, as iconv
// does for the other single-byte charsets.
// The test costs a few nanoseconds whatever the length for a string the engine stores on one byte
// per character, the usual case with those charsets: such a string cannot match, and is not scanned.
const TRUNCATING_ENCODINGS = ['latin1', 'ascii', 'binary'];
const TRUNCATED_CHAR_REGEXP = /[^\x00-\xff]/;
const TRUNCATED_CHARS_GLOBAL_REGEXP = /[^\x00-\xff]/g;
const replaceTruncatedChars = (str) =>
  TRUNCATED_CHAR_REGEXP.test(str) ? str.replace(TRUNCATED_CHARS_GLOBAL_REGEXP, '?') : str;

/**
 * MySQL packet builder.
 *
 * @param opts    options
 * @param info    connection info
 * @constructor
 */
class PacketOutputStream {
  constructor(opts, info) {
    this.opts = opts;
    this.info = info;
    this.pos = 4;
    this.markPos = -1;
    this.bufContainDataAfterMark = false;
    this.cmdLength = 0;
    this.buf = Buffer.allocUnsafe(MEDIUM_BUFFER_SIZE);
    this.sharedBuf = null;
    this.maxAllowedPacket = opts.maxAllowedPacket || DEFAULT_MAX_ALLOWED_PACKET;
    this.maxPacketLength = Math.min(MAX_BUFFER_SIZE, this.maxAllowedPacket + 4);

    this.changeEncoding(this.opts.collation ? this.opts.collation : Collations.fromIndex(224));
    this.changeDebug(this.opts.debug);

    this.opts.on('collation', this.changeEncoding.bind(this));
    this.opts.on('debug', this.changeDebug.bind(this));
  }

  changeEncoding(collation) {
    this.encoding = collation.charset;
    if (this.encoding === 'utf8') {
      this.writeString = this.writeDefaultBufferString;
      this.encodeString = this.encodeNodeString;
      this.writeLengthEncodedString = this.writeDefaultBufferLengthEncodedString;
      this.writeStringEscapeQuote = this.writeUtf8StringEscapeQuote;
      this.writeBufferEscape = this.writeBufferEscapeFast;
    } else if (Buffer.isEncoding(this.encoding)) {
      if (TRUNCATING_ENCODINGS.includes(this.encoding)) {
        this.writeString = this.writeSingleByteString;
        this.encodeString = this.encodeSingleByteString;
        this.writeLengthEncodedString = this.writeSingleByteLengthEncodedString;
        this.writeStringEscapeQuote = this.writeSingleByteStringEscapeQuote;
      } else {
        this.writeString = this.writeDefaultBufferString;
        this.encodeString = this.encodeNodeString;
        this.writeLengthEncodedString = this.writeDefaultBufferLengthEncodedString;
        this.writeStringEscapeQuote = this.writeDefaultStringEscapeQuote;
      }
      this.writeBufferEscape = this.writeBufferEscapeFast;
    } else {
      this.writeString = this.writeDefaultIconvString;
      this.encodeString = this.encodeIconvString;
      this.writeLengthEncodedString = this.writeDefaultIconvLengthEncodedString;

      const mb = getMbRecognizer(this.encoding);
      if (mb) {
        this.writeBufferEscape = this.writeBufferEscapeMb.bind(this, mb);
        this.writeStringEscapeQuote = this.writeMbStringEscapeQuote;
      } else {
        this.writeBufferEscape = this.writeBufferEscapeFast;
        this.writeStringEscapeQuote = this.writeDefaultStringEscapeQuote;
      }
    }
  }

  changeDebug(debug) {
    this.debug = debug;
    this.flushBuffer = debug ? this.flushBufferDebug : this.flushBufferBasic;
    this.sendBuffer = debug ? this.sendBufferDebug : this.sendBufferBasic;
    this.fastFlush = debug ? this.fastFlushDebug : this.fastFlushBasic;
  }

  setStream(stream) {
    this.stream = stream;
  }

  growBuffer(len) {
    let newCapacity;
    if (len + this.pos < MEDIUM_BUFFER_SIZE) {
      newCapacity = MEDIUM_BUFFER_SIZE;
    } else if (len + this.pos < LARGE_BUFFER_SIZE) {
      newCapacity = LARGE_BUFFER_SIZE;
    } else if (len + this.pos < BIG_BUFFER_SIZE) {
      newCapacity = BIG_BUFFER_SIZE;
    } else if (this.bufContainDataAfterMark) {
      // special case, for bulk, when a bunch of parameter doesn't fit in 16Mb packet
      // this save bunch of encoded parameter, sending parameter until mark, then resending data after mark
      newCapacity = len + this.pos;
    } else {
      newCapacity = MAX_BUFFER_SIZE;
    }

    if (len + this.pos > newCapacity) {
      if (this.markPos !== -1) {
        // buf is > 16M with mark.
        // flush until mark, reset pos at beginning
        this.flushBufferStopAtMark();

        if (len + this.pos <= this.buf.length) {
          return;
        }
        return this.growBuffer(len);
      }
    }

    let newBuf = Buffer.allocUnsafe(newCapacity);
    this.buf.copy(newBuf, 0, 0, this.pos);
    if (newCapacity > MEDIUM_BUFFER_SIZE && this.buf.length <= MEDIUM_BUFFER_SIZE) {
      // nothing of the current buffer has been sent: it is used again once the bigger one is sent
      this.sharedBuf = this.buf;
    }
    this.buf = newBuf;
  }

  mark() {
    this.markPos = this.pos;
  }

  isMarked() {
    return this.markPos !== -1;
  }

  hasFlushed() {
    return this.cmd.sequenceNo !== -1;
  }

  hasDataAfterMark() {
    return this.bufContainDataAfterMark;
  }

  bufIsAfterMaxPacketLength() {
    return this.pos > this.maxPacketLength;
  }

  /**
   * Reset mark flag and send bytes after mark flag.
   *
   * @return buffer after mark flag
   */
  resetMark() {
    this.pos = this.markPos;
    this.markPos = -1;
    if (this.bufContainDataAfterMark) {
      const data = Buffer.allocUnsafe(this.pos - 4);
      this.buf.copy(data, 0, 4, this.pos);
      this.cmd.sequenceNo = -1;
      this.cmd.compressSequenceNo = -1;
      this.bufContainDataAfterMark = false;
      return data;
    }
    return null;
  }

  /**
   * Send packet to socket.
   *
   * @throws IOException if socket error occur.
   */
  flush() {
    this.flushBuffer(true, 0);
    this.cmd.sequenceNo = -1;
    this.cmd.compressSequenceNo = -1;
    this.cmdLength = 0;
    this.markPos = -1;
  }

  flushPacket() {
    this.flushBuffer(false, 0);
    this.cmdLength = 0;
    this.markPos = -1;
  }

  startPacket(cmd) {
    this.cmd = cmd;
    this.pos = 4;
  }

  /**
   * Forget what has been written and not sent, for a command that fails while writing its request.
   */
  discard() {
    this.pos = 4;
    this.markPos = -1;
    this.bufContainDataAfterMark = false;
    this.cmdLength = 0;
  }

  writeInt8(value) {
    if (this.pos + 1 >= this.buf.length) {
      let b = Buffer.allocUnsafe(1);
      b[0] = value;
      this.writeBuffer(b, 0, 1);
      return;
    }
    this.buf[this.pos++] = value;
  }

  writeInt16(value) {
    if (this.pos + 2 >= this.buf.length) {
      let b = Buffer.allocUnsafe(2);
      b[0] = value;
      b[1] = value >>> 8;
      this.writeBuffer(b, 0, 2);
      return;
    }
    this.buf[this.pos] = value;
    this.buf[this.pos + 1] = value >> 8;
    this.pos += 2;
  }

  writeInt16AtPos(initPos) {
    this.buf[initPos] = this.pos - initPos - 2;
    this.buf[initPos + 1] = (this.pos - initPos - 2) >> 8;
  }

  writeInt24(value) {
    if (this.pos + 3 >= this.buf.length) {
      //not enough space remaining
      let arr = Buffer.allocUnsafe(3);
      arr[0] = value;
      arr[1] = value >> 8;
      arr[2] = value >> 16;
      this.writeBuffer(arr, 0, 3);
      return;
    }

    this.buf[this.pos] = value;
    this.buf[this.pos + 1] = value >> 8;
    this.buf[this.pos + 2] = value >> 16;
    this.pos += 3;
  }

  writeInt32(value) {
    if (this.pos + 4 >= this.buf.length) {
      //not enough space remaining
      let arr = Buffer.allocUnsafe(4);
      arr.writeInt32LE(value, 0);
      this.writeBuffer(arr, 0, 4);
      return;
    }

    this.buf[this.pos] = value;
    this.buf[this.pos + 1] = value >> 8;
    this.buf[this.pos + 2] = value >> 16;
    this.buf[this.pos + 3] = value >> 24;
    this.pos += 4;
  }

  writeBigInt(value) {
    if (this.pos + 8 >= this.buf.length) {
      //not enough space remaining
      let arr = Buffer.allocUnsafe(8);
      arr.writeBigInt64LE(value, 0);
      this.writeBuffer(arr, 0, 8);
      return;
    }
    this.buf.writeBigInt64LE(value, this.pos);
    this.pos += 8;
  }

  writeDouble(value) {
    if (this.pos + 8 >= this.buf.length) {
      //not enough space remaining
      let arr = Buffer.allocUnsafe(8);
      arr.writeDoubleLE(value, 0);
      this.writeBuffer(arr, 0, 8);
      return;
    }
    this.buf.writeDoubleLE(value, this.pos);
    this.pos += 8;
  }

  writeLengthCoded(len) {
    if (len < 0xfb) {
      this.writeInt8(len);
      return;
    }

    if (len < 65536) {
      //max length is len < 0xffff
      this.writeInt8(0xfc);
      this.writeInt16(len);
    } else if (len < 16777216) {
      this.writeInt8(0xfd);
      this.writeInt24(len);
    } else {
      this.writeInt8(0xfe);
      this.writeBigInt(BigInt(len));
    }
  }

  writeBuffer(arr, off, len) {
    if (len > this.buf.length - this.pos) {
      if (this.buf.length !== MAX_BUFFER_SIZE) {
        this.growBuffer(len);
      }

      //max buffer size
      if (len > this.buf.length - this.pos) {
        if (this.markPos !== -1) {
          this.growBuffer(len);
          if (this.markPos !== -1) {
            this.flushBufferStopAtMark();
          }
        }

        if (len > this.buf.length - this.pos) {
          //not enough space in buffer, will stream :
          // fill buffer and flush until all data are snd
          let remainingLen = len;

          while (true) {
            //filling buffer
            let lenToFillBuffer = Math.min(MAX_BUFFER_SIZE - this.pos, remainingLen);
            arr.copy(this.buf, this.pos, off, off + lenToFillBuffer);
            remainingLen -= lenToFillBuffer;
            off += lenToFillBuffer;
            this.pos += lenToFillBuffer;

            if (remainingLen === 0) return;
            this.flushBuffer(false, remainingLen);
          }
        }
      }
    }

    // node.js copy is fast only when copying big buffer.
    // quick array copy is multiple time faster for small copy
    if (len > 50) {
      arr.copy(this.buf, this.pos, off, off + len);
      this.pos += len;
    } else {
      const buf = this.buf;
      let pos = this.pos;
      for (let i = 0; i < len;) {
        buf[pos++] = arr[off + i++];
      }
      this.pos = pos;
    }
  }

  /**
   * Write ascii string to socket (no escaping)
   *
   * @param str                string
   */
  writeStringAscii(str) {
    let len = str.length;

    //not enough space remaining
    if (len >= this.buf.length - this.pos) {
      let strBuf = Buffer.from(str, 'ascii');
      this.writeBuffer(strBuf, 0, strBuf.length);
      return;
    }

    const buf = this.buf;
    let pos = this.pos;
    for (let off = 0; off < len;) {
      buf[pos++] = str.charCodeAt(off++);
    }
    this.pos = pos;
  }

  /**
   * Write a number as ASCII. Digits of an integer are written directly, without creating a string.
   *
   * @param {number} value  number
   */
  writeAsciiNumber(value) {
    let val = value | 0;
    // integers on 32 bits only, written on 11 bytes at most: sign and 10 digits
    if (val !== value || val === -2147483648 || this.buf.length - this.pos <= 11) {
      this.writeStringAscii(`${value}`);
      return;
    }
    const buf = this.buf;
    let pos = this.pos;
    if (val < 0) {
      buf[pos++] = 0x2d;
      val = -val | 0;
    }
    let len;
    if (val < 10) len = 1;
    else if (val < 100) len = 2;
    else if (val < 1000) len = 3;
    else if (val < 10000) len = 4;
    else if (val < 100000) len = 5;
    else if (val < 1000000) len = 6;
    else if (val < 10000000) len = 7;
    else if (val < 100000000) len = 8;
    else if (val < 1000000000) len = 9;
    else len = 10;
    // from the last digit to the first one
    let end = pos + len;
    this.pos = end;
    do {
      const next = (val / 10) | 0;
      buf[--end] = 0x30 + val - next * 10;
      val = next;
    } while (val !== 0);
  }

  /**
   * Write a datetime literal as ASCII: 'YYYY-M-D H:M:S' or 'YYYY-M-D H:M:S.mmm'
   * Year always has 4 digits: the server reads a 2 digits year as 19xx or 20xx.
   *
   * @return {boolean} false when nothing has been written: year is not between 0 and 9999, or not enough space
   */
  writeAsciiDateFields(year, mon, day, hour, min, sec, ms) {
    // 25 bytes at most
    if (!(year >= 0 && year <= 9999) || this.buf.length - this.pos <= 25) return false;
    const buf = this.buf;
    let pos = this.pos;
    buf[pos] = QUOTE;
    let high = (year / 100) | 0;
    let tens = (high / 10) | 0;
    buf[pos + 1] = 0x30 + tens;
    buf[pos + 2] = 0x30 + high - tens * 10;
    const low = year - high * 100;
    tens = (low / 10) | 0;
    buf[pos + 3] = 0x30 + tens;
    buf[pos + 4] = 0x30 + low - tens * 10;
    buf[pos + 5] = 0x2d; // -
    pos += 6;
    if (mon >= 10) {
      buf[pos++] = 0x31;
      mon -= 10;
    }
    buf[pos] = 0x30 + mon;
    buf[pos + 1] = 0x2d;
    pos += 2;
    if (day >= 10) {
      tens = (day / 10) | 0;
      buf[pos++] = 0x30 + tens;
      day -= tens * 10;
    }
    buf[pos] = 0x30 + day;
    buf[pos + 1] = 0x20; // space
    pos += 2;
    if (hour >= 10) {
      tens = (hour / 10) | 0;
      buf[pos++] = 0x30 + tens;
      hour -= tens * 10;
    }
    buf[pos] = 0x30 + hour;
    buf[pos + 1] = 0x3a; // :
    pos += 2;
    if (min >= 10) {
      tens = (min / 10) | 0;
      buf[pos++] = 0x30 + tens;
      min -= tens * 10;
    }
    buf[pos] = 0x30 + min;
    buf[pos + 1] = 0x3a;
    pos += 2;
    if (sec >= 10) {
      tens = (sec / 10) | 0;
      buf[pos++] = 0x30 + tens;
      sec -= tens * 10;
    }
    buf[pos++] = 0x30 + sec;
    if (ms !== 0) {
      high = (ms / 100) | 0;
      const rest = ms - high * 100;
      tens = (rest / 10) | 0;
      buf[pos] = 0x2e; // .
      buf[pos + 1] = 0x30 + high;
      buf[pos + 2] = 0x30 + tens;
      buf[pos + 3] = 0x30 + rest - tens * 10;
      pos += 4;
    }
    buf[pos] = QUOTE;
    this.pos = pos + 1;
    return true;
  }

  writeLengthEncodedBuffer(buffer) {
    const len = buffer.length;
    this.writeLengthCoded(len);
    this.writeBuffer(buffer, 0, len);
  }

  /**
   * Current session escape mode, as last reported by the server. When the server runs with
   * NO_BACKSLASH_ESCAPES, backslash is an ordinary character and must be sent as is; otherwise
   * it starts an escape sequence and is doubled.
   * The quote does not depend on the mode: it is always doubled, never backslash-escaped, since
   * a backslash-escaped quote closes the literal when the server is in NO_BACKSLASH_ESCAPES mode.
   *
   * @returns {boolean} true when the backslash is an ordinary character
   */
  noBackslashEscapes() {
    return (this.info.status & ServerStatus.STATUS_NO_BACKSLASH_ESCAPES) !== 0;
  }

  /**
   * Escape table for the current session mode, resolved once per value so the
   * per-character loops stay free of any mode test.
   *
   * @returns {Uint8Array} byte to prepend per byte value, 0 when none
   */
  escapeTable() {
    return this.noBackslashEscapes() ? ESCAPE_DOUBLE_QUOTE : ESCAPE_BACKSLASH;
  }

  /**
   * Write a string literal for a multibyte charset whose trail bytes can be 0x5C: the string
   * is encoded first, then escaped byte-wise with the charset recognizer.
   *
   * @param str string to escape.
   */
  writeMbStringEscapeQuote(str) {
    this.writeInt8(QUOTE);
    this.writeBufferEscape(this.encodeString(str));
    this.writeInt8(QUOTE);
  }

  /**
   * Write a string as the content of a single-quoted literal, escaped as the server lexer expects:
   * the quote is always doubled; without NO_BACKSLASH_ESCAPES the backslash (which would start an
   * escape sequence) and NUL are backslash-escaped too. A double quote needs no escaping inside a
   * single-quoted literal.
   *
   * @param str string
   */
  writeUtf8StringEscapeQuote(str) {
    const charsLength = str.length;
    const noBackslashEscapes = this.noBackslashEscapes();

    // String with nothing to escape, the usual case: the indexOf scans cost a few nanoseconds,
    // then the native encoder replaces the char loop. Strings that do need escaping keep the loop,
    // short strings too, without being scanned first.
    if (
      (noBackslashEscapes || charsLength >= NATIVE_ENCODER_THRESHOLD) &&
      str.indexOf("'") === -1 &&
      (noBackslashEscapes || (str.indexOf('\\') === -1 && str.indexOf('\0') === -1))
    ) {
      this.writeInt8(QUOTE);
      this.writeDefaultBufferString(str);
      this.writeInt8(QUOTE);
      return;
    }

    //not enough space remaining
    if (noBackslashEscapes || charsLength * 3 + 2 >= this.buf.length - this.pos) {
      const arr = Buffer.from(str, 'utf8');
      this.writeInt8(QUOTE);
      this.writeBufferEscape(arr);
      this.writeInt8(QUOTE);
      return;
    }

    //create UTF-8 byte array
    //since javascript char are internally using UTF-16 using surrogate's pattern, 4 bytes unicode characters will
    //represent 2 characters : example "\uD83C\uDFA4" = 🎤 unicode 8 "no microphones"
    //so max size is 3 * charLength
    //(escape characters are 1 byte encoded, so length might only be 2 when escaped)
    // + 2 for the quotes for text protocol
    let charsOffset = 0;
    let currChar;
    // buffer and position are kept in local variables for the loops, nothing else writing meanwhile
    const buf = this.buf;
    let pos = this.pos;
    buf[pos++] = QUOTE;
    //quick loop if only ASCII chars for faster escape
    for (; charsOffset < charsLength && (currChar = str.charCodeAt(charsOffset)) < 0x80; charsOffset++) {
      if (currChar === QUOTE) {
        buf[pos++] = QUOTE;
      } else if (currChar === SLASH || currChar === ZERO_BYTE) {
        buf[pos++] = SLASH;
      }
      buf[pos++] = currChar;
    }

    //if quick loop not finished
    while (charsOffset < charsLength) {
      currChar = str.charCodeAt(charsOffset++);
      if (currChar < 0x80) {
        if (currChar === QUOTE) {
          buf[pos++] = QUOTE;
        } else if (currChar === SLASH || currChar === ZERO_BYTE) {
          buf[pos++] = SLASH;
        }
        buf[pos++] = currChar;
      } else if (currChar < 0x800) {
        buf[pos++] = 0xc0 | (currChar >> 6);
        buf[pos++] = 0x80 | (currChar & 0x3f);
      } else if (currChar >= 0xd800 && currChar < 0xe000) {
        //reserved for surrogate - see https://en.wikipedia.org/wiki/UTF-16
        if (currChar < 0xdc00) {
          //is high surrogate
          if (charsOffset + 1 > charsLength) {
            buf[pos++] = 0x3f;
          } else {
            const nextChar = str.charCodeAt(charsOffset);
            if (nextChar >= 0xdc00 && nextChar < 0xe000) {
              //is low surrogate
              const surrogatePairs = (currChar << 10) + nextChar + (0x010000 - (0xd800 << 10) - 0xdc00);
              buf[pos++] = 0xf0 | (surrogatePairs >> 18);
              buf[pos++] = 0x80 | ((surrogatePairs >> 12) & 0x3f);
              buf[pos++] = 0x80 | ((surrogatePairs >> 6) & 0x3f);
              buf[pos++] = 0x80 | (surrogatePairs & 0x3f);
              charsOffset++;
            } else {
              //must have low surrogate
              buf[pos++] = 0x3f;
            }
          }
        } else {
          //low surrogate without high surrogate before
          buf[pos++] = 0x3f;
        }
      } else {
        buf[pos++] = 0xe0 | (currChar >> 12);
        buf[pos++] = 0x80 | ((currChar >> 6) & 0x3f);
        buf[pos++] = 0x80 | (currChar & 0x3f);
      }
    }
    buf[pos++] = QUOTE;
    this.pos = pos;
  }

  encodeIconvString(str) {
    return Iconv.encode(str, this.encoding);
  }

  encodeNodeString(str) {
    return Buffer.from(str, this.encoding);
  }

  writeDefaultBufferString(str) {
    //javascript use UCS-2 or UTF-16 string internal representation
    //that means that string to byte will be a maximum of * 3
    // (4 bytes utf-8 are represented on 2 UTF-16 characters)
    if (str.length * 3 < this.buf.length - this.pos) {
      this.pos +=
        this.encoding === 'utf8' ? writeUtf8(this.buf, str, this.pos) : this.buf.write(str, this.pos, this.encoding);
      return;
    }

    //checking real length
    let byteLength = Buffer.byteLength(str, this.encoding);
    if (byteLength > this.buf.length - this.pos) {
      if (this.buf.length < MAX_BUFFER_SIZE) {
        this.growBuffer(byteLength);
      }
      if (byteLength > this.buf.length - this.pos) {
        //not enough space in buffer, will stream :
        let strBuf = Buffer.from(str, this.encoding);
        this.writeBuffer(strBuf, 0, strBuf.length);
        return;
      }
    }
    this.pos += this.buf.write(str, this.pos, this.encoding);
  }

  writeDefaultBufferLengthEncodedString(str) {
    //javascript use UCS-2 or UTF-16 string internal representation
    //that means that string to byte will be a maximum of * 3
    // (4 bytes utf-8 are represented on 2 UTF-16 characters)
    const len = str.length;
    if (len === 0) {
      // empty string: only its length, no call of the native encoder
      this.writeInt8(0);
      return;
    }
    if (len <= 21845 && len * 3 + 3 <= this.buf.length - this.pos) {
      // string fits for sure, with a length of 65535 bytes at most:
      // it is encoded only once, without reading it a first time to know its length in bytes.
      const pos = this.pos;
      const utf8 = this.encoding === 'utf8';
      if (len >= 0xfb) {
        // a char is at least one byte: length is encoded on 3 bytes
        const written = utf8 ? writeUtf8(this.buf, str, pos + 3) : this.buf.write(str, pos + 3, this.encoding);
        this.buf[pos] = 0xfc;
        this.buf[pos + 1] = written;
        this.buf[pos + 2] = written >>> 8;
        this.pos = pos + 3 + written;
        return;
      }
      const written = utf8 ? writeUtf8(this.buf, str, pos + 1) : this.buf.write(str, pos + 1, this.encoding);
      if (written < 0xfb) {
        this.buf[pos] = written;
        this.pos = pos + 1 + written;
        return;
      }
      // less than 251 chars, but more bytes: length needs 3 bytes
      this.buf.copyWithin(pos + 3, pos + 1, pos + 1 + written);
      this.buf[pos] = 0xfc;
      this.buf[pos + 1] = written;
      this.buf[pos + 2] = written >>> 8;
      this.pos = pos + 3 + written;
      return;
    }

    //checking real length
    let byteLength = Buffer.byteLength(str, this.encoding);
    this.writeLengthCoded(byteLength);

    if (byteLength > this.buf.length - this.pos) {
      if (this.buf.length < MAX_BUFFER_SIZE) {
        this.growBuffer(byteLength);
      }
      if (byteLength > this.buf.length - this.pos) {
        //not enough space in buffer, will stream :
        let strBuf = Buffer.from(str, this.encoding);
        this.writeBuffer(strBuf, 0, strBuf.length);
        return;
      }
    }
    this.pos += this.buf.write(str, this.pos, this.encoding);
  }

  // latin1 / ascii / binary: see TRUNCATING_ENCODINGS
  encodeSingleByteString(str) {
    return Buffer.from(replaceTruncatedChars(str), this.encoding);
  }

  writeSingleByteString(str) {
    this.writeDefaultBufferString(replaceTruncatedChars(str));
  }

  writeSingleByteLengthEncodedString(str) {
    this.writeDefaultBufferLengthEncodedString(replaceTruncatedChars(str));
  }

  // characters are replaced once for the whole value, its parts are then written as they are
  writeSingleByteStringEscapeQuote(str) {
    this.writeDefaultStringEscapeQuote(replaceTruncatedChars(str), this.writeDefaultBufferString);
  }

  writeDefaultIconvString(str) {
    let buf = Iconv.encode(str, this.encoding);
    this.writeBuffer(buf, 0, buf.length);
  }

  writeDefaultIconvLengthEncodedString(str) {
    let buf = Iconv.encode(str, this.encoding);
    this.writeLengthCoded(buf.length);
    this.writeBuffer(buf, 0, buf.length);
  }

  /**
   * Parameters need to be properly escaped :
   * the quote is doubled whatever the session mode, and without NO_BACKSLASH_ESCAPES the
   * following characters are escaped by "\" :
   * - \0
   * - \\
   * - \032
   * regex split part of string writing part, and escaping special char.
   * Those chars are <= 7f meaning that this will work even with multibyte encoding
   *
   * @param str string to escape.
   * @param writeString function writing the parts of the string that need no escaping
   */
  writeDefaultStringEscapeQuote(str, writeString = this.writeString) {
    this.writeInt8(QUOTE);
    const noBackslashEscapes = this.noBackslashEscapes();
    const escapeRegexp = noBackslashEscapes ? QUOTE_GLOBAL_REGEXP : CHARS_GLOBAL_REGEXP;
    let match;
    let lastIndex = 0;
    while ((match = escapeRegexp.exec(str)) !== null) {
      writeString.call(this, str.slice(lastIndex, match.index));
      const char = match[0].charCodeAt(0);
      this.writeInt8(char === QUOTE ? QUOTE : SLASH);
      this.writeInt8(char);
      lastIndex = escapeRegexp.lastIndex;
    }

    if (lastIndex === 0) {
      // Nothing was escaped
      writeString.call(this, str);
      this.writeInt8(QUOTE);
      return;
    }

    if (lastIndex < str.length) {
      writeString.call(this, str.slice(lastIndex));
    }
    this.writeInt8(QUOTE);
  }

  writeBinaryDate(date) {
    this.writeBinaryDateFields(
      date.getFullYear(),
      date.getMonth() + 1,
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds()
    );
  }

  /**
   * Same as writeBinaryDate(), the date and time being the UTC ones (option utcDates)
   */
  writeBinaryUtcDate(date) {
    this.writeBinaryDateFields(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds()
    );
  }

  writeBinaryDateFields(year, mon, day, hour, min, sec, ms) {
    let len = ms === 0 ? 7 : 11;
    //not enough space remaining
    if (len + 1 > this.buf.length - this.pos) {
      let tmpBuf = Buffer.allocUnsafe(len + 1);

      tmpBuf[0] = len;
      tmpBuf[1] = year;
      tmpBuf[2] = year >>> 8;
      tmpBuf[3] = mon;
      tmpBuf[4] = day;
      tmpBuf[5] = hour;
      tmpBuf[6] = min;
      tmpBuf[7] = sec;
      if (ms !== 0) {
        const micro = ms * 1000;
        tmpBuf[8] = micro;
        tmpBuf[9] = micro >>> 8;
        tmpBuf[10] = micro >>> 16;
        tmpBuf[11] = micro >>> 24;
      }

      this.writeBuffer(tmpBuf, 0, len + 1);
      return;
    }

    this.buf[this.pos] = len;
    this.buf[this.pos + 1] = year;
    this.buf[this.pos + 2] = year >>> 8;
    this.buf[this.pos + 3] = mon;
    this.buf[this.pos + 4] = day;
    this.buf[this.pos + 5] = hour;
    this.buf[this.pos + 6] = min;
    this.buf[this.pos + 7] = sec;

    if (ms !== 0) {
      const micro = ms * 1000;
      this.buf[this.pos + 8] = micro;
      this.buf[this.pos + 9] = micro >>> 8;
      this.buf[this.pos + 10] = micro >>> 16;
      this.buf[this.pos + 11] = micro >>> 24;
    }
    this.pos += len + 1;
  }

  // Default dispatch; replaced in changeEncoding() by either
  // writeBufferEscapeFast (single-byte / utf8 / utf16 / utf32 / ucs2 / euckr / ujis / eucjpms charsets)
  // or writeBufferEscapeMb bound to a charset-specific recognizer
  // (big5 / gbk / sjis / cp932 / gb18030 / gb2312).
  writeBufferEscape(val) {
    this.writeBufferEscapeFast(val);
  }

  writeBufferEscapeFast(val) {
    let valLen = val.length;
    const escapeTable = this.escapeTable();
    if (valLen * 2 > this.buf.length - this.pos) {
      //makes buffer bigger (up to 16M)
      if (this.buf.length !== MAX_BUFFER_SIZE) this.growBuffer(valLen * 2);

      //data may still be bigger than buffer.
      //must flush buffer when full (and reset position to 4)
      if (valLen * 2 > this.buf.length - this.pos) {
        //not enough space in buffer, will fill buffer
        for (let i = 0; i < valLen; i++) {
          const escape = escapeTable[val[i]];
          if (escape !== 0) {
            if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
            this.buf[this.pos++] = escape;
          }
          if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
          this.buf[this.pos++] = val[i];
        }
        return;
      }
    }

    //sure to have enough place to use buffer directly
    const buf = this.buf;
    let pos = this.pos;
    for (let i = 0; i < valLen; i++) {
      const escape = escapeTable[val[i]];
      if (escape !== 0) buf[pos++] = escape;
      buf[pos++] = val[i];
    }
    this.pos = pos;
  }

  // Charset-aware buffer escape for multi-byte client charsets where a trail
  // byte may collide with the ASCII escape character (0x5C). When the next two
  // bytes form a valid mb char, copy them verbatim so no escape is inserted
  // between them. A lone head byte (no valid trail) is itself escaped (\<head>)
  // so it cannot combine with whatever follows on the wire. This mirrors the
  // server lexer's own behaviour: my_ismbchar runs before escape processing,
  // and a \X sequence emits X as a literal byte.
  //
  // Note on streaming: this is called per chunk from query.js when a Readable
  // is passed as a parameter. A multi-byte char that straddles a chunk boundary
  // ends up with the head escaped in chunk N and the trail emitted plainly in
  // chunk N+1. That is safe but may corrupt mb-encoded payloads streamed in
  // tiny chunks under big5/gbk/sjis/cp932/gb18030/gb2312. Buffer-typed parameters
  // (the common path) are passed as a single buffer and are unaffected.
  writeBufferEscapeMb(mb, val) {
    // With NO_BACKSLASH_ESCAPES the charset-aware walk is unnecessary: no
    // backslash is ever emitted, so no head byte can absorb one, and the quote
    // (0x27) sits below the trail-byte range of every charset handled here, so
    // it can never be absorbed into a multi-byte char. Doubling it byte-wise is
    // both safe and cheaper.
    if (this.noBackslashEscapes()) return this.writeBufferEscapeFast(val);

    const valLen = val.length;
    // Worst case is 2 output bytes per input byte (escape inserted) — same
    // upper bound as the fast path.
    if (valLen * 2 > this.buf.length - this.pos) {
      if (this.buf.length !== MAX_BUFFER_SIZE) this.growBuffer(valLen * 2);
    }

    let i = 0;
    while (i < valLen) {
      const b = val[i];
      if (mb.isHead(b)) {
        const mbLen = mb.length(val, i, valLen);
        if (mbLen >= 2) {
          for (let j = 0; j < mbLen; j++) {
            if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
            this.buf[this.pos++] = val[i + j];
          }
          i += mbLen;
          continue;
        }
        // Lone head byte: escape it so it cannot combine with the following
        // byte on the wire.
        if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
        this.buf[this.pos++] = SLASH;
        if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
        this.buf[this.pos++] = b;
        i++;
        continue;
      }
      if (b === QUOTE || b === SLASH || b === ZERO_BYTE) {
        if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
        this.buf[this.pos++] = b === QUOTE ? QUOTE : SLASH;
      }
      if (this.pos >= this.buf.length) this.flushBuffer(false, (valLen - i) * 2);
      this.buf[this.pos++] = b;
      i++;
    }
  }

  /**
   * Count query size. If query size is greater than max_allowed_packet and nothing has been already
   * send, throw an exception to avoid having the connection closed.
   *
   * @param length additional length to query size
   * @param info current connection information
   * @throws Error if query has not to be sent.
   */
  checkMaxAllowedLength(length, info) {
    if (this.cmdLength + length >= this.maxAllowedPacket) {
      // launch exception only if no packet has been sent.
      return Errors.createError(
        `query size (${this.cmdLength + length}) is >= to max_allowed_packet (${this.maxAllowedPacket})`,
        Errors.client.ER_MAX_ALLOWED_PACKET,
        info
      );
    }
    return null;
  }

  /**
   * Indicate if buffer contain any data.
   * @returns {boolean}
   */
  isEmpty() {
    return this.pos <= 4;
  }

  /**
   * Flush the internal buffer, then use a buffer that can contain remainingLen bytes.
   */
  flushBufferDebug(commandEnd, remainingLen) {
    if (this.pos > 4) {
      this.sendBufferDebug(commandEnd);
      this.buf = this.nextBuffer(remainingLen);
      this.pos = 4;
    }
  }

  /**
   * Send the internal buffer. Caller has to set the buffer to use next.
   */
  sendBufferDebug(commandEnd) {
    if (this.pos > 4) {
      this.buf[0] = this.pos - 4;
      this.buf[1] = (this.pos - 4) >>> 8;
      this.buf[2] = (this.pos - 4) >>> 16;
      this.buf[3] = ++this.cmd.sequenceNo;
      this.stream.writeBuf(this.buf.subarray(0, this.pos), this.cmd);
      this.stream.flush(true, this.cmd);
      this.cmdLength += this.pos - 4;

      this.opts.logger.network(
        `==> conn:${this.info.threadId ? this.info.threadId : -1} ${
          this.cmd.constructor.name + '(0,' + this.pos + ')'
        }\n${log(this.opts, this.buf, 0, this.pos)}`
      );

      if (commandEnd && this.pos === MAX_BUFFER_SIZE) {
        //if last packet fill the max size, must send an empty com to indicate that command end.
        this.writeEmptyPacket();
      }
    }
  }

  /**
   * Flush to last mark.
   */
  flushBufferStopAtMark() {
    const end = this.pos;
    this.pos = this.markPos;
    const tmpBuf = Buffer.allocUnsafe(Math.max(SMALL_BUFFER_SIZE, end + 4 - this.pos));
    this.buf.copy(tmpBuf, 4, this.markPos, end);
    this.sendBuffer(true);
    this.cmdLength = 0;
    this.buf = tmpBuf;
    this.pos = 4 + end - this.markPos;
    this.markPos = -1;
    this.bufContainDataAfterMark = true;
  }

  flushBufferBasic(commandEnd, remainingLen) {
    this.sendBufferBasic(commandEnd);
    this.buf = this.nextBuffer(remainingLen);
    this.pos = 4;
  }

  sendBufferBasic(commandEnd) {
    this.buf[0] = this.pos - 4;
    this.buf[1] = (this.pos - 4) >>> 8;
    this.buf[2] = (this.pos - 4) >>> 16;
    this.buf[3] = ++this.cmd.sequenceNo;
    this.stream.writeBuf(this.buf.subarray(0, this.pos), this.cmd);
    this.stream.flush(true, this.cmd);
    this.cmdLength += this.pos - 4;
    if (commandEnd && this.pos === MAX_BUFFER_SIZE) {
      //if last packet fill the max size, must send an empty com to indicate that command end.
      this.writeEmptyPacket();
    }
  }

  /**
   * Buffer to use after the current one has been sent up to the current position.
   * What has been sent is never written again, since the socket has it without copy, but what follows it is used:
   * a buffer of MEDIUM_BUFFER_SIZE serves many packets, and most of them without having to grow.
   * A new buffer is allocated when less than SMALL_BUFFER_SIZE remains, or less than what is known to be needed.
   * A bigger buffer is not kept, not to retain its memory: the buffer it replaced is used again.
   *
   * @param {number} remainingLen - length of what is still to write, 0 when not known
   * @returns {Buffer} buffer to use for next packet, that begins at index 0
   */
  nextBuffer(remainingLen) {
    if (this.buf.length <= MEDIUM_BUFFER_SIZE) {
      const available = this.buf.length - this.pos;
      if (available >= SMALL_BUFFER_SIZE && available > remainingLen + 4) return this.buf.subarray(this.pos);
    } else if (this.sharedBuf !== null && this.sharedBuf.length > remainingLen + 4) {
      const buf = this.sharedBuf;
      this.sharedBuf = null;
      return buf;
    }

    let newCapacity;
    if (remainingLen + 4 < MEDIUM_BUFFER_SIZE) {
      newCapacity = MEDIUM_BUFFER_SIZE;
    } else if (remainingLen + 4 < LARGE_BUFFER_SIZE) {
      newCapacity = LARGE_BUFFER_SIZE;
    } else if (remainingLen + 4 < BIG_BUFFER_SIZE) {
      newCapacity = BIG_BUFFER_SIZE;
    } else {
      newCapacity = MAX_BUFFER_SIZE;
    }
    return Buffer.allocUnsafe(newCapacity);
  }

  fastFlushDebug(cmd, packet) {
    this.stream.writeBuf(packet, cmd);
    this.stream.flush(true, cmd);
    this.cmdLength += packet.length;

    this.opts.logger.network(
      `==> conn:${this.info.threadId ? this.info.threadId : -1} ${
        cmd.constructor.name + '(0,' + packet.length + ')'
      }\n${log(this.opts, packet, 0, packet.length)}`
    );
    this.cmdLength = 0;
    this.markPos = -1;
  }

  fastFlushBasic(cmd, packet) {
    this.stream.writeBuf(packet, cmd);
    this.stream.flush(true, cmd);
    this.cmdLength = 0;
    this.markPos = -1;
  }

  writeEmptyPacket() {
    const emptyBuf = Buffer.from([0x00, 0x00, 0x00, ++this.cmd.sequenceNo]);

    if (this.debug) {
      this.opts.logger.network(
        `==> conn:${this.info.threadId ? this.info.threadId : -1} ${this.cmd.constructor.name}(0,4)\n${log(
          this.opts,
          emptyBuf,
          0,
          4
        )}`
      );
    }

    this.stream.writeBuf(emptyBuf, this.cmd);
    this.stream.flush(true, this.cmd);
    this.cmdLength = 0;
  }
}

export default PacketOutputStream;
