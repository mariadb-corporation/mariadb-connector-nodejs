//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';
import * as Errors from '../misc/errors.js';
import Iconv from 'iconv-lite';
import TextEncoder from '../cmd/encoder/text-encoder.js';
import * as ServerStatus from '../const/server-status.js';
import { getMbRecognizer, escapeMb } from './charset-mb.js';
import { toBuffer } from './bytes.js';
import GEOJSON_TYPES from '../const/geojson-types.js';
import { types } from 'node:util';

const isDate = types.isDate;

const hexArray = '0123456789ABCDEF'.split('');

/**
 * Write bytes/hexadecimal value of a byte array to a string.
 * String output example:
 * 38 00 00 00 03 63 72 65  61 74 65 20 74 61 62 6C     8....create tabl
 * 65 20 42 6C 6F 62 54 65  73 74 63 6C 6F 62 74 65     e BlobTestclobte
 * 73 74 32 20 28 73 74 72  6D 20 74 65 78 74 29 20     st2 (strm text)
 * 43 48 41 52 53 45 54 20  75 74 66 38                 CHARSET utf8
 */
function log(opts, buf, off, end, header) {
  let out = [];
  if (!buf) return '';
  if (off === undefined || off === null) off = 0;
  if (end === undefined || end === null) end = buf.length;
  let asciiValue = new Array(16);
  asciiValue[8] = ' ';

  let useHeader = header !== undefined;
  let offset = off || 0;
  const maxLgh = Math.min(useHeader ? opts.debugLen - header.length : opts.debugLen, end - offset);
  const isLimited = end - offset > maxLgh;
  let byteValue;
  let posHexa = 0;
  let pos = 0;

  out.push(
    '+--------------------------------------------------+\n' +
      '|  0  1  2  3  4  5  6  7   8  9  a  b  c  d  e  f |\n' +
      '+--------------------------------------------------+------------------+\n'
  );

  if (useHeader) {
    while (pos < header.length) {
      if (posHexa === 0) out.push('| ');
      byteValue = header[pos++] & 0xff;
      out.push(hexArray[byteValue >>> 4], hexArray[byteValue & 0x0f], ' ');
      asciiValue[posHexa++] = byteValue > 31 && byteValue < 127 ? String.fromCharCode(byteValue) : '.';
      if (posHexa === 8) out.push(' ');
    }
  }

  pos = offset;
  while (pos < maxLgh + offset) {
    if (posHexa === 0) out.push('| ');
    byteValue = buf[pos] & 0xff;

    out.push(hexArray[byteValue >>> 4], hexArray[byteValue & 0x0f], ' ');

    asciiValue[posHexa++] = byteValue > 31 && byteValue < 127 ? String.fromCharCode(byteValue) : '.';

    if (posHexa === 8) out.push(' ');
    if (posHexa === 16) {
      out.push('| ', asciiValue.join(''), ' |\n');
      posHexa = 0;
    }
    pos++;
  }

  let remaining = posHexa;
  if (remaining > 0) {
    if (remaining < 8) {
      for (; remaining < 8; remaining++) {
        out.push('   ');
        asciiValue[posHexa++] = ' ';
      }
      out.push(' ');
    }

    for (; remaining < 16; remaining++) {
      out.push('   ');
      asciiValue[posHexa++] = ' ';
    }

    out.push('| ', asciiValue.join(''), isLimited ? ' |...\n' : ' |\n');
  } else if (isLimited) {
    out[out.length - 1] = ' |...\n';
  }
  out.push('+--------------------------------------------------+------------------+\n');
  return out.join('');
}

function toHexString(bytes) {
  return Array.from(bytes, (byte) => {
    return ('0' + (byte & 0xff).toString(16)).slice(-2);
  }).join('');
}

function escapeId(opts, info, value) {
  if (!value || value === '') {
    throw Errors.createError('Cannot escape empty ID value', Errors.client.ER_NULL_ESCAPEID, info, '0A000');
  }
  if (value.includes('\u0000')) {
    throw Errors.createError(
      'Cannot escape ID with null character (u0000)',
      Errors.client.ER_NULL_CHAR_ESCAPEID,
      info,
      '0A000'
    );
  }
  // always return escaped value, even when there are no special characters
  // to permit working with reserved words
  return '`' + value.replace(/`/g, '``') + '`';
}

function escapeParameters(opts, info, value) {
  if (value == null) return 'NULL';

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
    case 'number':
      return `${value}`;
    case 'object':
      if (isDate(value)) {
        return opts.utcDates ? TextEncoder.getFixedFormatUtcDate(value) : TextEncoder.getFixedFormatDate(value);
      } else if (value instanceof Uint8Array) {
        const buf = toBuffer(value);
        let stValue;
        if (Buffer.isEncoding(info.collation.charset)) {
          stValue = buf.toString(info.collation.charset, 0, buf.length);
        } else {
          stValue = Iconv.decode(buf, info.collation.charset);
        }
        return "_binary'" + info.escapeString(info, stValue) + "'";
      } else if (typeof value.toSqlString === 'function') {
        return "'" + info.escapeString(info, String(value.toSqlString())) + "'";
      } else if (Array.isArray(value)) {
        if (value.length === 0 && !opts.arrayParenthesis) return ' ';
        let out = opts.arrayParenthesis ? '(' : '';
        for (let i = 0; i < value.length; i++) {
          if (i !== 0) out += ',';
          out += escapeParameters(opts, info, value[i]);
        }
        if (opts.arrayParenthesis) out += ')';
        return out;
      } else {
        if (value.type != null && GEOJSON_TYPES.has(value.type)) {
          //GeoJSON format.
          let prefix =
            info &&
            ((info.isMariaDB() && info.hasMinVersion(10, 1, 4)) || (!info.isMariaDB() && info.hasMinVersion(5, 7, 6)))
              ? 'ST_'
              : '';
          switch (value.type) {
            case 'Point':
              return prefix + "PointFromText('POINT(" + TextEncoder.geoPointToString(value.coordinates) + ")')";

            case 'LineString':
              return (
                prefix + "LineFromText('LINESTRING(" + TextEncoder.geoArrayPointToString(value.coordinates) + ")')"
              );

            case 'Polygon':
              return (
                prefix + "PolygonFromText('POLYGON(" + TextEncoder.geoMultiArrayPointToString(value.coordinates) + ")')"
              );

            case 'MultiPoint':
              return (
                prefix +
                "MULTIPOINTFROMTEXT('MULTIPOINT(" +
                TextEncoder.geoArrayPointToString(value.coordinates) +
                ")')"
              );

            case 'MultiLineString':
              return (
                prefix +
                "MLineFromText('MULTILINESTRING(" +
                TextEncoder.geoMultiArrayPointToString(value.coordinates) +
                ")')"
              );

            case 'MultiPolygon':
              return (
                prefix + "MPolyFromText('MULTIPOLYGON(" + TextEncoder.geoMultiPolygonToString(value.coordinates) + ")')"
              );

            case 'GeometryCollection':
              return (
                prefix +
                "GeomCollFromText('GEOMETRYCOLLECTION(" +
                TextEncoder.geometricCollectionToString(value.geometries) +
                ")')"
              );
          }
        } else {
          if (opts.permitSetMultiParamEntries) {
            let out = '';
            let first = true;
            for (let key in value) {
              const val = value[key];
              if (typeof val === 'function') continue;
              if (first) {
                first = false;
              } else {
                out += ',';
              }
              out += TextEncoder.escapeId(key) + '=';
              out += escapeParameters(opts, info, val);
            }
            if (out === '') return "'" + info.escapeString(info, JSON.stringify(value)) + "'";
            return out;
          } else {
            return "'" + info.escapeString(info, JSON.stringify(value)) + "'";
          }
        }
      }
    default:
      return "'" + info.escapeString(info, value) + "'";
  }
}

// see https://mariadb.com/kb/en/library/string-literals/
const LITTERAL_ESCAPE = {
  '\u0000': '\\0',
  "'": "''",
  '"': '\\"',
  '\b': '\\b',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\u001A': '\\Z',
  '\\': '\\\\'
};

const CHARS_GLOBAL_REGEXP = /[\000\032"'\\\b\n\r\t]/g;
// with NO_BACKSLASH_ESCAPES, backslash is an ordinary character, so the quote
// is the only character needing escaping.
const QUOTE_GLOBAL_REGEXP = /'/g;
const QUOTE_ESCAPE = { "'": "''" };

const escapeStringDefault = (info, val) => {
  const noBackslashEscapes = (info.status & ServerStatus.STATUS_NO_BACKSLASH_ESCAPES) !== 0;
  const escapeRegexp = noBackslashEscapes ? QUOTE_GLOBAL_REGEXP : CHARS_GLOBAL_REGEXP;
  const escapeMap = noBackslashEscapes ? QUOTE_ESCAPE : LITTERAL_ESCAPE;
  let offset = 0;
  let escaped = '';
  let match;

  while ((match = escapeRegexp.exec(val))) {
    escaped += val.substring(offset, match.index);
    escaped += escapeMap[match[0]];
    offset = escapeRegexp.lastIndex;
  }

  if (offset === 0) {
    return val;
  }

  if (offset < val.length) {
    escaped += val.substring(offset);
  }

  return escaped;
};

/**
 * String escaping function for a session collation, (info, val) => escaped string, selected
 * once when the collation is set (ConnectionInformation#collation).
 * For a multibyte charset whose trail bytes can be 0x5C (CONJS-380), the encoded bytes are
 * escaped, since the encoder can produce sequences the server reads as single bytes (see
 * charset-mb.js); the other charsets escape the characters.
 *
 * @param collation session collation, may be undefined before the handshake
 * @returns {function} escaping function
 */
const escapeStringFunction = (collation) => {
  const mb = collation ? getMbRecognizer(collation.charset) : null;
  if (!mb) return escapeStringDefault;
  const charset = collation.charset;
  return (info, val) =>
    (info.status & ServerStatus.STATUS_NO_BACKSLASH_ESCAPES) !== 0
      ? escapeStringDefault(info, val)
      : Iconv.decode(escapeMb(mb, Iconv.encode(val, charset)), charset);
};

const rethrowUncaught = (err) => {
  process.nextTick(() => {
    throw err;
  });
};

/**
 * Append all the elements of an array to another one.
 * dest.push(...src) is the fastest way, but each element is then an argument of the call: it throws
 * 'RangeError: Maximum call stack size exceeded' when src has more than about 125 000 elements.
 * Big arrays are then appended one element at a time.
 *
 * @param {Array} dest destination array
 * @param {Array} src elements to append
 */
const pushAll = (dest, src) => {
  if (src.length <= 16384) {
    dest.push(...src);
  } else {
    for (let i = 0; i < src.length; i++) dest.push(src[i]);
  }
};

export { log, toHexString, escapeId, escapeParameters as escape, escapeStringFunction, rethrowUncaught, pushAll };
