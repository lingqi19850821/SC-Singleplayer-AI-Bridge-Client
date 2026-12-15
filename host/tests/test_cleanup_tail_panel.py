"""Run with SCAPI_API_ROOT; optionally set SCAPI_TEST_HOST_ROOT to test an installed Host."""

from contextlib import closing
import ctypes
from ctypes import wintypes
import importlib
import json
import os
from pathlib import Path
import sqlite3
import struct
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


GAME = r"C:\cleanup-test\starcraft.exe"
MODULE_BASE = 0x1000000
STATE_RVA = 0x10000
EVENT_ADDRESS = 0x1020000
PANEL_ADDRESS = 0x1030000


class NativeMemory:
    """Synthetic Windows memory and mailbox, including the detach tick's last sample."""

    protocol_version = 27
    address = MODULE_BASE + STATE_RVA
    mutex = 1

    def __init__(self, stage5_client, ring, header_fields, module_entry, binding, original,
                 last_ack, tail_sequence, knowledge_path, *, bad_ack=False, bad_iat=False,
                 bad_result=False, bad_death_site=False):
        self.dll_path = binding['candidate']
        self.process = original['process']
        self.original = original
        self.state_type = stage5_client.State
        self.fields = stage5_client.Client.fields
        self.binding = binding
        self.tail_sequence = tail_sequence
        self.knowledge_path = knowledge_path
        self.bad_ack = bad_ack
        self.bad_iat = bad_iat
        self.bad_result = bad_result
        self.bad_death_site = bad_death_site
        self.requests = []
        self.ack_attempts = []
        self.lock_depth = 0
        self.panel = b''
        self.state = dict.fromkeys(self.fields, 0)
        self.state.update(magic=0x33504353, version=27, bytes=676, game_base=0x400000,
                          state=3, operation=1, serial=8414, completed_serial=8414,
                          action_count=372, enable_actions=1, hook_installed=1,
                          epoch=binding['epoch'], events_epoch=binding['epoch'],
                          events_generation=binding['capture_generation'],
                          events_address=EVENT_ADDRESS, events_capacity=16, events_bytes=120+260*16,
                          auto_panel_sequence=last_ack, auto_panel_ack=last_ack)
        self.header = struct.pack('<30I', *(ring[key] for key in header_fields))
        self.reader = SimpleNamespace(metadata=lambda: dict(original['process']), read=self.read)
        first = Mock(side_effect=self.first_module)
        last = Mock(side_effect=self.last_module)
        first.argtypes = last.argtypes = [wintypes.HANDLE, ctypes.POINTER(module_entry)]
        self.api = SimpleNamespace(snapshot=lambda *_: 1, k=SimpleNamespace(
            WaitForSingleObject=self.acquire, ReleaseMutex=self.release,
            Module32FirstW=first, Module32NextW=last, CloseHandle=lambda _: True))

    def acquire(self, _handle, _timeout):
        self.lock_depth += 1
        return 0

    def release(self, _handle):
        self.lock_depth -= 1
        return True

    def first_module(self, _handle, pointer):
        entry = pointer._obj
        entry.szExePath = self.dll_path
        entry.modBaseAddr = MODULE_BASE
        entry.modBaseSize = 0x100000
        return True

    @staticmethod
    def last_module(_handle, _pointer):
        ctypes.set_last_error(18)
        return False

    def peek(self):
        return self.state.copy()

    def arm(self, enabled):
        if enabled:
            raise AssertionError('cleanup enabled player actions')
        self.state['enable_actions'] = 0

    def request(self, operation, *, epoch):
        if operation != 'detach' or self.requests or epoch != self.binding['epoch']:
            raise AssertionError(f'unexpected native request {operation!r}')
        if not self.lock_depth:
            raise AssertionError('detach must run under the mailbox lease')
        self.requests.append(operation)
        before = self.peek()
        self.state.update(state=3, operation=5, result=19 if self.bad_result else 16,
                          hook_installed=0, serial=8415, completed_serial=8415)
        if self.tail_sequence is not None:
            self.publish_tail(self.tail_sequence)
        return {'operation': operation, 'serial': 8415,
                'result': 'protection_restore_failed' if self.bad_result else 'detached',
                'developer_before': before, 'developer_after': self.peek()}

    def publish_tail(self, sequence):
        details = self.state_type(version=27, bytes=676, epoch=self.binding['epoch'], selection_count=1,
                             selection_generation=136, panel_available=1, details_ready=1,
                             panel_type=12, panel_ground_weapon=130, panel_air_weapon=130)
        label = b'Battlecruiser\0'
        offset = 32 + ctypes.sizeof(details) + 72 + 40
        total = offset + len(label)
        self.panel = (struct.pack('<8I', 0x31504153, 1, total, sequence, 16697015, 1, 0, 0)
                      + bytes(details) + bytes(72)
                      + struct.pack('<10I', 0, 0, 0, 0, 0, 0, 0, 0, offset, len(label)) + label)
        self.state.update(auto_panel_sequence=sequence, auto_panel_address=PANEL_ADDRESS,
                          auto_panel_bytes=total)

    def _write(self, offset, data):
        if offset != self.state_type.auto_panel_ack.offset or not self.lock_depth:
            raise AssertionError('expected only an ACK under the mailbox lease')
        sequence, = struct.unpack('<I', data)
        if sequence != self.state['auto_panel_sequence'] or self.state['hook_installed']:
            raise AssertionError('expected to acknowledge only the detached tail snapshot')
        # Use a separate connection to distinguish a committed source row from
        # a record merely visible inside the writer's transaction.
        with closing(sqlite3.connect(self.knowledge_path)) as db:
            rows = db.execute('SELECT payload FROM pending_panel_observation_v1').fetchall()
        if len(rows) != 1 or json.loads(rows[0][0])['panel']['name'] != 'Battlecruiser':
            raise AssertionError('ACK preceded durable panel persistence')
        self.ack_attempts.append(sequence)
        if self.bad_ack:
            raise OSError('synthetic panel ACK write failure')
        self.state['auto_panel_ack'] = sequence

    def read(self, address, count):
        if address == self.address:
            return bytes(self.state_type(**self.state))[:count]
        if address == PANEL_ADDRESS and count == len(self.panel):
            return self.panel
        if address == EVENT_ADDRESS and count == len(self.header):
            return self.header
        if address == 0x4e5190 and count == 4:
            return struct.pack('<I', self.original['IAT'] + int(self.bad_iat and bool(self.requests)))
        for row in self.original['code_matches'] + self.original['minimap_ping_abi_checks']:
            if address == int(row['va'], 16) and count == row['bytes']:
                if self.bad_death_site and address == 0x41a922 and self.requests:
                    return bytes(count)
                return bytes.fromhex(row['expected_hex'])
        raise AssertionError(f'unexpected native read at {address:#x} for {count} bytes')


class CleanupTailPanelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.environ.get('SCAPI_API_ROOT'):
            raise unittest.SkipTest('SCAPI_API_ROOT must point to the API under test')
        state_root = cls.enterClassContext(TemporaryDirectory(prefix='scapi-tail-panel-'))
        cls.enterClassContext(patch.dict(os.environ, SCAPI_STATE_ROOT=state_root, SCAPI_GAME_EXE=GAME))
        host_root = os.environ.get('SCAPI_TEST_HOST_ROOT', str(Path(__file__).resolve().parents[1]))
        cls.enterClassContext(patch.object(sys, 'path', [host_root, *sys.path]))
        cls.host = importlib.import_module('player_session')
        cls.native_host = importlib.import_module('player_session_native')
        cls.cleanup = importlib.import_module('tools.session_native_cleanup')
        if Path(cls.host.__file__).resolve().parent != Path(host_root).resolve():
            raise RuntimeError('player_session was imported from another Host; run this suite in its own process')
        if Path(cls.cleanup.__file__).resolve().parents[1] != Path(os.environ['SCAPI_API_ROOT']).resolve():
            raise RuntimeError('native cleanup was imported from another API; run this suite in its own process')
        cls.stage5_client = importlib.import_module('tools.stage5_client')
        cls.header_fields = importlib.import_module('tools.stage4_event_collector').HEADER_FIELDS
        cls.module_entry = importlib.import_module('tools.stage2_readprobe').MODULEENTRY32W
        cls.knowledge = importlib.import_module('scapi.panel_knowledge').PanelKnowledge

    def cleanup_episode(self, last_ack, tail_sequence=None, **failures):
        directory = Path(self.enterContext(TemporaryDirectory(prefix='tail-panel-case-')))
        binding = dict(run_id='episode-tail-panel', pid=10284, process_creation=134412399588775416,
                       epoch=1, candidate=self.cleanup.CANDIDATE, capture_generation=1)
        process = dict(pid=binding['pid'], path=GAME, creation_time_filetime=binding['process_creation'])
        original = dict(run_id=binding['run_id'], process=process, pinned_dll=binding['candidate'],
                        protocol=27, state_bytes=676, captured_before_install=True,
                        IAT=0x75001234, resident_candidates=[],
                        IAT_system_module=dict(path=r'C:\Windows\System32\kernelbase.dll',
                                               base=0x75000000, size=0x100000),
                        code_matches=[dict(va=hex(va), bytes=size, expected_hex='90'*size, matched=True)
                                      for va, size in self.cleanup.V49_SPANS],
                        minimap_ping_abi_checks=[dict(va=hex(va), bytes=len(bytes.fromhex(data)),
                                                     expected_hex=data, matched=True)
                                               for va, data in self.cleanup.PING_ABI])
        ring = dict.fromkeys(self.header_fields, 0)
        ring.update(magic=0x34564553, version=1, header_bytes=120, slot_bytes=260, record_bytes=252,
                    capacity=16, epoch=1, text_bytes=218, record_text_offset=32, slot_hash_offset=4,
                    write_seq=664, ack_seq=664)
        collector = dict(process=process, running=False, capture_stop_result='ok', capture_generation=1,
                         native_status=ring,
                         persisted=dict(epoch=1, closed_ns=16696906000000, overflow=False,
                                        lost_max=0, gap_events=0, missing_sequences=0, last_sequence=663))
        (directory / 'collector-status.json').write_text(json.dumps(collector), encoding='utf-8')

        knowledge_path = directory / 'panel.sqlite3'
        client = NativeMemory(self.stage5_client, ring, self.header_fields, self.module_entry,
                              binding, original, last_ack, tail_sequence, knowledge_path, **failures)
        knowledge = self.enterContext(closing(self.knowledge('fixture', knowledge_path)))
        api = self.host.Stage5.__new__(self.host.Stage5)
        api._client, api._knowledge = client, knowledge
        api._pid, api._creation, api._epoch = binding['pid'], binding['process_creation'], binding['epoch']
        api._building_source = SimpleNamespace(stop=lambda: None)
        api._building_memory = SimpleNamespace(close=lambda: {'closed': True, 'flushed': True})
        host = self.host.PlayerSession.__new__(self.host.PlayerSession)
        host.episode = host.evidence = directory
        host._armed = True
        host._native_cleanup_attempt = None
        host.runtime = SimpleNamespace(api=api, run_ref='current:1')
        host.automatic = None
        host._private = Mock()
        outbox_path = directory / 'outbox.sqlite3'
        host.outbox = self.host.DeliveryOutbox(self.enterContext(closing(sqlite3.connect(outbox_path))), 'fixture')

        with patch.object(self.native_host, 'wait_collector_exit', return_value={'exited': True}), \
             patch('tools.stage3_client.dll_export_rva', return_value=STATE_RVA):
            report = host._cleanup_owned_native_attempt(binding, original, api, client, directory / 'collector.stop')

        self.assertEqual(client.requests, ['detach'], report)
        self.assertEqual(client.lock_depth, 0)
        self.assertFalse(host._armed)
        with closing(sqlite3.connect(outbox_path)) as db:
            messages = [json.loads(row[0]) for row in db.execute('SELECT message FROM automatic_delivery_v1')]
        observations = [record['result'] for message in messages for record in message['records']
                        if record['source'] == 'selected_panel']
        return report, client, observations

    def test_last_detach_sample_is_preserved_and_verified(self):
        report, client, observations = self.cleanup_episode(121, 122)
        self.assertTrue(report['fully_withdrawn'], {
            'status': report['status'], 'reason': report.get('reason'),
            'issues': report.get('verification', {}).get('issues'),
            'sequence': client.state['auto_panel_sequence'], 'ack': client.state['auto_panel_ack'],
        })
        self.assertEqual(report['verification']['issues'], [])
        checks = report['verification']['code_matches']
        self.assertEqual(len(checks), 79)
        self.assertIn({'va': '0x41a922', 'bytes': 7, 'matched': True}, checks)
        self.assertEqual(report['verification']['after']['auto_panel_ack'], 122)
        self.assertEqual(client.ack_attempts, [122])
        self.assertEqual([row['panel']['name'] for row in observations], ['Battlecruiser'])
        self.assertTrue(observations[0]['observation_id'])

    def test_visible_death_site_must_be_restored_even_when_flags_are_zero(self):
        report, _, _ = self.cleanup_episode(121, 122, bad_death_site=True)
        self.assertFalse(report['fully_withdrawn'])
        self.assertIn('original_code_not_restored_0x41a922', report['verification']['issues'])

    def test_original_and_rejected_install_require_the_complete_inventory(self):
        _, client, _ = self.cleanup_episode(121, 122)
        original = client.original
        rows = original['code_matches']
        self.assertEqual(len(rows), 74)
        missing = [r for r in rows if r['va'] != '0x41a922']
        self.assertEqual(len(missing), 73)
        directory = Path(self.enterContext(TemporaryDirectory()))
        manifest = dict(run_id=original['run_id'], process=original['process'])
        for name, data in [('native-manifest', manifest), ('original-before-install', original),
                           ('install-attempt', dict(manifest, started_utc='2026-12-14T10:00:00Z')),
                           ('install-result', {'returncode': 2})]:
            (directory / (name + '.json')).write_text(json.dumps(data), encoding='utf-8')
        fresh = dict(original, captured_utc='2026-12-14T10:00:01Z')
        with patch.object(self.native_host, 'run_directory', return_value=directory):
            result = self.native_host.classify_no_install(directory, fresh)
            self.assertEqual(result['status'], 'no_install_verified')
            self.assertFalse(result['automatic_retry'])
            for incomplete in (missing, missing + missing[:1], rows + rows[:1]):
                broken = dict(fresh, code_matches=incomplete)
                with self.assertRaises(self.cleanup.CleanupBlocked):
                    self.cleanup.validate_original_snapshot(client.binding, broken, game=GAME)
                with self.assertRaisesRegex(ValueError, 'matching original spans'):
                    self.native_host.classify_no_install(directory, broken)

    def test_already_acknowledged_shutdown_needs_no_extra_ack(self):
        report, client, observations = self.cleanup_episode(289)
        self.assertTrue(report['fully_withdrawn'], report)
        self.assertEqual(report['verification']['after']['auto_panel_ack'], 289)
        self.assertEqual(client.ack_attempts, [])
        self.assertEqual(observations, [])

    def test_ack_failure_keeps_withdrawal_unconfirmed(self):
        report, client, observations = self.cleanup_episode(121, 122, bad_ack=True)
        self.assertFalse(report['fully_withdrawn'])
        self.assertIn('automatic_panel_not_acked', report['verification']['issues'])
        self.assertEqual(report['persistence_errors'][0]['reason'], 'synthetic panel ACK write failure')
        self.assertEqual(client.state['auto_panel_ack'], 121)
        self.assertEqual(client.ack_attempts, [122])
        self.assertEqual(observations, [])

    def test_acknowledging_the_tail_does_not_hide_an_iat_mismatch(self):
        report, _, _ = self.cleanup_episode(121, 122, bad_iat=True)
        self.assertFalse(report['fully_withdrawn'])
        self.assertIn('iat_not_restored', report['verification']['issues'])

    def test_unsuccessful_detach_does_not_drain_or_retry(self):
        report, client, observations = self.cleanup_episode(121, 122, bad_result=True)
        self.assertFalse(report['fully_withdrawn'])
        self.assertEqual(client.ack_attempts, [])
        self.assertEqual(observations, [])


if __name__ == '__main__':
    unittest.main()
