import tls from 'node:tls';
import {constants, X509Certificate, timingSafeEqual, randomBytes} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {SERVER_NAME, ALPN_PROTOCOL, WIRE_VERSION} from './protocol.mjs';

export {SERVER_NAME};
export const LIMITS = Object.freeze({
  identityBytes: 64 * 1024, frameBytes: 2 * 1024 * 1024, receiveBytes: 4 * 1024 * 1024,
  queueBytes: 8 * 1024 * 1024, queueMessages: 64, jsonDepth: 32, jsonNodes: 16384,
  messagesPerSecond: 128, handshakeMs: 5000, frameMs: 5000, drainMs: 5000,
  heartbeatMs: 5000, heartbeatTimeoutMs: 15000, pendingConnections: 4,
});

function fail(code) { return Object.assign(new Error(code), {code}); }
function same(a, b) { return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && timingSafeEqual(a, b); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

// Bound traversal before stringify, including local callers. Accessors/toJSON are
// rejected so validation cannot execute a payload's custom serializer.
function validateJSON(root) {
  let nodes = 0, bytes = 0;
  const seen = new Set();
  function visit(value, depth) {
    if (++nodes > LIMITS.jsonNodes || depth > LIMITS.jsonDepth) throw fail('json_complexity_limit');
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (typeof value === 'string') { bytes += Buffer.byteLength(value); if (bytes > LIMITS.frameBytes) throw fail('message_too_large'); return; }
    if (typeof value !== 'object' || seen.has(value)) throw fail('invalid_json_value');
    const proto = Object.getPrototypeOf(value);
    if ((!Array.isArray(value) && proto !== Object.prototype && proto !== null) || 'toJSON' in value) throw fail('invalid_json_value');
    seen.add(value);
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) throw fail('invalid_json_value');
      bytes += Buffer.byteLength(key);
      if (bytes > LIMITS.frameBytes) throw fail('message_too_large');
      visit(descriptor.value, depth + 1);
    }
    seen.delete(value);
  }
  if (!object(root)) throw fail('message_must_be_object');
  visit(root, 0);
}

async function boundedRead(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size < 1 || info.size > LIMITS.identityBytes) throw fail('identity_file_limit');
  const data = await readFile(path);
  if (data.length > LIMITS.identityBytes) throw fail('identity_file_limit');
  return data;
}

/** Own private PFX never leaves this process. Exchange only certificate.pem. */
export async function loadIdentity({pfxPath, certificatePath, peerCertificatePath}) {
  const [pfx, cert, peerCert] = await Promise.all([boundedRead(pfxPath), boundedRead(certificatePath), boundedRead(peerCertificatePath)]);
  const own = new X509Certificate(cert), peer = new X509Certificate(peerCert);
  for (const certificate of [own, peer]) {
    if (!certificate.checkHost(SERVER_NAME, {subject: 'never'})) throw fail('certificate_name_mismatch');
    const now = Date.now();
    if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) throw fail('certificate_expired_or_not_yet_valid');
  }
  // OpenSSL validates that this PFX is loadable. The remote leaf pin also
  // rejects a PFX whose certificate differs from the exchanged public PEM.
  const context = tls.createSecureContext({pfx, passphrase: '', minVersion: 'TLSv1.3'});
  return Object.freeze({pfx, cert, peerCert, certRaw: own.raw, peerCertRaw: peer.raw, context});
}

function verifyPeer(socket, identity) {
  if (!socket.authorized) throw fail('peer_unauthorized');
  const cert = socket.getPeerCertificate();
  if (!same(cert?.raw, identity.peerCertRaw)) throw fail('peer_pin_mismatch');
  const error = tls.checkServerIdentity(SERVER_NAME, cert);
  if (error) throw fail('peer_name_mismatch');
}

/** Events: message(object), close({code}). No error event requiring a listener.
 * send() synchronously validates/enqueues only; socket writes run next turn.
 * send never retries or replays. Consumers must not block EventEmitter callbacks.
 */
export class Peer extends EventEmitter {
  #socket; #queue = []; #bytes = 0; #outSeq = 0; #inSeq = 0;
  #input = Buffer.alloc(0); #scheduled = false; #parsing = false; #blocked = false;
  #closed = false; #reason = 'peer_closed'; #frameTimer; #drainTimer; #heartbeat;
  #windowStart = Date.now(); #windowCount = 0; #ping;
  constructor(socket) {
    super();
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('error', () => this.#abort('transport_error'));
    socket.on('close', () => {
      this.#closed = true;
      clearInterval(this.#heartbeat); clearTimeout(this.#frameTimer); clearTimeout(this.#drainTimer);
      this.#queue.length = 0; this.#bytes = 0; this.#input = Buffer.alloc(0);
      this.emit('close', {code: this.#reason});
    });
    socket.on('end', () => this.#abort('peer_closed'));
    socket.on('drain', () => { this.#blocked = false; clearTimeout(this.#drainTimer); this.#schedule(); });
    socket.on('data', chunk => {
      if (this.#closed) return;
      if (chunk.length + this.#input.length > LIMITS.receiveBytes) return this.#abort('receive_buffer_limit');
      this.#input = Buffer.concat([this.#input, chunk]);
      this.#parse();
    });
    this.#heartbeat = setInterval(() => {
      if (this.#ping && Date.now() - this.#ping.at >= LIMITS.heartbeatTimeoutMs) return this.#abort('heartbeat_timeout');
      if (!this.#ping) {
        this.#ping = {nonce: randomBytes(12).toString('hex'), at: Date.now()};
        try { this.#enqueue('ping', this.#ping.nonce); } catch { this.#abort('heartbeat_queue_limit'); }
      }
    }, LIMITS.heartbeatMs);
    this.#heartbeat.unref();
  }
  get closed() { return this.#closed; }
  send(value) { validateJSON(value); this.#enqueue('data', value); }
  close() { this.#abort('local_closed'); }
  #abort(code) {
    if (this.#closed) return;
    this.#closed = true; this.#reason = code;
    clearInterval(this.#heartbeat); clearTimeout(this.#frameTimer); clearTimeout(this.#drainTimer);
    this.#socket.destroy();
  }
  #enqueue(type, body) {
    if (this.#closed || this.#socket.destroyed) throw fail('peer_closed');
    const sequence = this.#outSeq + 1;
    if (!Number.isSafeInteger(sequence)) throw fail('sequence_exhausted');
    const frameData = {v: WIRE_VERSION, seq: sequence, type, body};
    const encoded = Buffer.from(JSON.stringify(frameData));
    // Envelope depth/nodes count against the same wire limits as incoming data.
    if (type === 'data') validateJSON(frameData);
    if (encoded.length > LIMITS.frameBytes) throw fail('message_too_large');
    if (this.#queue.length >= LIMITS.queueMessages || this.#bytes + this.#socket.writableLength + encoded.length + 4 > LIMITS.queueBytes) throw fail('send_queue_limit');
    const frame = Buffer.allocUnsafe(encoded.length + 4);
    frame.writeUInt32BE(encoded.length); encoded.copy(frame, 4);
    this.#outSeq = sequence; this.#queue.push(frame); this.#bytes += frame.length;
    this.#schedule();
  }
  #schedule() {
    if (this.#scheduled || this.#blocked || this.#closed) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      if (this.#closed || this.#blocked) return;
      for (let count = 0; count < 16 && this.#queue.length; count++) {
        const frame = this.#queue.shift(); this.#bytes -= frame.length;
        if (!this.#socket.write(frame)) {
          this.#blocked = true;
          this.#drainTimer = setTimeout(() => this.#abort('send_backpressure_timeout'), LIMITS.drainMs);
          this.#drainTimer.unref();
          break;
        }
      }
      if (this.#queue.length) this.#schedule();
    });
  }
  #parse() {
    if (this.#parsing || this.#closed) return;
    this.#parsing = true;
    setImmediate(() => {
      this.#parsing = false;
      if (this.#closed) return;
      let count = 0;
      while (this.#input.length >= 4 && count++ < 16 && !this.#closed) {
        const length = this.#input.readUInt32BE(0);
        if (!length || length > LIMITS.frameBytes) return this.#abort('frame_size_limit');
        if (this.#input.length < length + 4) break;
        clearTimeout(this.#frameTimer); this.#frameTimer = undefined;
        const payload = this.#input.subarray(4, length + 4);
        this.#input = this.#input.subarray(length + 4);
        if (Date.now() - this.#windowStart >= 1000) { this.#windowStart = Date.now(); this.#windowCount = 0; }
        if (++this.#windowCount > LIMITS.messagesPerSecond) return this.#abort('message_rate_limit');
        let frame;
        try {
          // Fatal decoding prevents malformed UTF-8 being silently replaced.
          frame = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(payload));
          validateJSON(frame);
          if (frame.v !== WIRE_VERSION || !Number.isSafeInteger(frame.seq) || frame.seq !== this.#inSeq + 1 || !['data', 'ping', 'pong'].includes(frame.type) || Object.keys(frame).sort().join(',') !== 'body,seq,type,v') throw fail('invalid_frame');
          this.#inSeq = frame.seq;
          if (frame.type === 'data') {
            if (!object(frame.body)) throw fail('message_must_be_object');
          } else if (typeof frame.body !== 'string' || !/^[a-f0-9]{24}$/.test(frame.body)) throw fail('invalid_heartbeat');
        } catch (error) { return this.#abort(error.code || 'invalid_json'); }
        if (frame.type === 'data') this.emit('message', frame.body);
        else if (frame.type === 'ping') {
          try { this.#enqueue('pong', frame.body); } catch { return this.#abort('heartbeat_queue_limit'); }
        } else if (this.#ping?.nonce === frame.body) this.#ping = undefined;
        else return this.#abort('unexpected_pong');
      }
      if (!this.#input.length) return;
      if (this.#input.length >= 4 && this.#input.readUInt32BE(0) + 4 <= this.#input.length) return this.#parse();
      if (!this.#frameTimer) {
        this.#frameTimer = setTimeout(() => this.#abort('incomplete_frame_timeout'), LIMITS.frameMs);
        this.#frameTimer.unref();
      }
    });
  }
}

function options(identity) {
  return {pfx: identity.pfx, passphrase: '', ca: identity.peerCert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    rejectUnauthorized: true, requestCert: true, ALPNProtocols: [ALPN_PROTOCOL],
    secureOptions: constants.SSL_OP_NO_TICKET};
}

/** Returns a listening Node TLS server. await server.closeAsync() closes its peer
 * and pending handshakes before waiting for the standard server.close callback. */
export async function createSecureServer({host, port, identity, onPeer, onDisconnect = () => {}}) {
  if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 0 || port > 65535 || typeof onPeer !== 'function') throw fail('invalid_server_options');
  let active, closing = false;
  const sockets = new Map();
  const server = tls.createServer({...options(identity), handshakeTimeout: LIMITS.handshakeMs}, socket => {
    try { verifyPeer(socket, identity); } catch { socket.destroy(); return; }
    if (closing || active || socket.alpnProtocol !== ALPN_PROTOCOL) { socket.destroy(); return; }
    const peer = new Peer(socket); active = peer;
    peer.once('close', result => { if (active === peer) active = undefined; onDisconnect(result); });
    try { onPeer(peer); } catch { peer.close(); }
  });
  server.on('connection', socket => {
    if (closing || active || sockets.size >= LIMITS.pendingConnections) { socket.destroy(); return; }
    const timer = setTimeout(() => socket.destroy(), LIMITS.handshakeMs);
    sockets.set(socket, timer);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });
  });
  server.on('secureConnection', socket => {
    // connection supplies the raw socket; secureConnection supplies TLSSocket.
    // A connection tuple is unique among simultaneous sockets on this server.
    for (const [raw, timer] of sockets) {
      if (raw.remotePort === socket.remotePort && raw.remoteAddress === socket.remoteAddress) clearTimeout(timer);
    }
  });
  // TLS failures are intentionally not surfaced with certificate/identity data.
  server.on('tlsClientError', () => {});
  let closePromise;
  server.closeAsync = () => closePromise ??= new Promise((resolve, reject) => {
    closing = true; active?.close(); for (const socket of sockets.keys()) socket.destroy();
    server.close(error => error ? reject(error) : resolve());
  });
  await new Promise((resolve, reject) => {
    const failed = error => { server.removeListener('listening', ready); reject(error); };
    const ready = () => { server.removeListener('error', failed); resolve(); };
    server.once('error', failed); server.once('listening', ready); server.listen({host, port, backlog: LIMITS.pendingConnections});
  });
  return server;
}

export async function connectSecure({host, port, identity}) {
  if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65535) throw fail('invalid_client_options');
  return new Promise((resolve, reject) => {
    const socket = tls.connect({...options(identity), host, port, servername: SERVER_NAME,
      checkServerIdentity: (name, cert) => tls.checkServerIdentity(SERVER_NAME, cert)});
    const timer = setTimeout(() => failed(fail('handshake_timeout')), LIMITS.handshakeMs);
    timer.unref();
    function failed(error) { clearTimeout(timer); socket.destroy(); reject(error); }
    socket.once('error', failed);
    socket.once('close', () => { clearTimeout(timer); reject(fail('handshake_closed')); });
    socket.once('secureConnect', () => {
      try { verifyPeer(socket, identity); if (socket.alpnProtocol !== ALPN_PROTOCOL) throw fail('protocol_mismatch'); }
      catch (error) { failed(error); return; }
      clearTimeout(timer); socket.removeListener('error', failed);
      resolve(new Peer(socket));
    });
  });
}
