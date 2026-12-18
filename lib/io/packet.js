//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as Errors from '../misc/errors.js';

/**
 * Object to easily parse buffer.
 * Packet is MUTABLE (buffer is changed to avoid massive packet object creation).
 * Use clone() in case immutability is required
 *
 */
class Packet {
  update(buf, pos, end) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
    return this;
  }

  skip(n) {
    this.pos += n;
  }

  readGeometry(defaultVal) {
    const geoBuf = this.readBufferLengthEncoded();
    if (geoBuf === null || geoBuf.length === 0) {
      return defaultVal;
    }
    let geoPos = 4;
    return readGeometryObject(false);

    function parseCoordinates(byteOrder) {
      geoPos += 16;
      const x = byteOrder ? geoBuf.readDoubleLE(geoPos - 16) : geoBuf.readDoubleBE(geoPos - 16);
      const y = byteOrder ? geoBuf.readDoubleLE(geoPos - 8) : geoBuf.readDoubleBE(geoPos - 8);
      return [x, y];
    }

    function readGeometryObject(inner) {
      const byteOrder = geoBuf[geoPos++];
      const wkbType = byteOrder ? geoBuf.readInt32LE(geoPos) : geoBuf.readInt32BE(geoPos);
      geoPos += 4;
      switch (wkbType) {
        case 1: //wkbPoint
          const coords = parseCoordinates(byteOrder);

          if (inner) return coords;
          return {
            type: 'Point',
            coordinates: coords
          };

        case 2: //wkbLineString
          const pointNumber = byteOrder ? geoBuf.readInt32LE(geoPos) : geoBuf.readInt32BE(geoPos);
          geoPos += 4;
          let coordinates = [];
          for (let i = 0; i < pointNumber; i++) {
            coordinates.push(parseCoordinates(byteOrder));
          }
          if (inner) return coordinates;
          return {
            type: 'LineString',
            coordinates: coordinates
          };

        case 3: //wkbPolygon
          let polygonCoordinates = [];
          const numRings = byteOrder ? geoBuf.readInt32LE(geoPos) : geoBuf.readInt32BE(geoPos);
          geoPos += 4;
          for (let ring = 0; ring < numRings; ring++) {
            const pointNumber = byteOrder ? geoBuf.readInt32LE(geoPos) : geoBuf.readInt32BE(geoPos);
            geoPos += 4;
            let linesCoordinates = [];
            for (let i = 0; i < pointNumber; i++) {
              linesCoordinates.push(parseCoordinates(byteOrder));
            }
            polygonCoordinates.push(linesCoordinates);
          }

          if (inner) return polygonCoordinates;
          return {
            type: 'Polygon',
            coordinates: polygonCoordinates
          };

        case 4: //wkbMultiPoint
          return {
            type: 'MultiPoint',
            coordinates: parseGeomArray(byteOrder, true)
          };

        case 5: //wkbMultiLineString
          return {
            type: 'MultiLineString',
            coordinates: parseGeomArray(byteOrder, true)
          };
        case 6: //wkbMultiPolygon
          return {
            type: 'MultiPolygon',
            coordinates: parseGeomArray(byteOrder, true)
          };
        case 7: //wkbGeometryCollection
          return {
            type: 'GeometryCollection',
            geometries: parseGeomArray(byteOrder, false)
          };
      }
      return null;
    }

    function parseGeomArray(byteOrder, inner) {
      let coordinates = [];
      const number = byteOrder ? geoBuf.readInt32LE(geoPos) : geoBuf.readInt32BE(geoPos);
      geoPos += 4;
      for (let i = 0; i < number; i++) {
        coordinates.push(readGeometryObject(inner));
      }
      return coordinates;
    }
  }

  peek() {
    return this.buf[this.pos];
  }

  remaining() {
    return this.end - this.pos > 0;
  }

  readInt8() {
    const val = this.buf[this.pos++];
    return val | ((val & 0x80) * 0x1fffffe);
  }

  readUInt8() {
    return this.buf[this.pos++];
  }

  readInt16() {
    this.pos += 2;
    const first = this.buf[this.pos - 2];
    const last = this.buf[this.pos - 1];
    const val = first + (last << 8);
    return val | ((val & 0x8000) * 0x1fffe);
  }

  readUInt16() {
    this.pos += 2;
    return this.buf[this.pos - 2] + (this.buf[this.pos - 1] << 8);
  }

  readInt24() {
    const first = this.buf[this.pos];
    const last = this.buf[this.pos + 2];
    const val = first + (this.buf[this.pos + 1] << 8) + (last << 16);
    this.pos += 3;
    return val | ((val & 0x800000) * 0x1fe);
  }

  readUInt24() {
    this.pos += 3;
    return this.buf[this.pos - 3] + (this.buf[this.pos - 2] << 8) + (this.buf[this.pos - 1] << 16);
  }

  readUInt32() {
    this.pos += 4;
    return (
      this.buf[this.pos - 4] +
      (this.buf[this.pos - 3] << 8) +
      (this.buf[this.pos - 2] << 16) +
      this.buf[this.pos - 1] * 0x1000000
    );
  }

  readInt32() {
    this.pos += 4;
    return (
      this.buf[this.pos - 4] +
      (this.buf[this.pos - 3] << 8) +
      (this.buf[this.pos - 2] << 16) +
      (this.buf[this.pos - 1] << 24)
    );
  }

  readBigInt64() {
    const val = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    return val;
  }

  readBigUInt64() {
    const val = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return val;
  }

  /**
   * Metadata is length encoded but cannot have length > 256, so simplified readUnsignedLength
   * @returns {number}
   */
  readMetadataLength() {
    const type = this.buf[this.pos++];
    if (type < 0xfb) return type;
    return this.readUInt16();
  }

  readUnsignedLength() {
    const type = this.buf[this.pos++];
    if (type < 0xfb) return type;
    switch (type) {
      case 0xfb:
        return null;
      case 0xfc:
        //readUInt16();
        this.pos += 2;
        return this.buf[this.pos - 2] + (this.buf[this.pos - 1] << 8);
      case 0xfd:
        //readUInt24();
        this.pos += 3;
        return this.buf[this.pos - 3] + (this.buf[this.pos - 2] << 8) + (this.buf[this.pos - 1] << 16);
      case 0xfe:
        // limitation to BigInt signed value
        return Number(this.readBigInt64());
    }
  }

  readBuffer(len) {
    this.pos += len;
    return this.buf.subarray(this.pos - len, this.pos);
  }

  readBufferLengthEncodedCopy() {
    const len = this.readUnsignedLength();
    if (len === null) return null;
    this.pos += len;
    return Buffer.from(this.buf.subarray(this.pos - len, this.pos));
  }

  readBufferRemaining() {
    let b = this.buf.subarray(this.pos, this.end);
    this.pos = this.end;
    return b;
  }

  readBufferLengthEncoded() {
    const len = this.readUnsignedLength();
    if (len === null) return null;
    this.pos += len;
    return this.buf.subarray(this.pos - len, this.pos);
  }

  readStringNullEnded() {
    let initialPosition = this.pos;
    let cnt = 0;
    while (this.remaining() > 0 && this.buf[this.pos++] !== 0) {
      cnt++;
    }
    return this.buf.toString(undefined, initialPosition, initialPosition + cnt);
  }

  /**
   * Return unsigned Bigint.
   *
   * Could be used for reading other kinds of value than InsertId, if reading possible null value
   * @returns {bigint}
   */
  readInsertId() {
    const type = this.buf[this.pos++];
    if (type < 0xfb) return BigInt(type);
    switch (type) {
      case 0xfc:
        this.pos += 2;
        return BigInt(this.buf[this.pos - 2] + (this.buf[this.pos - 1] << 8));
      case 0xfd:
        this.pos += 3;
        return BigInt(this.buf[this.pos - 3] + (this.buf[this.pos - 2] << 8) + (this.buf[this.pos - 1] << 16));
      case 0xfe:
        return this.readBigInt64();
    }
  }

  readAsciiStringLengthEncoded() {
    const len = this.readUnsignedLength();
    if (len === null) return null;
    this.pos += len;
    return asciiSlice(this.buf, this.pos - len, this.pos);
  }

  readStringLengthEncoded() {
    const len = this.readUnsignedLength();
    if (len === null) return null;

    this.pos += len;
    return this.buf.toString(undefined, this.pos - len, this.pos);
  }

  readStringRemaining() {
    const str = this.buf.toString(undefined, this.pos, this.end);
    this.pos = this.end;
    return str;
  }

  readBigIntLengthEncoded() {
    const len = this.buf[this.pos++];

    // fast-path: if length encoded is < to 16, value is in safe integer range, using atoi
    if (len < 16) {
      return BigInt(this._atoi(len));
    }

    if (len === 0xfb) return null;

    return this.readBigIntFromLen(len);
  }

  readBigIntFromLen(len) {
    // atoll
    // digits are read by groups of 15, that a number contains exactly:
    // a BigInt is created for each group, and not 3 for each digit.
    const buf = this.buf;
    let negate = false;
    let begin = this.pos;
    const end = begin + len;
    this.pos = end;

    if (len > 0 && buf[begin] === 45) {
      //minus sign
      negate = true;
      begin++;
    }

    // the first 15 digits, or all of them when there are less
    let stop = Math.min(end, begin + 15);
    let val = 0;
    for (; begin < stop; begin++) {
      val = val * 10 + (buf[begin] - 48);
    }
    let result = BigInt(val);

    // then what remains, 15 digits at most each time:
    // result is shifted by the number of digits read, then those digits are added
    while (begin < end) {
      stop = Math.min(end, begin + 15);
      const digits = stop - begin;
      val = 0;
      for (; begin < stop; begin++) {
        val = val * 10 + (buf[begin] - 48);
      }
      result = result * BIGINT_POW10[digits] + BigInt(val);
    }
    return negate ? -result : result;
  }

  /**
   * Read an integer of `len` characters as a string, without the leading zeros of a ZEROFILL column:
   * same as readBigIntFromLen(len).toString(), without the BigInt.
   */
  readIntegerStringFromLen(len) {
    let begin = this.pos;
    this.pos += len;
    while (begin < this.pos - 1 && this.buf[begin] === 48) begin++;
    return asciiSlice(this.buf, begin, this.pos);
  }

  readDecimalLengthEncoded() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    this.pos += len;
    return asciiSlice(this.buf, this.pos - len, this.pos);
  }

  readDate() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    const buf = this.buf;
    const p = this.pos;
    this.pos += len;

    if (len === 10 && buf[p + 4] === 45 && buf[p + 7] === 45) {
      // 'YYYY-MM-DD' : digits are read straight from the buffer
      const year = digits2(buf, p) * 100 + digits2(buf, p + 2);
      const month = digits2(buf, p + 5);
      const day = digits2(buf, p + 8);
      // NaN if any byte is not a digit
      if (year >= 0 && month >= 0 && day >= 0) {
        //handle zero-date as null
        if (year === 0 && month === 0 && day === 0) return null;
        return new Date(year, month - 1, day);
      }
    }
    return this._readDateSlow(p, len);
  }

  _readDateSlow(initPos, len) {
    let res = [];
    let value = 0;
    while (initPos < this.pos) {
      const char = this.buf[initPos++];
      if (char === 45) {
        //minus separator
        res.push(value);
        value = 0;
      } else {
        value = value * 10 + char - 48;
      }
    }
    res.push(value);

    //handle zero-date as null
    if (res[0] === 0 && res[1] === 0 && res[2] === 0) return null;

    return new Date(res[0], res[1] - 1, res[2]);
  }

  /**
   * Same as readDate(), the value being the date in UTC (option utcDates)
   *
   * @returns {Date|null}
   */
  readDateUtc() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    const buf = this.buf;
    const p = this.pos;
    this.pos += len;

    if (len === 10 && buf[p + 4] === 45 && buf[p + 7] === 45) {
      // 'YYYY-MM-DD' : digits are read straight from the buffer
      const year = digits2(buf, p) * 100 + digits2(buf, p + 2);
      const month = digits2(buf, p + 5);
      const day = digits2(buf, p + 8);
      //handle zero-date as null
      if (year === 0 && month === 0 && day === 0) return null;
      // false if any byte is not a digit (NaN)
      if (year >= 0 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return utcDate(year, month, day, 0, 0, 0, 0);
      }
    }
    // anything else is left to ISO date parsing, that reads a date without time in UTC
    return new Date(asciiSlice(buf, p, p + len));
  }

  readBinaryDate(opts) {
    const len = this.buf[this.pos++];
    let year = 0;
    let month = 0;
    let day = 0;
    if (len > 0) {
      year = this.readInt16();
      if (len > 2) {
        month = this.readUInt8() - 1;
        if (len > 3) {
          day = this.readUInt8();
        }
      }
    }
    if (year === 0 && month === 0 && day === 0) return opts.dateStrings ? '0000-00-00' : null;
    if (opts.dateStrings) {
      return pad4(year) + '-' + pad2(month + 1) + '-' + pad2(day);
    }
    //handle zero-date as null
    return new Date(year, month, day);
  }

  readDateTime() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    const buf = this.buf;
    const p = this.pos;
    this.pos += len;

    // 'YYYY-MM-DD HH:MM:SS[.ffffff]' : digits are read straight from the buffer, avoiding the
    // intermediate string and Date string parsing. Anything else goes through string parsing.
    if (
      len >= 19 &&
      len <= 26 &&
      len !== 20 &&
      buf[p + 4] === 45 &&
      buf[p + 7] === 45 &&
      buf[p + 10] === 32 &&
      buf[p + 13] === 58 &&
      buf[p + 16] === 58 &&
      (len === 19 || buf[p + 19] === 46)
    ) {
      const year = digits2(buf, p) * 100 + digits2(buf, p + 2);
      const month = digits2(buf, p + 5);
      const day = digits2(buf, p + 8);
      const hour = digits2(buf, p + 11);
      const min = digits2(buf, p + 14);
      const sec = digits2(buf, p + 17);
      let ms = 0;
      let valid = true;
      if (len > 19) {
        // fractional part: only milliseconds are kept
        let scale = 100;
        for (let i = p + 20; i < p + len; i++) {
          const digit = buf[i] - 48;
          if (digit < 0 || digit > 9) {
            valid = false;
            break;
          }
          ms += digit * scale;
          scale = scale === 100 ? 10 : scale === 10 ? 1 : 0;
        }
      }
      if (valid) {
        // year < 100, day that doesn't exist in the month, or any non-digit byte (resulting in
        // NaN) are left to string parsing.
        if (
          year >= 100 &&
          month >= 1 &&
          month <= 12 &&
          day >= 1 &&
          (day <= 28 || day <= daysInMonth(year, month)) &&
          hour < 24 &&
          min < 60 &&
          sec < 60
        ) {
          return new Date(year, month - 1, day, hour, min, sec, ms);
        }
        //handle zero-date as null
        if (year === 0 && month === 0 && day === 0 && hour === 0 && min === 0 && sec === 0) return null;
      }
    }

    const str = asciiSlice(buf, p, p + len);
    if (str.startsWith('0000-00-00 00:00:00')) return null;
    return new Date(str);
  }

  /**
   * Same as readBinaryDate(), the value being the date in UTC (option utcDates)
   *
   * @returns {Date|null}
   */
  readBinaryDateUtc() {
    const len = this.buf[this.pos++];
    let year = 0;
    let month = 0;
    let day = 0;
    if (len > 0) {
      year = this.readInt16();
      if (len > 2) {
        month = this.readUInt8();
        if (len > 3) {
          day = this.readUInt8();
        }
      }
    }
    //handle zero-date as null
    if (year === 0 && month === 0 && day === 0) return null;
    // a month or a day set to zero is not a date, like for text protocol
    if (month === 0 || day === 0) return new Date(NaN);
    return utcDate(year, month, day, 0, 0, 0, 0);
  }

  /**
   * Same as readDateTime(), the value being the date and time in UTC (option utcDates)
   *
   * @returns {Date|null}
   */
  readDateTimeUtc() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    const buf = this.buf;
    const p = this.pos;
    this.pos += len;

    // 'YYYY-MM-DD HH:MM:SS[.ffffff]' : digits are read straight from the buffer, avoiding the
    // intermediate string and Date string parsing. Anything else goes through string parsing.
    if (
      len >= 19 &&
      len <= 26 &&
      len !== 20 &&
      buf[p + 4] === 45 &&
      buf[p + 7] === 45 &&
      buf[p + 10] === 32 &&
      buf[p + 13] === 58 &&
      buf[p + 16] === 58 &&
      (len === 19 || buf[p + 19] === 46)
    ) {
      const year = digits2(buf, p) * 100 + digits2(buf, p + 2);
      const month = digits2(buf, p + 5);
      const day = digits2(buf, p + 8);
      const hour = digits2(buf, p + 11);
      const min = digits2(buf, p + 14);
      const sec = digits2(buf, p + 17);
      let ms = 0;
      let valid = true;
      if (len > 19) {
        // fractional part: only milliseconds are kept
        let scale = 100;
        for (let i = p + 20; i < p + len; i++) {
          const digit = buf[i] - 48;
          if (digit < 0 || digit > 9) {
            valid = false;
            break;
          }
          ms += digit * scale;
          scale = scale === 100 ? 10 : scale === 10 ? 1 : 0;
        }
      }
      if (valid) {
        // a month or a day set to zero, or any non-digit byte (resulting in NaN) are left to string
        // parsing. A day that doesn't exist in the month is the following day, like for ISO parsing
        if (year >= 0 && month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour < 24 && min < 60 && sec < 60) {
          return utcDate(year, month, day, hour, min, sec, ms);
        }
        //handle zero-date as null
        if (year === 0 && month === 0 && day === 0 && hour === 0 && min === 0 && sec === 0) return null;
      }
    }

    const str = asciiSlice(buf, p, p + len);
    if (str.startsWith('0000-00-00 00:00:00')) return null;
    return new Date(str.replace(' ', 'T') + 'Z');
  }

  /**
   * Same as readBinaryDateTime(), the value being the date and time in UTC (option utcDates)
   *
   * @returns {Date|null}
   */
  readBinaryDateTimeUtc() {
    const len = this.buf[this.pos++];
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let min = 0;
    let sec = 0;
    let microSec = 0;

    if (len > 0) {
      year = this.readInt16();
      if (len > 2) {
        month = this.readUInt8();
        if (len > 3) {
          day = this.readUInt8();
          if (len > 4) {
            hour = this.readUInt8();
            min = this.readUInt8();
            sec = this.readUInt8();
            if (len > 7) {
              microSec = this.readUInt32();
            }
          }
        }
      }
    }

    //handle zero-date as null
    if (year === 0 && month === 0 && day === 0 && hour === 0 && min === 0 && sec === 0 && microSec === 0) return null;
    // a month or a day set to zero is not a date, like for text protocol
    if (month === 0 || day === 0) return new Date(NaN);
    return utcDate(year, month, day, hour, min, sec, Math.trunc(microSec / 1000));
  }

  readBinaryDateTime() {
    const len = this.buf[this.pos++];
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let min = 0;
    let sec = 0;
    let microSec = 0;

    if (len > 0) {
      year = this.readInt16();
      if (len > 2) {
        month = this.readUInt8();
        if (len > 3) {
          day = this.readUInt8();
          if (len > 4) {
            hour = this.readUInt8();
            min = this.readUInt8();
            sec = this.readUInt8();
            if (len > 7) {
              microSec = this.readUInt32();
            }
          }
        }
      }
    }

    //handle zero-date as null
    if (year === 0 && month === 0 && day === 0 && hour === 0 && min === 0 && sec === 0 && microSec === 0) return null;
    return new Date(year, month - 1, day, hour, min, sec, microSec / 1000);
  }

  readBinaryDateTimeAsString(scale) {
    const len = this.buf[this.pos++];
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let min = 0;
    let sec = 0;
    let microSec = 0;

    if (len > 0) {
      year = this.readInt16();
      if (len > 2) {
        month = this.readUInt8();
        if (len > 3) {
          day = this.readUInt8();
          if (len > 4) {
            hour = this.readUInt8();
            min = this.readUInt8();
            sec = this.readUInt8();
            if (len > 7) {
              microSec = this.readUInt32();
            }
          }
        }
      }
    }

    //handle zero-date as null
    if (year === 0 && month === 0 && day === 0 && hour === 0 && min === 0 && sec === 0 && microSec === 0)
      return '0000-00-00 00:00:00' + (scale > 0 ? ZERO_FRACTION.substring(0, scale + 1) : '');

    return (
      pad4(year) +
      '-' +
      pad2(month) +
      '-' +
      pad2(day) +
      ' ' +
      pad2(hour) +
      ':' +
      pad2(min) +
      ':' +
      pad2(sec) +
      // fractional part has the number of digits of the column when known
      (scale > 0
        ? microSec === 0
          ? ZERO_FRACTION.substring(0, scale + 1)
          : '.' + pad6(microSec).substring(0, scale)
        : microSec > 0
          ? '.' + pad6(microSec)
          : '')
    );
  }

  readBinaryTime() {
    const len = this.buf[this.pos++];
    let negate = false;
    let hour = 0;
    let min = 0;
    let sec = 0;
    let microSec = 0;

    if (len > 0) {
      negate = this.buf[this.pos++] === 1;
      hour = this.readUInt32() * 24 + this.readUInt8();
      min = this.readUInt8();
      sec = this.readUInt8();
      if (len > 8) {
        microSec = this.readUInt32();
      }
    }
    let val = pad2(hour) + ':' + pad2(min) + ':' + pad2(sec);
    if (microSec > 0) {
      val += '.' + pad6(microSec);
    }
    if (negate) return '-' + val;
    return val;
  }

  readFloat() {
    const val = this.buf.readFloatLE(this.pos);
    this.pos += 4;
    return val;
  }

  readDouble() {
    const val = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return val;
  }

  readIntLengthEncoded() {
    const len = this.buf[this.pos++];
    if (len === 0xfb) return null;
    return this._atoi(len);
  }

  _atoi(len) {
    let result = 0;
    let negate = false;
    let begin = this.pos;
    const end = begin + len;
    this.pos = end;

    if (len > 0 && this.buf[begin] === 45) {
      //minus sign
      negate = true;
      begin++;
    }
    for (; begin < end; begin++) {
      result = result * 10 + (this.buf[begin] - 48);
    }
    return negate ? -1 * result : result;
  }

  readFloatLengthCoded() {
    const len = this.readUnsignedLength();
    if (len === null) return null;
    this.pos += len;
    return +asciiSlice(this.buf, this.pos - len, this.pos);
  }

  skipLengthCodedNumber() {
    const type = this.buf[this.pos++];
    switch (type) {
      case 251:
        return;
      case 252:
        this.pos += 2 + (0xffff & (this.buf[this.pos] + (this.buf[this.pos + 1] << 8)));
        return;
      case 253:
        this.pos +=
          3 + (0xffffff & (this.buf[this.pos] + (this.buf[this.pos + 1] << 8) + (this.buf[this.pos + 2] << 16)));
        return;
      case 254:
        this.pos += 8 + Number(this.buf.readBigUInt64LE(this.pos));
        return;
      default:
        this.pos += type;
        return;
    }
  }

  length() {
    return this.end - this.pos;
  }

  subPacketLengthEncoded(len) {
    this.skip(len);
    return new Packet().update(this.buf, this.pos - len, this.pos);
  }

  /**
   * Parse ERR_Packet: https://mariadb.com/kb/en/library/err_packet/
   *
   * @param info              current connection info
   * @param sql               command sql
   * @param stack             additional stack trace
   * @returns {Error}
   */
  readError(info, sql, stack) {
    this.skip(1);
    let errno = this.readUInt16();
    let sqlState;
    let msg;
    // check '#'
    if (this.peek() === 0x23) {
      // skip '#'
      this.skip(6);
      sqlState = this.buf.toString(undefined, this.pos - 5, this.pos);
      msg = this.readStringNullEnded();
    } else {
      // pre 4.1 format
      sqlState = 'HY000';
      msg = this.buf.toString(undefined, this.pos, this.end);
    }
    let fatal = sqlState.startsWith('08') || sqlState === '70100';
    return Errors.createError(msg, errno, info, sqlState, sql, fatal, stack);
  }
}

// direct call to the native decoder, skipping toString() encoding resolution
const asciiSlice =
  typeof Buffer.prototype.asciiSlice === 'function'
    ? (buf, start, end) => buf.asciiSlice(start, end)
    : (buf, start, end) => buf.toString('ascii', start, end);

// 10^0 to 10^15
const BIGINT_POW10 = Array.from({ length: 16 }, (_, i) => 10n ** BigInt(i));

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonth = (year, month) =>
  month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : DAYS_IN_MONTH[month];

/**
 * Date of a date and time in UTC.
 * Date.UTC() reads a year below 100 as a year of the 20th century, so such a year is set afterward.
 */
const utcDate = (year, month, day, hour, min, sec, ms) => {
  if (year >= 100) return new Date(Date.UTC(year, month - 1, day, hour, min, sec, ms));
  const date = new Date(Date.UTC(2000, 0, 1, hour, min, sec, ms));
  date.setUTCFullYear(year, month - 1, day);
  return date;
};

/**
 * Value of 2 ASCII digits, NaN if any of the 2 bytes is not a digit
 */
const digits2 = (buf, pos) => {
  const d1 = buf[pos] - 48;
  const d2 = buf[pos + 1] - 48;
  return d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9 ? d1 * 10 + d2 : NaN;
};

const appendZero = (val, len) => {
  let st = val.toString();
  while (st.length < len) {
    st = '0' + st;
  }
  return st;
};

const ZERO_FRACTION = '.000000';
// '00' to '99'
const TWO_DIGITS = Array.from({ length: 100 }, (_, i) => (i < 10 ? '0' : '') + i);

// Decimal string of a not negative integer, on at least 2, 4 and 6 digits.
// Values of a date and time are read from this table, without building each string
const pad2 = (val) => (val < 100 ? TWO_DIGITS[val] : `${val}`);
const pad4 = (val) =>
  val >= 0 && val < 10000 ? TWO_DIGITS[(val / 100) | 0] + TWO_DIGITS[val % 100] : appendZero(val, 4);
const pad6 = (val) =>
  val < 1000000
    ? TWO_DIGITS[(val / 10000) | 0] + TWO_DIGITS[((val / 100) | 0) % 100] + TWO_DIGITS[val % 100]
    : `${val}`;

export default Packet;
