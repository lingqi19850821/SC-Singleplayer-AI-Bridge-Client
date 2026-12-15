// Local device preparation only. Never connects, listens, installs trust or copies a private key.
import {randomUUID, X509Certificate} from 'node:crypto';
import tls from 'node:tls';
import {open, lstat, readdir, realpath, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DEFAULT_PORT, SERVER_NAME} from './protocol.mjs';

const execute = promisify(execFile);
const MAX_BYTES = 65536, INPUT_BYTES = 16384;
const systemRoot = process.env.SystemRoot;
const windowsRoot = typeof systemRoot === 'string' && /^[a-z]:[\\/]/i.test(systemRoot) &&
  path.win32.isAbsolute(systemRoot) && !/[:\0]/.test(systemRoot.slice(2)) ? systemRoot : 'C:/Windows';
const POWERSHELL = path.win32.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SCRIPT = fileURLToPath(new URL('./create-identity.ps1', import.meta.url));
const IDENTITY_FIELDS = ['pfxPath', 'certificatePath', 'peerCertificatePath'];
const LEGACY_HOST_FIELDS = ['initialize', 'game'];
const error = code => Object.assign(new Error(code), {code});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function absolute(value) {
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) || value.includes('\0') ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || /[:<>"|?*]/.test(value.slice(2)) || /[ .](?:[\\/]|$)/.test(value) ||
        value.slice(3).split(/[\\/]/).some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))))
    throw error('absolute_local_path_required');
  return path.resolve(value);
}
async function safePath(filename) {
  let current = absolute(filename);
  for (;;) {
    try { const info = await lstat(current); if (info.isSymbolicLink()) throw error('reparse_path_forbidden'); }
    catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  return absolute(filename);
}
async function info(filename) { try { return await lstat(filename); } catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; } }
async function boundedRead(filename) {
  await safePath(filename);
  const handle = await open(filename, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_BYTES) throw error('file_limit_or_link_forbidden');
    const data = Buffer.alloc(MAX_BYTES + 1);
    const {bytesRead} = await handle.read(data, 0, data.length, 0);
    if (bytesRead > MAX_BYTES) throw error('file_limit_or_link_forbidden');
    return data.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
export function validatePublicCertificate(data, now = Date.now()) {
  if (!Buffer.isBuffer(data)) data = Buffer.from(data);
  if (data.length < 1 || data.length > MAX_BYTES) throw error('certificate_size_limit');
  const text = data.toString('utf8');
  if (/PRIVATE KEY|PKCS12|BEGIN.*KEY/.test(text)) throw error('private_material_forbidden');
  if (!/^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(text)) throw error('single_public_pem_required');
  let certificate;
  try { certificate = new X509Certificate(text); } catch { throw error('invalid_public_certificate'); }
  if (certificate.subjectAltName !== `DNS:${SERVER_NAME}` || !certificate.checkHost(SERVER_NAME, {subject: 'never', wildcards: false})) throw error('certificate_name_mismatch');
  if (!(Date.parse(certificate.validFrom) <= now && now <= Date.parse(certificate.validTo))) throw error('certificate_expired_or_not_yet_valid');
  if (certificate.ca || certificate.publicKey.asymmetricKeyType !== 'rsa' || certificate.publicKey.asymmetricKeyDetails.modulusLength < 3072 ||
      !certificate.keyUsage?.includes('1.3.6.1.5.5.7.3.1') || !certificate.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
      certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) throw error('invalid_device_certificate');
  return {certificate, pem: certificate.toString() + '\n'};
}
function files(directory, role = 'desktop') {
  if (role !== 'desktop' && role !== 'host') throw error('invalid_identity_role');
  return {pfxPath: path.join(directory, 'identity.pfx'), certificatePath: path.join(directory, 'certificate.pem'),
    peerCertificatePath: path.join(directory, 'peer-certificate.pem'),
    configPath: path.join(directory, role === 'host' ? 'host.json' : 'connection.json')};
}
function endpoint(host, port, {allowLoopback = false} = {}) {
  if (typeof host !== 'string' || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host)) throw error('private_ipv4_required');
  const ip = host.split('.').map(Number);
  const privateLan = ip[0] === 10 || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 192 && ip[1] === 168);
  if (ip.some(part => part > 255) || (!privateLan && !(allowLoopback && host === '127.0.0.1'))) throw error('private_ipv4_required');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw error('invalid_port');
}
async function ownIdentity(directory) {
  const names = files(directory), pfx = await info(names.pfxPath), cert = await info(names.certificatePath);
  if (!pfx && !cert) return null;
  if (!pfx || !cert) throw error('partial_identity_requires_manual_recovery');
  if (process.platform !== 'win32') throw error('windows_required');
  try { await execute(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-OutputDirectory', directory, '-ValidateOnly'], {windowsHide: true, timeout: 15000, maxBuffer: 4096}); }
  catch { throw error('identity_owner_acl_invalid'); }
  const own = validatePublicCertificate(await boundedRead(names.certificatePath));
  const privateBytes = await boundedRead(names.pfxPath);
  try {
    const context = tls.createSecureContext({pfx: privateBytes, passphrase: '', minVersion: 'TLSv1.3'});
    // An unconnected TLS object exposes the loaded local certificate without network activity.
    const socket = new tls.TLSSocket(undefined, {secureContext: context});
    try { if (!socket.getCertificate()?.raw?.equals(own.certificate.raw)) throw error('identity_public_private_mismatch'); }
    finally { socket.destroy(); }
  } catch (cause) { if (cause.code === 'identity_public_private_mismatch') throw cause; throw error('invalid_private_identity'); }
  return own;
}
async function readConfig(directory, role) {
  const names = files(directory, role);
  if (!(await info(names.configPath))) return null;
  let config;
  try { config = JSON.parse((await boundedRead(names.configPath)).toString('utf8')); } catch { throw error('invalid_connection_config'); }
  const required = ['host', 'port', ...IDENTITY_FIELDS];
  const allowed = role === 'host' ? [...required, ...LEGACY_HOST_FIELDS] : required;
  if (!object(config) || required.some(key => !Object.hasOwn(config, key)) ||
      Object.keys(config).some(key => !allowed.includes(key))) throw error('invalid_connection_config');
  endpoint(config.host, config.port, {allowLoopback: role === 'host'});
  for (const key of IDENTITY_FIELDS) {
    if (typeof config[key] !== 'string' || !config[key]) throw error('connection_identity_paths_changed');
    const configured = path.resolve(directory, config[key]);
    if (configured === names[key]) continue;
    try {
      // Reuse existing path spelling only when it resolves to the fixed identity files.
      if (await realpath(await safePath(configured)) === await realpath(names[key])) continue;
    } catch { /* Unable to prove this is the expected local file. */ }
    throw error('connection_identity_paths_changed');
  }
  return config;
}
export async function status(directory, role = 'desktop') {
  directory = await safePath(directory);
  const stat = await info(directory);
  if (stat && !stat.isDirectory()) throw error('identity_directory_required');
  const names = files(directory, role), own = await ownIdentity(directory);
  const result = {directory, identity_ready: !!own, peer_ready: false, public_certificate_path: names.certificatePath, peer_certificate_path: names.peerCertificatePath, config_valid: false};
  if (await info(names.peerCertificatePath)) {
    if (!own) throw error('peer_without_local_identity');
    const peer = validatePublicCertificate(await boundedRead(names.peerCertificatePath));
    if (peer.certificate.raw.equals(own.certificate.raw)) throw error('peer_must_be_other_device');
    result.peer_ready = true;
  }
  try {
    const config = await readConfig(directory, role);
    if (config && own && result.peer_ready) Object.assign(result, {config_valid: true, connection_config_path: names.configPath, host: config.host, port: config.port});
    else if (config) result.config_error = 'pairing_required';
  } catch (cause) { result.config_error = cause.code || 'invalid_connection_config'; }
  return result;
}
export async function prepare(directory, role = 'desktop') {
  directory = await safePath(directory);
  files(directory, role);
  const existing = await info(directory);
  if (existing && !existing.isDirectory()) throw error('identity_directory_required');
  if (await ownIdentity(directory)) return status(directory, role);
  if (existing && (await readdir(directory)).length) throw error('identity_directory_must_be_empty');
  if (process.platform !== 'win32') throw error('windows_required');
  try { await execute(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-OutputDirectory', directory], {windowsHide: true, timeout: 90000, killSignal: 'SIGKILL', maxBuffer: 16384}); }
  catch { throw error('identity_creation_failed'); }
  return status(directory, role);
}
async function writeNew(filename, data) {
  await safePath(filename);
  const handle = await open(filename, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}
export async function importPeer(directory, filename, role = 'desktop') {
  directory = await safePath(directory);
  const {peerCertificatePath: target} = files(directory, role);
  const own = await ownIdentity(directory); if (!own) throw error('local_identity_required');
  const peer = validatePublicCertificate(await boundedRead(absolute(filename)));
  if (peer.certificate.raw.equals(own.certificate.raw)) throw error('peer_must_be_other_device');
  if (await info(target)) {
    const previous = validatePublicCertificate(await boundedRead(target));
    if (!previous.certificate.raw.equals(peer.certificate.raw)) throw error('peer_trust_already_exists');
  } else await writeNew(target, peer.pem);
  return status(directory, role);
}
export async function exportPublic(directory, filename) {
  directory = await safePath(directory); filename = await safePath(filename);
  const own = await ownIdentity(directory); if (!own) throw error('local_identity_required');
  if (!['.pem', '.crt', '.cer'].includes(path.extname(filename).toLowerCase())) throw error('public_certificate_extension_required');
  await writeNew(filename, own.pem);
  return {public_certificate_path: filename};
}
export async function saveConfig(directory, host, port = DEFAULT_PORT, role = 'desktop') {
  directory = await safePath(directory); endpoint(host, port);
  const state = await status(directory, role);
  if (!state.identity_ready || !state.peer_ready) throw error('pairing_required');
  // An existing config may change only endpoint fields, never trust or private paths.
  const current = await readConfig(directory, role);
  const names = files(directory, role);
  const config = current ? {...current, host, port} : {
    host, port, pfxPath: names.pfxPath, certificatePath: names.certificatePath,
    peerCertificatePath: names.peerCertificatePath,
  };
  const temporary = path.join(directory, `${path.basename(names.configPath)}-${randomUUID()}.tmp`);
  try { await writeNew(temporary, JSON.stringify(config, null, 2) + '\n'); await safePath(names.configPath); await rename(temporary, names.configPath); }
  finally { await unlink(temporary).catch(cause => { if (cause.code !== 'ENOENT') throw cause; }); }
  return status(directory, role);
}
export async function handleRequest(request) {
  if (!object(request) || typeof request.op !== 'string') throw error('invalid_request');
  const fields = {prepare: ['op', 'directory'], status: ['op', 'directory'], import_peer: ['op', 'directory', 'path'], export_public: ['op', 'directory', 'path'], save_config: ['op', 'directory', 'host', 'port']};
  if (!Object.hasOwn(fields, request.op) || Object.keys(request).some(key => key !== 'role' && !fields[request.op].includes(key))) throw error('invalid_request');
  const {directory, role = 'desktop'} = request;
  if (role !== 'desktop' && role !== 'host') throw error('invalid_identity_role');
  switch (request.op) {
    case 'prepare': return prepare(directory, role);
    case 'status': return status(directory, role);
    case 'import_peer': return importPeer(directory, request.path, role);
    case 'export_public': return exportPublic(directory, request.path);
    case 'save_config': return saveConfig(directory, request.host, request.port, role);
  }
}
async function main() {
  try {
    let input = Buffer.alloc(0);
    for await (const chunk of process.stdin) {
      if (input.length + chunk.length > INPUT_BYTES) throw error('input_size_limit');
      input = Buffer.concat([input, chunk]);
    }
    let request; try { request = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(input)); } catch { throw error('invalid_json_request'); }
    process.stdout.write(JSON.stringify({ok: true, result: await handleRequest(request)}) + '\n');
  } catch (cause) {
    const code = /^[a-z_]+$/.test(cause.code ?? '') ? cause.code : 'local_identity_operation_failed';
    process.stdout.write(JSON.stringify({ok: false, error: {code, message: code}}) + '\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
