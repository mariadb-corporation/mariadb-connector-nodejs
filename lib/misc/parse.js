//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

import * as Errors from '../misc/errors.js';

const SLASH_BYTE = '/'.charCodeAt(0);
const STAR_BYTE = '*'.charCodeAt(0);
const EXCLAMATION_BYTE = '!'.charCodeAt(0);
const UPPER_M_BYTE = 'M'.charCodeAt(0);
const BACKSLASH_BYTE = '\\'.charCodeAt(0);
const HASH_BYTE = '#'.charCodeAt(0);
const MINUS_BYTE = '-'.charCodeAt(0);
const DEL_BYTE = 0x7f;
const LINE_FEED_BYTE = '\n'.charCodeAt(0);
const DBL_QUOTE_BYTE = '"'.charCodeAt(0);
const QUOTE_BYTE = "'".charCodeAt(0);
const RADICAL_BYTE = '`'.charCodeAt(0);
const QUESTION_MARK_BYTE = '?'.charCodeAt(0);
const COLON_BYTE = ':'.charCodeAt(0);
const SEMICOLON_BYTE = ';'.charCodeAt(0);
const OPEN_PARENTHESIS_BYTE = '('.charCodeAt(0);
const CLOSE_PARENTHESIS_BYTE = ')'.charCodeAt(0);

/**
 * Bytes that have a meaning outside strings and comments, per parser.
 * Any other byte is skipped in a tight loop.
 */
const specialBytes = (chars) => {
  const table = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = 1;
  return table;
};
const SPLIT_SPECIAL = specialBytes('*#-"\'?`');
const PLACEHOLDER_SPECIAL = specialBytes('*#-"\'?:`');
const SEARCH_SPECIAL = specialBytes('*#-"\':`');
const QUERIES_SPECIAL = specialBytes('*#-"\';`');

/** bytes allowed in a placeholder name: 0-9, A-Z, a-z, '-' and '_' */
const PLACEHOLDER_NAME = specialBytes('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_');

/**
 * Bytes that can follow a parameter or a string when its neighbour is a string or a parameter: spaces, comments,
 * end of a content executed by the server, strings and parameters. Any other byte means that there is nothing to
 * look for.
 */
const NEIGHBOUR_START = specialBytes(' \t\n\v\f\r#-/*\'"?:');

// what follows "/*" when the server can execute the content: '!', or "M!" for MariaDB, then a version if any.
// For MySQL, a version has 6 digits only when followed by a space
const MARIADB_EXECUTABLE_COMMENT = /^(M?)!(\d{5,6}|)/;
const MYSQL_EXECUTABLE_COMMENT = /^()!(\d{6}(?=[ \t\n\v\f\r])|\d{5}|)/;

/**
 * Read what begins by "/*!" or "/*M!": the server executes the content of "/*! ... *\/" and of "/*M! ... *\/",
 * that is then not a comment, unless a version follows the '!' and the server is older.
 * "/*!50101 ... *\/" is executed from version 5.1.1, "/*M!100100 ... *\/" by MariaDB only, from version 10.1.0.
 * MariaDB does not execute "/*!" with a version from 5.7.0 to 9.99.99, that MySQL only knows.
 *
 * Not executed, it is a comment that can contain comments, these not containing others.
 *
 * @param query   query, as bytes or as a string
 * @param star    index of the '*' of "/*"
 * @param len     index to stop at
 * @param info    connection information
 * @returns {number} index of the '/' closing the comment, len if there is none. When the server executes the
 *   content: index of the last byte before this content, as a negative number
 */
const executableComment = (query, star, len, info) => {
  const mariadb = info.isMariaDB();
  // '!' or "M!", then a version: 8 bytes at most with the byte that follows
  const opening = (mariadb ? MARIADB_EXECUTABLE_COMMENT : MYSQL_EXECUTABLE_COMMENT).exec(
    typeof query === 'string'
      ? query.substring(star + 1, Math.min(star + 9, len))
      : query.toString('latin1', star + 1, Math.min(star + 9, len))
  );
  if (opening !== null) {
    // without version (0 then), content is always executed
    const version = +opening[2];
    const server = info.serverVersion;
    if (
      version <= server.major * 10000 + server.minor * 100 + server.patch &&
      (!mariadb || version < 50700 || version > 99999 || opening[1] === 'M')
    ) {
      return -(star + opening[0].length);
    }
  }
  // comment. Not executed because of its version, it can contain comments, each ending at the first "*/" that
  // follows its opening
  let pos = star + 2;
  let end = query.indexOf('*/', pos);
  let nested;
  while (
    opening !== null &&
    end !== -1 &&
    end + 1 < len &&
    (nested = query.indexOf('/*', pos)) !== -1 &&
    nested < end
  ) {
    pos = query.indexOf('*/', nested + 2);
    if (pos === -1) return len;
    pos += 2;
    end = query.indexOf('*/', pos);
  }
  return end === -1 || end + 1 >= len ? len : end + 1;
};

/**
 * Search the first byte that is neither a space nor in a comment ('//' is not a comment for the server).
 * A content executed by the server is not a comment: only what opens it and what closes it is skipped.
 *
 * @param query   query bytes
 * @param pos     index to search from, outside any string or comment
 * @param info    connection information
 * @returns {number} index of this byte, query length if none
 */
const skipSpacesAndComments = (query, pos, info) => {
  const len = query.length;
  while (pos < len) {
    const b = query[pos];
    if (b === 0x20 || (b >= 0x09 && b <= 0x0d)) {
      pos++;
    } else if (
      b === HASH_BYTE ||
      (b === MINUS_BYTE && query[pos + 1] === MINUS_BYTE && (!(query[pos + 2] > 0x20) || query[pos + 2] === DEL_BYTE))
    ) {
      while (pos < len && query[pos] !== LINE_FEED_BYTE) pos++;
    } else if (b === SLASH_BYTE && query[pos + 1] === STAR_BYTE) {
      if (
        query[pos + 2] === EXCLAMATION_BYTE ||
        (query[pos + 2] === UPPER_M_BYTE && query[pos + 3] === EXCLAMATION_BYTE)
      ) {
        pos = Math.abs(executableComment(query, pos + 1, len, info)) + 1;
      } else {
        // comment ends at the first '/' preceded by '*', the '*' opening the comment not being one
        pos += 3;
        while (pos < len && !(query[pos] === SLASH_BYTE && query[pos - 1] === STAR_BYTE)) pos++;
        pos++;
      }
    } else if (b === STAR_BYTE && query[pos + 1] === SLASH_BYTE) {
      // end of a content executed by the server
      pos += 2;
    } else {
      return pos;
    }
  }
  return len;
};

/**
 * Add a parameter to the ones to set in parentheses, unless it is the last one added.
 *
 * @param inParentheses   indexes in paramPositions of the parameters to set in parentheses
 * @param param           index in paramPositions of the parameter
 */
const addInParentheses = (inParentheses, param) => {
  if (inParentheses.length === 0 || inParentheses[inParentheses.length - 1] !== param) inParentheses.push(param);
};

/**
 * Note the parameter to set in parentheses when a parameter is followed by a string or by another parameter,
 * spaces and comments skipped.
 *
 * @param query           query bytes
 * @param paramPositions  parameter positions, the last one being this parameter
 * @param inParentheses   indexes in paramPositions of the parameters to set in parentheses
 * @param named           true if ':' begins a parameter
 * @param info            connection information
 */
const checkAfterParameter = (query, paramPositions, inParentheses, named, info) => {
  const next = query[skipSpacesAndComments(query, paramPositions[paramPositions.length - 1], info)];
  if (next === QUOTE_BYTE || next === DBL_QUOTE_BYTE) {
    // followed by a string: this parameter
    addInParentheses(inParentheses, paramPositions.length - 2);
  } else if (next === QUESTION_MARK_BYTE || (named && next === COLON_BYTE)) {
    // followed by a parameter: the parameter that follows
    addInParentheses(inParentheses, paramPositions.length);
  }
};

/**
 * Note the parameter to set in parentheses when a string is followed by a parameter, spaces and comments skipped.
 *
 * @param query           query bytes
 * @param pos             index following the string
 * @param paramPositions  positions of the parameters that precede the string
 * @param inParentheses   indexes in paramPositions of the parameters to set in parentheses
 * @param named           true if ':' begins a parameter
 * @param info            connection information
 */
const checkAfterString = (query, pos, paramPositions, inParentheses, named, info) => {
  const next = query[skipSpacesAndComments(query, pos, info)];
  if (next === QUESTION_MARK_BYTE || (named && next === COLON_BYTE)) {
    addInParentheses(inParentheses, paramPositions.length);
  }
};

/**
 * Set in parentheses the parameters that are next to a string or to another parameter: "SELECT ? 'alias'" becomes
 * "SELECT (?) 'alias'".
 *
 * The server reads strings that follow each other as a single string, 'x' 'alias' being 'xalias': a value written as
 * a string would then be merged with its neighbour. In parentheses, it remains a value of its own, as a prepared
 * parameter is.
 *
 * @param query           query bytes
 * @param paramPositions  parameter positions in query, changed to the positions in the returned query
 * @param inParentheses   indexes in paramPositions of the parameters to set in parentheses, in ascending order
 * @returns {Buffer} query bytes with parentheses
 */
const setInParentheses = (query, paramPositions, inParentheses) => {
  const sql = Buffer.allocUnsafe(query.length + 2 * inParentheses.length);
  // query bytes already copied
  let copied = 0;
  // parentheses already added
  let added = 0;
  let next = 0;
  for (let p = 0; p < paramPositions.length; p += 2) {
    const start = paramPositions[p];
    const end = paramPositions[p + 1];
    if (p !== inParentheses[next]) {
      paramPositions[p] = start + added;
      paramPositions[p + 1] = end + added;
      continue;
    }
    // "... ?" is copied as "... (?)", the closing parenthesis being part of the query that follows the parameter
    query.copy(sql, copied + added, copied, start);
    sql[start + added] = OPEN_PARENTHESIS_BYTE;
    query.copy(sql, start + added + 1, start, end);
    sql[end + added + 1] = CLOSE_PARENTHESIS_BYTE;
    paramPositions[p] = start + added + 1;
    paramPositions[p + 1] = end + added + 1;
    copied = end;
    added += 2;
    next++;
  }
  query.copy(sql, copied + added, copied);
  // only the bytes written are returned, would an index of inParentheses not be the one of a parameter
  return sql.subarray(0, query.length + added);
};

/**
 * Search for question mark positions.
 * Question marks in comment are not taken into account
 *
 * @param query               query bytes
 * @param noBackslashEscapes  session uses NO_BACKSLASH_ESCAPES: a backslash in a string is an ordinary character
 * @param info                connection information
 * @returns {{sql: Buffer, paramPositions: Array}} query bytes to send, a parameter next to a string or to another
 *   parameter being set in parentheses, and question mark positions in these bytes
 */
export function splitQuery(query, noBackslashEscapes, info) {
  const paramPositions = [];
  const len = query.length;
  // the byte before index i is only looked at ("/*", "--") from this index
  let lookBehindFrom = 1;
  // in a content executed by the server ("/*! ... */"), "*/" ending it
  let executed = false;
  // indexes in paramPositions of the parameters to set in parentheses, most queries having none.
  // Not created when needed only: a variable assigned in the loop makes the whole loop slower
  const inParentheses = [];
  let i = 0;

  while (i < len) {
    const currentChar = query[i];
    if (SPLIT_SPECIAL[currentChar] === 0) {
      i++;
      continue;
    }
    switch (currentChar) {
      case QUESTION_MARK_BYTE:
        paramPositions.push(i, i + 1);
        if (i + 1 < len && NEIGHBOUR_START[query[i + 1]] === 1) {
          checkAfterParameter(query, paramPositions, inParentheses, false, info);
        }
        break;

      case QUOTE_BYTE:
      case DBL_QUOTE_BYTE:
        // string: skip to the closing quote, a backslash escaping the next byte unless NO_BACKSLASH_ESCAPES
        i++;
        while (i < len && query[i] !== currentChar) {
          if (query[i] === BACKSLASH_BYTE && !noBackslashEscapes) i++;
          i++;
        }
        if (i + 1 < len && NEIGHBOUR_START[query[i + 1]] === 1) {
          checkAfterString(query, i + 1, paramPositions, inParentheses, false, info);
        }
        break;

      case RADICAL_BYTE:
        i++;
        while (i < len && query[i] !== RADICAL_BYTE) i++;
        break;

      case HASH_BYTE:
        i++;
        while (i < len && query[i] !== LINE_FEED_BYTE) i++;
        break;

      case MINUS_BYTE:
        // '--' starts a comment only if followed by whitespace or control character: bytes up to 0x20, and 0x7F
        // (not in expressions like '2--1'), or at end of query
        if (
          i >= lookBehindFrom &&
          query[i - 1] === MINUS_BYTE &&
          (i + 1 >= len || query[i + 1] <= 0x20 || query[i + 1] === DEL_BYTE)
        ) {
          i++;
          while (i < len && query[i] !== LINE_FEED_BYTE) i++;
        }
        break;

      case STAR_BYTE:
        if (i >= lookBehindFrom && query[i - 1] === SLASH_BYTE) {
          if (
            query[i + 1] === EXCLAMATION_BYTE ||
            (query[i + 1] === UPPER_M_BYTE && query[i + 2] === EXCLAMATION_BYTE)
          ) {
            i = executableComment(query, i, len, info);
            if (i < 0) {
              // content executed by the server: read as the rest of the query, up to "*/"
              i = -i;
              executed = true;
            }
          } else {
            // comment: skip to the first '/' preceded by '*', the '*' opening the comment not being one
            i += 2;
            while (i < len && !(query[i] === SLASH_BYTE && query[i - 1] === STAR_BYTE)) i++;
          }
          lookBehindFrom = i + 2;
        } else if (executed && query[i + 1] === SLASH_BYTE) {
          // end of the content executed by the server
          executed = false;
          i++;
          lookBehindFrom = i + 2;
        }
        break;
    }
    i++;
  }
  return {
    sql: inParentheses.length === 0 ? query : setInParentheses(query, paramPositions, inParentheses),
    paramPositions: paramPositions
  };
}

/**
 * Split the query according to parameters using placeholder.
 *
 * @param query           query bytes
 * @param info            connection information
 * @param initialValues   placeholder object
 * @param displaySql      display sql function
 * @param noBackslashEscapes  session uses NO_BACKSLASH_ESCAPES: a backslash in a string is an ordinary character
 * @returns {{sql: Buffer, paramPositions: Array, values: Array}} query bytes to send, a parameter next to a string
 *   or to another parameter being set in parentheses, parameter positions in these bytes and parameter values
 */
export function splitQueryPlaceholder(query, info, initialValues, displaySql, noBackslashEscapes) {
  // a '?' takes the first value not used yet: the names of the values and the names already used are
  // only built if a '?' is met, most queries using only named placeholders
  let valueNames = null;
  let valueNameIdx = 0;
  let usedNameSet = null;
  let usedNames = null;
  let paramPositions = [];
  let values = [];
  const len = query.length;
  // the byte before index i is only looked at ("/*", "--") from this index
  let lookBehindFrom = 1;
  // in a content executed by the server ("/*! ... */"), "*/" ending it
  let executed = false;
  // indexes in paramPositions of the parameters to set in parentheses, most queries having none.
  // Not created when needed only: a variable assigned in the loop makes the whole loop slower
  const inParentheses = [];
  let i = 0;

  while (i < len) {
    const car = query[i];
    if (PLACEHOLDER_SPECIAL[car] === 0) {
      i++;
      continue;
    }
    switch (car) {
      case QUESTION_MARK_BYTE: {
        if (valueNames === null) {
          valueNames = initialValues == null ? [] : Object.keys(initialValues);
          usedNameSet = new Set(usedNames);
        }
        while (valueNameIdx < valueNames.length && usedNameSet.has(valueNames[valueNameIdx])) valueNameIdx++;
        values.push(valueNameIdx < valueNames.length ? initialValues[valueNames[valueNameIdx++]] : undefined);

        paramPositions.push(i, i + 1);
        if (i + 1 < len && NEIGHBOUR_START[query[i + 1]] === 1) {
          checkAfterParameter(query, paramPositions, inParentheses, true, info);
        }
        break;
      }

      case COLON_BYTE: {
        let j = 1;

        while (i + j < len && PLACEHOLDER_NAME[query[i + j]] === 1) j++;

        paramPositions.push(i, i + j);
        if (i + j < len && NEIGHBOUR_START[query[i + j]] === 1) {
          checkAfterParameter(query, paramPositions, inParentheses, true, info);
        }

        const placeholderName = query.toString('utf8', i + 1, i + j);
        i += j - 1;
        // a value can be used by several placeholders
        const val = initialValues[placeholderName];
        if (usedNameSet !== null) {
          usedNameSet.add(placeholderName);
        } else if (usedNames === null) {
          usedNames = [placeholderName];
        } else {
          usedNames.push(placeholderName);
        }

        if (val === undefined) {
          throw Errors.createError(
            `Placeholder '${placeholderName}' is not defined`,
            Errors.client.ER_PLACEHOLDER_UNDEFINED,
            info,
            'HY000',
            displaySql.call()
          );
        }
        values.push(val);
        break;
      }

      case QUOTE_BYTE:
      case DBL_QUOTE_BYTE:
        // string: skip to the closing quote, a backslash escaping the next byte unless NO_BACKSLASH_ESCAPES
        i++;
        while (i < len && query[i] !== car) {
          if (query[i] === BACKSLASH_BYTE && !noBackslashEscapes) i++;
          i++;
        }
        if (i + 1 < len && NEIGHBOUR_START[query[i + 1]] === 1) {
          checkAfterString(query, i + 1, paramPositions, inParentheses, true, info);
        }
        break;

      case RADICAL_BYTE:
        i++;
        while (i < len && query[i] !== RADICAL_BYTE) i++;
        break;

      case HASH_BYTE:
        i++;
        while (i < len && query[i] !== LINE_FEED_BYTE) i++;
        break;

      case MINUS_BYTE:
        // '--' starts a comment only if followed by whitespace or control character: bytes up to 0x20, and 0x7F
        // (not in expressions like '2--1'), or at end of query
        if (
          i >= lookBehindFrom &&
          query[i - 1] === MINUS_BYTE &&
          (i + 1 >= len || query[i + 1] <= 0x20 || query[i + 1] === DEL_BYTE)
        ) {
          i++;
          while (i < len && query[i] !== LINE_FEED_BYTE) i++;
        }
        break;

      case STAR_BYTE:
        if (i >= lookBehindFrom && query[i - 1] === SLASH_BYTE) {
          if (
            query[i + 1] === EXCLAMATION_BYTE ||
            (query[i + 1] === UPPER_M_BYTE && query[i + 2] === EXCLAMATION_BYTE)
          ) {
            i = executableComment(query, i, len, info);
            if (i < 0) {
              // content executed by the server: read as the rest of the query, up to "*/"
              i = -i;
              executed = true;
            }
          } else {
            // comment: skip to the first '/' preceded by '*', the '*' opening the comment not being one
            i += 2;
            while (i < len && !(query[i] === SLASH_BYTE && query[i - 1] === STAR_BYTE)) i++;
          }
          lookBehindFrom = i + 2;
        } else if (executed && query[i + 1] === SLASH_BYTE) {
          // end of the content executed by the server
          executed = false;
          i++;
          lookBehindFrom = i + 2;
        }
        break;
    }
    i++;
  }
  return {
    sql: inParentheses.length === 0 ? query : setInParentheses(query, paramPositions, inParentheses),
    paramPositions: paramPositions,
    values: values
  };
}

/**
 * Replace named placeholders by question marks.
 * Placeholders in strings and comments are not taken into account
 *
 * @param sql                 query
 * @param noBackslashEscapes  session uses NO_BACKSLASH_ESCAPES: a backslash in a string is an ordinary character
 * @param info                connection information
 * @returns {{sql: string, placeHolderIndex: Array}}
 */
export function searchPlaceholder(sql, noBackslashEscapes, info) {
  let sqlPlaceHolder = '';
  const placeHolderIndex = [];
  const len = sql.length;
  let lastParameterPosition = 0;
  // the char before index i is only looked at ("/*", "--") from this index
  let lookBehindFrom = 1;
  // in a content executed by the server ("/*! ... */"), "*/" ending it
  let executed = false;
  let i = 0;

  while (i < len) {
    const car = sql.charCodeAt(i);
    if (car > 0x7f || SEARCH_SPECIAL[car] === 0) {
      i++;
      continue;
    }
    switch (car) {
      case COLON_BYTE: {
        let j = i + 1;
        let nameChar;
        while (j < len && (nameChar = sql.charCodeAt(j)) <= 0x7f && PLACEHOLDER_NAME[nameChar] === 1) j++;
        sqlPlaceHolder += sql.substring(lastParameterPosition, i) + '?';
        placeHolderIndex.push(sql.substring(i + 1, j));
        lastParameterPosition = j;
        i = j - 1;
        break;
      }

      case QUOTE_BYTE:
      case DBL_QUOTE_BYTE: {
        // string: skip to the closing quote, a backslash escaping the next char unless NO_BACKSLASH_ESCAPES
        let strChar;
        i++;
        while (i < len && (strChar = sql.charCodeAt(i)) !== car) {
          if (strChar === BACKSLASH_BYTE && !noBackslashEscapes) i++;
          i++;
        }
        break;
      }

      case RADICAL_BYTE:
        i++;
        while (i < len && sql.charCodeAt(i) !== RADICAL_BYTE) i++;
        break;

      case HASH_BYTE:
        i++;
        while (i < len && sql.charCodeAt(i) !== LINE_FEED_BYTE) i++;
        break;

      case MINUS_BYTE:
        // '--' starts a comment only if followed by whitespace or control character: bytes up to 0x20, and 0x7F
        // (not in expressions like '2--1'), or at end of query
        if (
          i >= lookBehindFrom &&
          sql.charCodeAt(i - 1) === MINUS_BYTE &&
          (i + 1 >= len || sql.charCodeAt(i + 1) <= 0x20 || sql.charCodeAt(i + 1) === DEL_BYTE)
        ) {
          i++;
          while (i < len && sql.charCodeAt(i) !== LINE_FEED_BYTE) i++;
        }
        break;

      case STAR_BYTE:
        if (i >= lookBehindFrom && sql.charCodeAt(i - 1) === SLASH_BYTE) {
          if (
            sql.charCodeAt(i + 1) === EXCLAMATION_BYTE ||
            (sql.charCodeAt(i + 1) === UPPER_M_BYTE && sql.charCodeAt(i + 2) === EXCLAMATION_BYTE)
          ) {
            i = executableComment(sql, i, len, info);
            if (i < 0) {
              // content executed by the server: read as the rest of the query, up to "*/"
              i = -i;
              executed = true;
            }
          } else {
            // comment: skip to the first '/' preceded by '*', the '*' opening the comment not being one
            i += 2;
            while (i < len && !(sql.charCodeAt(i) === SLASH_BYTE && sql.charCodeAt(i - 1) === STAR_BYTE)) i++;
          }
          lookBehindFrom = i + 2;
        } else if (executed && sql.charCodeAt(i + 1) === SLASH_BYTE) {
          // end of the content executed by the server
          executed = false;
          i++;
          lookBehindFrom = i + 2;
        }
        break;
    }
    i++;
  }
  if (lastParameterPosition === 0) {
    sqlPlaceHolder = sql;
  } else {
    sqlPlaceHolder += sql.substring(lastParameterPosition);
  }

  return { sql: sqlPlaceHolder, placeHolderIndex: placeHolderIndex };
}

/**
 * Ensure that filename requested by server corresponds to query
 * protocol : https://mariadb.com/kb/en/library/local_infile-packet/
 *
 * @param sql         query
 * @param parameters  parameters if any
 * @param fileName    server requested file
 * @returns {boolean} is filename corresponding to query
 */
export function validateFileName(sql, parameters, fileName) {
  // `fileName` comes from the server (LOCAL INFILE request packet), so every regex
  // metacharacter must be escaped before it is interpolated below. Interpolating it
  // unescaped let a malicious server inject regex syntax, causing either a crash
  // (`new RegExp` throwing on an invalid pattern) or catastrophic backtracking
  // (ReDoS) that freezes the event loop.
  // Backslashes are expanded to match two literal backslashes because the client SQL
  // escapes them: the server sends 'C:\Temp\myFile.txt', the query has 'C:\\Temp\\myFile.txt'.
  const escapedFileName = fileName.replace(/[\\.*+?^${}()|[\]]/g, (ch) => (ch === '\\' ? '\\\\\\\\' : '\\' + ch));
  // eslint-disable-next-line security/detect-non-literal-regexp -- fileName fully escaped above
  let queryValidator = new RegExp(
    "^(\\s*\\/\\*([^\\*]|\\*[^\\/])*\\*\\/)*\\s*LOAD\\s+DATA\\s+((LOW_PRIORITY|CONCURRENT)\\s+)?LOCAL\\s+INFILE\\s+'" +
      escapedFileName +
      "'",
    'i'
  );
  if (queryValidator.test(sql)) return true;

  if (parameters != null) {
    queryValidator = new RegExp(
      '^(\\s*\\/\\*([^\\*]|\\*[^\\/])*\\*\\/)*\\s*LOAD\\s+DATA\\s+((LOW_PRIORITY|CONCURRENT)\\s+)?' +
        'LOCAL\\s+INFILE\\s+\\?',
      'i'
    );
    if (queryValidator.test(sql) && parameters.length > 0) {
      if (Array.isArray(parameters)) {
        return parameters[0].toLowerCase() === fileName.toLowerCase();
      }
      return parameters.toLowerCase() === fileName.toLowerCase();
    }
  }
  return false;
}

// a statement naming sql_mode can change the meaning of a backslash in the following statements
const SQL_MODE_REGEXP = /sql_mode/i;

/**
 * Parse commands from buffer, returns queries separated by ';'
 * (the last one is not parsed)
 *
 * Parsing stops after a statement naming sql_mode, bufState.sqlModeChange being then set: the
 * following statements can only be read once that one is executed, the caller then parsing the
 * remaining buffer with the resulting mode.
 *
 * @param bufState            buffer
 * @param noBackslashEscapes  session uses NO_BACKSLASH_ESCAPES: a backslash in a string is an ordinary character
 * @param info                connection information
 * @returns {*[]} array of queries contained in buffer
 */
export function parseQueries(bufState, noBackslashEscapes, info) {
  const queries = [];
  const buffer = bufState.buffer;
  const start = bufState.offset;
  const end = bufState.end;
  // the byte before index i is only looked at ("/*", "--") from this index
  let lookBehindFrom = start + 1;
  // in a content executed by the server ("/*! ... */"), "*/" ending it
  let executed = false;
  let i = start;
  bufState.sqlModeChange = false;

  while (i < end) {
    const currByte = buffer[i];
    if (QUERIES_SPECIAL[currByte] === 0) {
      i++;
      continue;
    }
    switch (currByte) {
      case SEMICOLON_BYTE: {
        const query = buffer.toString('utf8', bufState.offset, i);
        queries.push(query);
        bufState.offset = i + 1;
        // the server reads the next statement on its own
        executed = false;
        if (SQL_MODE_REGEXP.test(query)) {
          bufState.sqlModeChange = true;
          return queries;
        }
        break;
      }

      case QUOTE_BYTE:
      case DBL_QUOTE_BYTE:
        // string: skip to the closing quote, a backslash escaping the next byte unless NO_BACKSLASH_ESCAPES
        i++;
        while (i < end && buffer[i] !== currByte) {
          if (buffer[i] === BACKSLASH_BYTE && !noBackslashEscapes) i++;
          i++;
        }
        break;

      case RADICAL_BYTE:
        i++;
        while (i < end && buffer[i] !== RADICAL_BYTE) i++;
        break;

      case HASH_BYTE:
        i++;
        while (i < end && buffer[i] !== LINE_FEED_BYTE) i++;
        break;

      case MINUS_BYTE:
        // '--' starts a comment only if followed by whitespace or control character: bytes up to 0x20, and 0x7F
        // (not in expressions like '2--1'), or at end of buffer, the statement being then read again with what follows
        if (
          i >= lookBehindFrom &&
          buffer[i - 1] === MINUS_BYTE &&
          (i + 1 >= end || buffer[i + 1] <= 0x20 || buffer[i + 1] === DEL_BYTE)
        ) {
          i++;
          while (i < end && buffer[i] !== LINE_FEED_BYTE) i++;
        }
        break;

      case STAR_BYTE:
        if (i >= lookBehindFrom && buffer[i - 1] === SLASH_BYTE) {
          if (
            buffer[i + 1] === EXCLAMATION_BYTE ||
            (buffer[i + 1] === UPPER_M_BYTE && buffer[i + 2] === EXCLAMATION_BYTE)
          ) {
            i = executableComment(buffer, i, end, info);
            if (i < 0) {
              // content executed by the server: read as the rest of the statement, up to "*/"
              i = -i;
              executed = true;
            }
          } else {
            // comment: skip to the first '/' preceded by '*', the '*' opening the comment not being one
            i += 2;
            while (i < end && !(buffer[i] === SLASH_BYTE && buffer[i - 1] === STAR_BYTE)) i++;
          }
          lookBehindFrom = i + 2;
        } else if (executed && buffer[i + 1] === SLASH_BYTE) {
          // end of the content executed by the server
          executed = false;
          i++;
          lookBehindFrom = i + 2;
        }
        break;
    }
    i++;
  }
  return queries;
}
