// Desktop-only JSONL proxy. No coordinator, app-server, game or credential import.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {loadIdentity, connectSecure} from './secure_transport.mjs';

const TRANSPORT_CODES = new Set(['peer_closed','transport_error','receive_buffer_limit','heartbeat_timeout',
  'heartbeat_queue_limit','local_closed','send_backpressure_timeout','frame_size_limit','message_rate_limit',
  'invalid_frame','message_must_be_object','invalid_heartbeat','invalid_json','unexpected_pong',
  'incomplete_frame_timeout','json_complexity_limit','message_too_large','invalid_json_value']);

export async function readRemoteConfig(filename) {
  if (!path.isAbsolute(filename ?? '')) throw new Error('remote_config_requires_absolute_path');
  const value = JSON.parse(await readFile(filename, 'utf8'));
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      typeof value.host !== 'string' || !value.host.trim() || /[\s/\\]/.test(value.host) ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
    throw new Error('invalid_remote_config');
  const allowed = new Set(['host', 'port', 'pfxPath', 'certificatePath', 'peerCertificatePath']);
  if (Object.keys(value).some(key => !allowed.has(key))) throw new Error('unknown_remote_config_field');
  const config = {host: value.host, port: value.port};
  for (const field of ['pfxPath', 'certificatePath', 'peerCertificatePath']) {
    if (typeof value[field] !== 'string' || !value[field]) throw new Error('missing_remote_identity_path');
    config[field] = path.resolve(path.dirname(filename), value[field]);
  }
  return config;
}

export async function serveRemote({config, input = process.stdin, output = process.stdout,
  identityLoader = loadIdentity, connector = connectSecure} = {}) {
  const write = value => output.write(JSON.stringify(value) + '\n');
  let peer;
  try {
    const identity = await identityLoader(config);
    peer = await connector({host: config.host, port: config.port, identity});
  } catch {
    // Authentication errors can contain local identity paths; keep diagnostics generic.
    write({event: 'remote_disconnected', reason: 'connection_failed', result_unknown: true, transport_code: 'unknown'});
    return {connected: false};
  }
  const pending = new Map();
  let closed = false;
  let gracefulClose = false;
  const lines = createInterface({input});
  const disconnect = detail => {
    if (closed) return;
    closed = true;
    for (const [id] of pending) write({id, ok: false,
      error: {message: 'remote_disconnected_result_unknown', code: 'RESULT_UNKNOWN'}});
    pending.clear();
    const transport_code = TRANSPORT_CODES.has(detail?.code) ? detail.code : 'unknown';
    write({event: 'remote_disconnected', reason: gracefulClose ? 'session_closed' : 'connection_closed',
      result_unknown: !gracefulClose, transport_code});
    lines.close();
    input.pause();
    try { peer.close(); } catch { /* Local transport is already terminal. */ }
  };
  peer.on('close', disconnect);
  peer.on('error', () => disconnect());
  peer.on('message', message => {
    if (closed || !message || Array.isArray(message) || typeof message !== 'object') return;
    if ('event' in message) { write(message); return; }
    const key = String(message.id);
    if (!pending.has(key)) return;
    const op = pending.get(key);
    pending.delete(key);
    write(message);
    if (op === 'close' && message.ok === true) {
      gracefulClose = true;
      peer.close();
    }
  });
  lines.on('line', line => {
    let request;
    try {
      request = JSON.parse(line);
      if (!request || Array.isArray(request) || !['string', 'number'].includes(typeof request.id) ||
          typeof request.op !== 'string' || request.args == null || typeof request.args !== 'object' ||
          Array.isArray(request.args)) throw new Error('invalid_request');
      if (closed) throw new Error('remote_connection_closed');
      const id = String(request.id);
      if (pending.has(id)) throw new Error('duplicate_request_id');
      // Reject desktop paths before they can cross the authenticated transport.
      if (['initialize', 'restart_session', 'connect_game'].includes(request.op) && Object.keys(request.args).length)
        throw new Error('remote_host_paths_forbidden');
      if (request.op === 'login' && (request.args.mode !== 'device_code' || Object.keys(request.args).length !== 1))
        throw new Error('remote_device_login_required');
      pending.set(id, request.op);
      try { peer.send(request); }
      catch { pending.delete(id); disconnect(); throw new Error('remote_send_result_unknown'); }
    } catch (error) {
      write({id: request?.id ?? null, ok: false, error: {message: error.message}});
    }
  });
  lines.on('close', () => { if (!closed) peer.close(); });
  write({event: 'remote_ready'});
  return {connected: true, peer, lines, pending};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('node24_required');
    if (process.argv.length !== 4 || process.argv[2] !== '--remote-config') throw new Error('remote_config_required');
    const config = await readRemoteConfig(process.argv[3]);
    await serveRemote({config});
  } catch {
    process.stdout.write(JSON.stringify({event: 'remote_disconnected', reason: 'configuration_failed', result_unknown: true, transport_code: 'unknown'}) + '\n');
    process.exitCode = 1;
  }
}
