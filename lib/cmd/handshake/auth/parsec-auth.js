//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import PluginAuth from './plugin-auth.js';
import crypto from 'node:crypto';
import * as Errors from '../../../misc/errors.js';

const pkcs8Ed25519header = Buffer.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
]);

// The PBKDF2 iteration factor comes from the server's ext-salt and is an exponent: effective work is
// `1024 << factor` rounds of PBKDF2-HMAC-SHA512. A malicious or MitM server sending a large factor
// would otherwise pin a libuv thread (and, with the synchronous API, the whole event loop) for
// minutes. Hard ceiling, unlike the Java/C connectors that let the bound scale with connectTimeout:
// the blast radius here is process-wide.
const MAX_ITERATION_FACTOR = 8;

// budget used when connectTimeout is disabled (0), matching the server default connect timeout
const DEFAULT_CONNECT_TIMEOUT_BUDGET = 10000;

// Deliberately conservative PBKDF2-HMAC-SHA512 throughput (262144 rounds / 225ms), roughly half the
// rate measured on a Node 22 / i9-11900K, so slower hosts stay within their connection time budget.
const PBKDF2_ROUNDS_PER_MS = 262144 / 225;

// maximum number of accounts whose derived key is kept
const KEY_CACHE_SIZE = 128;

// Derived keys of the accounts already used, least recently used evicted first. Deriving the key is, on purpose,
// what costs in this authentication: PBKDF2 with 262144 rounds for a server default configuration. Keeping it, with
// the ext-salt it has been derived with, permits the following connections of the same account to sign the server
// nonce at once, without asking the server for the ext-salt (MDEV-34846) nor deriving the key again.
// An entry is { extSalt, privateKey, publicKey }: 'P', iteration factor and salt, then the Ed25519 key pair.
const keyCache = new Map();

const cachedKey = (cacheKey) => {
  const key = cacheKey ? keyCache.get(cacheKey) : undefined;
  if (key) {
    // most recently used
    keyCache.delete(cacheKey);
    keyCache.set(cacheKey, key);
  }
  return key;
};

/**
 * Standard authentication plugin
 */
class ParsecAuth extends PluginAuth {
  #hash;
  #cacheKey;
  constructor(packSeq, compressPackSeq, pluginData, cmdParam, reject, multiAuthResolver) {
    super(cmdParam, multiAuthResolver, reject);
    this.multiAuthResolver = multiAuthResolver;
    this.pluginData = pluginData;
    this.sequenceNo = packSeq;
    this.compressSequenceNo = compressPackSeq;
  }

  /**
   * Identifier of an account in the derived key cache. The password is part of it, for a connection using another
   * password to never sign with a key that is not its own, and it is hashed, the cache not having to hold passwords.
   *
   * @param opts  connection options
   * @param user  account user
   * @returns {string|null} cache key, null when the key of this account is not kept
   */
  static cacheKey(opts, user) {
    const password = opts.password || '';
    if (typeof password !== 'string') return null;
    const hash = crypto.createHash('sha256');
    for (const part of [opts.socketPath || `${opts.host}:${opts.port}`, user || '', password]) {
      const bytes = Buffer.from(part, 'utf8');
      // length prefixed, for ("ab", "c") and ("a", "bc") to differ
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      // identifier of a cache entry, not password-at-rest storage: a slow KDF does not apply.
      // codeql[js/insufficient-password-hash]
      hash.update(length).update(bytes);
    }
    return hash.digest('hex');
  }

  /** Forget every derived key. */
  static clearKeyCache() {
    keyCache.clear();
  }

  /**
   * Indicate if the server accepts a signed nonce it has not been asked the ext-salt for (MDEV-34846). Servers
   * before that only accept an empty packet first, and fail the authentication for anything else: there is no
   * capability to rely on, only the version.
   *
   * @param info  connection information
   * @returns {boolean} true if the ext-salt request can be skipped
   */
  static canSkipExtSaltRequest(info) {
    return info.isMariaDB() && info.hasMinVersion(13, 3, 0);
  }

  /**
   * Authentication data to answer at once, without asking the server for the ext-salt: the signed nonce when the
   * key of this account is known, nothing if not. This is the answer of the handshake response, when the server
   * proposes parsec in its initial handshake (MDEV-12320).
   *
   * @param opts  connection options
   * @param info  connection information
   * @returns {Buffer} authentication data, empty when the key is not known
   */
  handshakeResponse(opts, info) {
    // user of a COM_CHANGE_USER is the one of the command
    const cmdOpts = this.cmdParam && this.cmdParam.opts;
    this.#cacheKey = ParsecAuth.cacheKey(opts, (cmdOpts && cmdOpts.user) || opts.user);
    this.onPacketReceive = this.response;
    const key = ParsecAuth.canSkipExtSaltRequest(info) ? cachedKey(this.#cacheKey) : undefined;
    return key ? this.signedResponse(key) : Buffer.alloc(0);
  }

  start(out, opts, info) {
    const response = this.handshakeResponse(opts, info);
    out.startPacket(this);
    if (response.length > 0) {
      // key is already known: sign at once, saving the ext-salt round-trip
      out.writeBuffer(response, 0, response.length);
      out.flushPacket();
      this.emit('send_end');
    } else {
      out.writeEmptyPacket(true); // indicate need salt
      this.onPacketReceive = this.requestForSalt;
    }
  }

  /**
   * Server answer when the ext-salt has not been requested with an empty packet: the nonce has been signed at once,
   * or nothing has been answered in the handshake response.
   */
  response(packet, out, opts, info) {
    switch (packet.peek()) {
      // OK, authentication switch or error: not for this plugin. The ext-salt never begins with one of those, the
      // server escaping them with a 0x01 byte.
      case 0x00:
      case 0xfe:
      case 0xff:
        return this.multiAuthResolver(packet, out, opts, info);

      // ext-salt, of a server that has been answered nothing, or that does not accept the signature
      default:
        return this.requestForSalt(packet, out, opts, info);
    }
  }

  requestForSalt(packet, out, opts, info) {
    if (!this.parseExtSalt(packet.readBufferRemaining(), opts, info)) return;
    this.sendScramble(out, opts, info);
  }

  /**
   * Maximum PBKDF2 iteration factor accepted from the server, given the time available to establish
   * the connection. The bound is capped by {@link MAX_ITERATION_FACTOR} whatever the budget is.
   *
   * @param connectTimeout  connectTimeout option value (0 or NaN meaning no timeout configured)
   * @returns {number} maximum accepted iteration factor, in [0, MAX_ITERATION_FACTOR]
   */
  static maxIterationFactor(connectTimeout) {
    const budget = connectTimeout > 0 ? connectTimeout : DEFAULT_CONNECT_TIMEOUT_BUDGET;
    const affordable = Math.floor(Math.log2((PBKDF2_ROUNDS_PER_MS * budget) / 1024));
    return Math.min(MAX_ITERATION_FACTOR, Math.max(0, affordable));
  }

  /**
   * Parse the server ext-salt: KDF algorithm, iteration factor and salt.
   *
   * @param extSalt server ext-salt
   * @param opts    connection options
   * @param info    connection information
   * @returns {boolean} true when ext-salt is valid, false when the command has been rejected
   */
  parseExtSalt(extSalt, opts, info) {
    let pos = 0;
    if (extSalt[pos] == 0x01) pos += 1;

    if (extSalt.length < pos + 2 || extSalt[pos] !== 0x50) {
      // expected 'P' for KDF algorithm (PBKDF2)
      this.throwError(
        Errors.createFatalError('Wrong parsec authentication format', Errors.client.ER_AUTHENTICATION_BAD_PACKET, info),
        info
      );
      return false;
    }

    const iterationFactor = extSalt[pos + 1];
    const maxIterationFactor = ParsecAuth.maxIterationFactor(opts.connectTimeout);
    if (iterationFactor > maxIterationFactor) {
      // server asks for more key derivation work than this connection can afford
      this.throwError(
        Errors.createFatalError(
          `Parsec authentication iteration factor ${iterationFactor} exceeds the maximum permitted value ` +
            `${maxIterationFactor} (${1024 << maxIterationFactor} PBKDF2 rounds)`,
          Errors.client.ER_AUTHENTICATION_BAD_PACKET,
          info
        ),
        info
      );
      return false;
    }

    this.iterations = iterationFactor;
    this.salt = extSalt.slice(pos + 2);
    return true;
  }

  sendScramble(out, opts, info) {
    // any packet received while the derivation is running can only be an error packet: let the
    // authentication resolver handle it rather than re-entering the ext-salt parsing.
    this.onPacketReceive = this.multiAuthResolver;

    const extSalt = Buffer.concat([Buffer.from([0x50, this.iterations]), this.salt]);
    // a key derived with this very ext-salt does not have to be derived again
    const knownKey = cachedKey(this.#cacheKey);
    if (knownKey && knownKey.extSalt.equals(extSalt)) return this.sendSignedResponse(knownKey, out, info);

    // asynchronous PBKDF2: the derivation runs on the libuv threadpool. The synchronous variant would
    // block the event loop for the whole (server-driven) computation, freezing every other connection,
    // query and timer of the process - including the connectTimeout timer meant to interrupt it.
    const pwd = Array.isArray(opts.password) ? opts.password[0] : opts.password;
    crypto.pbkdf2(pwd || '', this.salt, 1024 << this.iterations, 32, 'sha512', (err, derivedKey) => {
      if (err) {
        return this.throwError(
          Errors.createFatalError(
            `Error during parsec authentication key derivation: ${err.message}`,
            Errors.client.ER_AUTHENTICATION_BAD_PACKET,
            info
          ),
          info
        );
      }
      let key;
      try {
        const privateKey = crypto.createPrivateKey({
          key: Buffer.concat([pkcs8Ed25519header, derivedKey]),
          format: 'der',
          type: 'pkcs8'
        });
        // raw public key: the last 32 bytes of its DER encoding
        const publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32);
        key = { extSalt, privateKey, publicKey };
      } catch (e) {
        return this.throwError(
          Errors.createFatalError(
            `Error during parsec authentication: ${e.message}`,
            Errors.client.ER_AUTHENTICATION_BAD_PACKET,
            info
          ),
          info
        );
      }
      if (this.#cacheKey) {
        keyCache.delete(this.#cacheKey);
        keyCache.set(this.#cacheKey, key);
        // least recently used is the first one
        if (keyCache.size > KEY_CACHE_SIZE) keyCache.delete(keyCache.keys().next().value);
      }
      this.sendSignedResponse(key, out, info);
    });
  }

  /**
   * Client answer: a client nonce, followed by the signature of the server nonce and of the client nonce.
   *
   * @param key derived key to sign with
   * @returns {Buffer} client nonce (32 bytes) + signature (64 bytes)
   */
  signedResponse(key) {
    this.#hash = Buffer.concat([key.extSalt, key.publicKey]);
    const clientScramble = crypto.randomBytes(32);
    const signature = crypto.sign(null, Buffer.concat([this.pluginData, clientScramble]), key.privateKey);
    return Buffer.concat([clientScramble, signature]);
  }

  sendSignedResponse(key, out, info) {
    try {
      const response = this.signedResponse(key);
      out.startPacket(this);
      out.writeBuffer(response.subarray(0, 32), 0, 32);
      out.writeBuffer(response.subarray(32), 0, 64);
      out.flushPacket();
      this.emit('send_end');
    } catch (e) {
      // the connection might have been closed while the derivation was running
      this.throwError(
        Errors.createFatalError(
          `Error during parsec authentication: ${e.message}`,
          Errors.client.ER_AUTHENTICATION_BAD_PACKET,
          info
        ),
        info
      );
    }
  }

  isMitmProof() {
    return true;
  }

  hash(conf) {
    return this.#hash;
  }
}

export default ParsecAuth;
