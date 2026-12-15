import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createSecureServer, loadIdentity} from './secure_transport.mjs';

const identityScript = fileURLToPath(new URL('./desktop_identity.mjs', import.meta.url));
const frontendScript = fileURLToPath(new URL('./remote_frontend.mjs', import.meta.url));
const windows = process.platform === 'win32';

async function setup(request) {
  const processHandle = spawn(process.execPath, [identityScript], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exit = once(processHandle, 'close');
  let output = '';
  processHandle.stdout.setEncoding('utf8').on('data', data => { output += data; });
  processHandle.stdin.end(JSON.stringify(request));
  const [code] = await exit;
  const payload = JSON.parse(output);
  assert.equal(code, payload.ok ? 0 : 1);
  return payload;
}

async function pairedProfiles(t) {
  const root = await mkdtemp(join(tmpdir(), 'SCAPI transport '));
  t.after(() => rm(root, {recursive: true, force: true}));
  const host = {role: 'host', directory: join(root, 'host')};
  const desktop = {directory: join(root, 'desktop')};
  const devices = [host, desktop];
  const certificates = await Promise.all(devices.map(async device => {
    const prepared = await setup({...device, op: 'prepare'});
    assert.equal(prepared.result?.identity_ready, true);
    assert.equal(prepared.result?.peer_ready, false);
    const publicPath = join(root, `${device.role ?? 'desktop'}.pem`);
    assert.equal((await setup({...device, op: 'export_public', path: publicPath})).ok, true);
    const exported = await readFile(publicPath, 'utf8');
    assert.match(exported, /^-----BEGIN CERTIFICATE-----\r?\n/);
    assert.doesNotMatch(exported, /PRIVATE KEY/);
    return publicPath;
  }));
  await Promise.all(devices.map(async (device, index) => {
    const imported = await setup({...device, op: 'import_peer', path: certificates[1 - index]});
    assert.equal(imported.result?.peer_ready, true);
  }));
  return {host, desktop};
}

async function readLine(lines) {
  const {done, value} = await lines.next();
  assert.equal(done, false, 'expected a JSON line');
  return JSON.parse(value);
}

test('existing setup-device format and first-run roles use the same identities through the remote frontend',
  {skip: !windows, timeout: 90000}, async t => {
    const {host, desktop} = await pairedProfiles(t);
    const hostConfigPath = join(host.directory, 'host.json');
    const desktopConfigPath = join(desktop.directory, 'connection.json');
    const endpoint = {host: '192.168.1.20', port: 47631};
    const [newHost, newDesktop] = await Promise.all([
      setup({...host, op: 'save_config', ...endpoint}),
      setup({...desktop, op: 'save_config', ...endpoint}),
    ]);
    assert.equal(newHost.result?.connection_config_path, hostConfigPath);
    assert.equal(newDesktop.result?.connection_config_path, desktopConfigPath);
    const [savedHost, savedDesktop] = await Promise.all(
      [hostConfigPath, desktopConfigPath].map(async filename => JSON.parse(await readFile(filename, 'utf8'))),
    );

    const legacyHost = {...savedHost, host: '127.0.0.1', initialize: {}, game: {}};
    const legacyDesktop = {...savedDesktop, pfxPath: 'identity.pfx', certificatePath: './CERTIFICATE.PEM',
      peerCertificatePath: 'peer-certificate.pem'};
    await Promise.all([
      writeFile(hostConfigPath, JSON.stringify(legacyHost)),
      writeFile(desktopConfigPath, JSON.stringify(legacyDesktop)),
    ]);
    const [hostStatus, desktopStatus] = await Promise.all(
      [host, desktop].map(device => setup({...device, op: 'status'})),
    );
    assert.equal(hostStatus.result?.config_valid, true);
    assert.equal(desktopStatus.result?.config_valid, true);
    assert.equal(hostStatus.result.host, '127.0.0.1');
    assert.equal((await setup({...host, op: 'save_config', ...endpoint})).result?.config_valid, true);
    const updated = JSON.parse(await readFile(hostConfigPath, 'utf8'));
    assert.deepEqual(updated, {...legacyHost, ...endpoint});

    const wrongPaths = {...legacyDesktop, pfxPath: savedHost.pfxPath};
    await writeFile(desktopConfigPath, JSON.stringify(wrongPaths));
    assert.equal((await setup({...desktop, op: 'status'})).result?.config_error, 'connection_identity_paths_changed');
    assert.equal((await setup({...desktop, op: 'save_config', ...endpoint})).error?.code, 'connection_identity_paths_changed');
    assert.deepEqual(JSON.parse(await readFile(desktopConfigPath, 'utf8')), wrongPaths);
    assert.equal((await setup({...desktop, role: '../host', op: 'status'})).error?.code, 'invalid_identity_role');

    const received = [];
    const server = await createSecureServer({host: '127.0.0.1', port: 0, identity: await loadIdentity(updated),
      onPeer(peer) {
        peer.on('message', request => {
          received.push(request);
          peer.send({id: request.id, ok: true, result: {op: request.op}});
        });
      },
    });
    t.after(() => server.closeAsync());
    const loopback = {...legacyDesktop, host: '127.0.0.1', port: server.address().port};
    const loopbackPath = join(desktop.directory, 'loopback.json');
    await writeFile(loopbackPath, JSON.stringify(loopback));
    const frontend = spawn(process.execPath, [frontendScript, '--remote-config', loopbackPath], {
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const exit = once(frontend, 'close');
    t.after(() => { if (frontend.exitCode === null) frontend.kill(); });
    const output = createInterface({input: frontend.stdout})[Symbol.asyncIterator]();
    const request = (id, op, args) => frontend.stdin.write(JSON.stringify({id, op, args}) + '\n');
    assert.deepEqual(await readLine(output), {event: 'remote_ready'});
    request(1, 'initialize', {path: 'desktop-only'});
    assert.equal((await readLine(output)).error?.message, 'remote_host_paths_forbidden');
    request(2, 'initialize', {});
    assert.deepEqual(await readLine(output), {id: 2, ok: true, result: {op: 'initialize'}});
    request(3, 'close', {});
    assert.deepEqual(await readLine(output), {id: 3, ok: true, result: {op: 'close'}});
    assert.deepEqual(await readLine(output), {event: 'remote_disconnected', reason: 'session_closed',
      result_unknown: false, transport_code: 'local_closed'});
    frontend.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    assert.deepEqual(received.map(message => message.id), [2, 3]);
  });
