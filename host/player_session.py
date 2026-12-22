"""Explicit, fresh-profile JSONL launcher. Preparing/importing does not launch.

The trusted parent owns installation, collector processes and every GUI/menu
input. This launcher only attaches to already verified API/capture sessions.
"""
from pathlib import Path
import argparse
import contextlib
from datetime import datetime, timezone
import heapq
import json
import queue
import re
import runpy
import secrets
import sqlite3
import sys
import threading
import traceback
import time

from api_context import install_public_api

install_public_api()
from scapi.stage5 import Stage5
import scapi.minimap_display as minimap_display
from scapi.events import EventLog
from scapi.lifecycle import Lifecycle
from scapi.player_runtime import ReadyRuntime
from scapi.player_context import startup_context, validate_armed_settings
from scapi.automatic_information import AutomaticInformation, DeliveryOutbox, INFORMATION_OPS, text_read
from compaction_guard import CompactionGuard
from role_protection_guard import RoleProtectionGuard
from scapi.experience import (ExperienceStore, AUTHOR_ROLES,
                              ROLE_EXPERIENCE_OPERATIONS,
                              execute_role_experience)
from scapi.wire_identity import encode_public_frame, decode_request
from tools.stage3_client import MailboxBusyError
from game_window_focus import exact_game_foreground
from starcraft_screen import capture_game_frame


def require(condition, message):
    if not condition:
        raise ValueError(message)


_OBJECTIVE_BULLET_PREFIX = re.compile(r'^[-*:：\s]+')
_OBJECTIVE_RESIDUE = re.compile(
    r'^(?:[sS]|(?:NEW\s+)?MISSION\s+OBJECTIVES?[:\s]*|OBJECTIVES?[:\s]*)$', re.IGNORECASE)


def valid_objective_text(value):
    """Return cleaned objective text, or None for empty/header/"S" residue."""
    if not isinstance(value, str):
        return None
    text = _OBJECTIVE_BULLET_PREFIX.sub('', value.strip()).strip()
    if not text or _OBJECTIVE_RESIDUE.match(text):
        return None
    return text


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def write_new(path, value):
    with Path(path).open('x', encoding='utf-8') as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write('\n')


def absolute(value, label):
    require(isinstance(value, (str, Path)) and Path(value).is_absolute(), label + ' must be absolute')
    return Path(value).resolve()


_FILETIME_KEYS = frozenset(('process_creation', 'creation_time_filetime',
                            'expected_creation', 'actual_creation'))


def exact_process_creation_payload(value):
    """Copy evidence with every FILETIME identity kept exact.

    JSON numbers lose 64-bit precision at the JS boundary (NM-01). Python
    keeps identity as ``int`` internally, but every cleanup/verification
    payload emits the exact decimal string instead.
    """
    if isinstance(value, dict):
        return {key: (str(item) if key in _FILETIME_KEYS and type(item) is int
                      else exact_process_creation_payload(item))
                for key, item in value.items()}
    if isinstance(value, list):
        return [exact_process_creation_payload(item) for item in value]
    if isinstance(value, tuple):
        return tuple(exact_process_creation_payload(item) for item in value)
    return value


class ResumeRejected(ValueError):
    pass


class _EpisodeCleanupClient:
    """Finish the Host's observation delivery while the cleanup attempt still owns the mailbox."""

    def __init__(self, client, binding, preserve_completed):
        self._client = client
        self._binding = binding
        self._preserve_completed = preserve_completed

    def __getattr__(self, name):
        return getattr(self._client, name)

    def request(self, operation, **kwargs):
        reply = self._client.request(operation, **kwargs)
        if operation == 'detach' and reply.get('result') == 'detached':
            # The final game callback can complete a panel after the pre-detach drain.
            # Once detach has returned, the producer has stopped publishing panels.
            from tools.session_native_cleanup import _scope
            state = _scope(self._client, self._binding)
            if state['auto_panel_sequence'] != state['auto_panel_ack']:
                require(state['hook_installed'] == 0 and state['enable_actions'] == 0
                        and state['completed_serial'] == state['serial'],
                        'detached_panel_scope_unconfirmed')
                self._preserve_completed()
        return reply


def read_player_input(stream, incoming, eof, quiescing):
    """Pipe reader only: stop becomes visible before queued native work runs."""
    try:
        for sequence,line in enumerate(stream):
            try:kind=json.loads(line).get('type')
            except (ValueError,AttributeError):kind=None
            # interrupt_action stays FIFO with its target. Only the worker
            # handling that target may consume it at a safe boundary.
            priority=0 if kind in ('host_control','role_protection_control','session_control') else 1 if kind=='delivery_ack' else 2
            incoming.put((priority,sequence,(time.perf_counter_ns(),line)))
    except Exception:
        quiescing.set()
        incoming.put((-2,0,('input_failed',)))
    finally:
        # The reader makes no native/storage calls. Publishing this flag before
        # the earliest-priority EOF invalidates controls already in the queue.
        quiescing.set()
        incoming.put((-1,0,eof))


class _PlayerInformation(AutomaticInformation):
    """Pair player-visible markers with full, scheduled camera observations."""

    def __init__(self, session):
        super().__init__(session.runtime, session.outbox, session._publish_information)
        self.session = session
        self.marker_snapshot = None
        self._marker_geometry = None

    def _inspect_hints(self, now):
        state = super()._inspect_hints(now)
        # A pan can precede the first scheduling hint after a baseline. In that
        # case the scheduler has no previous hint to compare with yet.
        camera = (self.marker_snapshot or {}).get('camera')
        if camera and self.schedule.can_sample and (
                state.get('camera_x'), state.get('camera_y')) != (camera['x'], camera['y']):
            self.marker_snapshot = None
            self.schedule.static_at = self.next_due = self._next_continuous_due = 0.0
        return state

    def _record(self, records, source, result, **options):
        super()._record(records, source, result, **options)
        if source == 'minimap_geometry':
            # Each full static scan already probes the minimap. Reuse that
            # exact result, including its pre-capture palette. A lightweight
            # unit read or an extra placement sample does not need a probe.
            self._marker_geometry = result
            return
        if source != 'observe_view' or options.get('append'):
            return
        camera = (result.get('terrain') or {}).get('camera')
        if result.get('status') != 'observed' or not camera:
            self.marker_snapshot = None
            return
        if options.get('units_only'):
            # Never capture pixels in the action interval/tail budget. Camera
            # motion wakes the full terrain pass even when the roster is empty.
            if self.marker_snapshot and self.marker_snapshot.get('camera') != camera:
                self.marker_snapshot = None
            return
        geometry, self._marker_geometry = self._marker_geometry, None
        if geometry is None:
            return
        # A stationary camera can gain or lose a mark without any change to
        # observe_view. Sample even when super() generated no roster patch.
        snapshot = self.session._view_minimap_markers(result, camera, geometry)
        if snapshot is not None and snapshot != self.marker_snapshot:
            records.append({'source':'view_minimap_markers', 'update':'replace',
                            'result':dict(snapshot, observed_tick_ms=result.get('observed_tick_ms'))})


class PlayerSession:
    ACTION_INTERVAL_MS = 334
    MAX_CHAIN_STEPS = 6
    CHAIN_ALLOWED_OPS = frozenset((
        'select_at', 'select_box', 'select_same_type', 'camera',
        'assign_group', 'select_group', 'focus_selected', 'save_view', 'recall_view',
        'move_selected', 'right_click', 'attack_move', 'patrol',
        'move_minimap', 'attack_move_minimap', 'patrol_minimap',
        'activate_button', 'target_at', 'cancel_pending', 'unload_one',
        'cancel_production', 'halt_construction', 'resume_construction',
        'cancel_construction', 'cancel_research', 'cancel_upgrade',
        'cancel_morph', 'cancel_addon',
    ))
    _BUTTON_SELECTOR_KEYS = ('button', 'button_name', 'button_slot')
    _BUTTON_FEEDBACK_REASONS = frozenset((
        'command_unavailable',
        'chain_button_not_enabled_or_found', 'button_not_enabled_or_found',
        'chain_button_ambiguous', 'button_ambiguous',
    ))
    _CHAIN_SUCCESS_STATUSES = frozenset(('applied', 'enqueued', 'selected', 'target_required', 'ok'))
    # health/observe are observation-only phases. Every other session-control
    # phase acquires ownership, arms, publishes, or closes.
    _READONLY_SESSION_PHASES = frozenset(('health', 'observe'))
    _MUTATING_SESSION_PHASES = frozenset((
        'freeze', 'hold', 'briefing', 'release', 'end', 'repair_observation'))
    _SESSION_CONTROL_FIELDS = frozenset((
        'phase', 'run_ref', 'generation', 'objectives',
        'thread_id', 'incident_id', 'incident_generation'))
    _SESSION_REPAIR_FIELDS = frozenset(('thread_id', 'incident_id', 'incident_generation'))
    _FRONT_ORDER_THREAT_EVENTS = frozenset((
        'own_under_attack', 'nuclear_launch_warning', 'nuclear_launch_detected',
        'offscreen_enemy_contact', 'enemy_in_view',
    ))

    def __init__(self, config, episode, *, output=None, notices=None,
                 stage5_class=Stage5, event_class=EventLog, harness_loader=runpy.run_path,
                 require_handoff=False):
        self.config_path = absolute(config, 'config')
        self.config = read_json(self.config_path)
        c = self.config
        require(isinstance(c, dict), 'config object required')
        self.diagnostics = c.get('diagnostics', 'full')
        require(self.diagnostics in ('full', 'minimal'), 'diagnostics must be full or minimal')
        for name in ('profile_id', 'profile_dir', 'panel_path', 'bookmark_path',
                     'building_path', 'lifecycle_path', 'save_dir', 'harness', 'evidence_dir'):
            require(isinstance(c.get(name), str) and c[name], 'explicit config field required: ' + name)
        self.evidence = absolute(c['evidence_dir'], 'evidence_dir')
        self.profile_dir = absolute(c['profile_dir'], 'profile_dir')
        require(self.profile_dir.is_dir(), 'prepared fresh profile_dir required')
        for name in ('panel_path', 'bookmark_path', 'building_path', 'lifecycle_path'):
            c[name] = str(absolute(c[name], name))
            require(Path(c[name]).is_relative_to(self.profile_dir), 'player DB must stay in explicit profile_dir')
        self.knowledge_mode = c.get('knowledge_mode', 'official_standard')
        require(self.knowledge_mode in ('official_standard', 'isolated_scope'),
                'knowledge_mode must be official_standard or isolated_scope')
        shared_raw = c.get('shared_knowledge_path')
        if shared_raw is not None:
            require(isinstance(shared_raw, str) and bool(shared_raw.strip()), 'shared_knowledge_path must be nonempty string')
            c['shared_knowledge_path'] = str(absolute(shared_raw, 'shared_knowledge_path'))
        self.shared_knowledge_path = (c.get('shared_knowledge_path')
                                      if self.knowledge_mode == 'official_standard' else None)
        self.role_experience_paths = self._experience_paths(
            c, 'role_experience_paths', inside=self.profile_dir)
        require(self.knowledge_mode == 'official_standard' or 'shared_experience_paths' not in c,
                'shared experience is forbidden in isolated_scope')
        self.shared_experience_paths = self._experience_paths(
            c, 'shared_experience_paths', inside=None)
        require(Path(c['lifecycle_path']).is_file(), 'host-bound lifecycle DB required')
        self.harness_path = absolute(c['harness'], 'harness')
        require(self.harness_path.is_relative_to(self.evidence), 'harness must belong to this evidence root')
        self.episode = self._episode(episode)
        self.output = sys.stdout if output is None else output
        self.notices = sys.stderr if notices is None else notices
        self.stage5_class, self.event_class = stage5_class, event_class
        self.harness_loader = harness_loader
        self.invocation = self.evidence / 'sessions' / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ') + '-' + secrets.token_hex(4))
        self.invocation.mkdir(parents=True, exist_ok=False)
        self.log = (self.invocation / ('diagnostics.jsonl' if self.diagnostics == 'minimal'
                                      else 'private.jsonl')).open('x', encoding='utf-8')
        self.lifecycle = Lifecycle(c['lifecycle_path'], profile_id=c['profile_id'], save_dir=c['save_dir'])
        self.runtime = None
        self.harness = None
        self.current_session = None
        self.run_id = None
        self.pending_operation = None
        self.used_receipts = set()
        self.closed = False
        self._health_snapshot = None
        self._published_settings = None
        self.outbox = DeliveryOutbox(self.lifecycle.db, c['profile_id'])
        self.automatic = None
        self._emitted = set()
        self._replay_through = self.outbox.high_water()
        self._armed = False
        self._ready_emitted = False
        self._arming_capture = None
        self.compaction_guard = CompactionGuard()
        self.role_protection_guard = RoleProtectionGuard()
        require(type(require_handoff) is bool, 'require_handoff must be an explicit boolean')
        self.require_handoff = require_handoff
        self._handoff_hold = require_handoff
        self._handoff_generation = None
        self._handoff_run_ref = None
        self._handoff_generations = set()
        self._handoff_failure = None
        self._handoff_pause = None
        self._player_control_owned = False
        self._handoff_briefing = None
        self._handoff_baseline = False
        self._quiescing = threading.Event()
        self._incoming_queue = None
        self._native_cleanup_attempt = None
        self._native_cleanup_report = None
        calm_ms = c.get('calm_scan_interval_ms', 0)
        require(type(calm_ms) is int and 0 <= calm_ms <= 10000, 'calm_scan_interval_ms must be int 0..10000')
        self.calm_scan_interval_ms = calm_ms

    @staticmethod
    def _experience_paths(config, name, *, inside):
        """Validate the exact per-role dual-scope paths without creating them."""
        if name not in config:
            return None
        raw = config[name]
        require(isinstance(raw, dict) and set(raw) == set(AUTHOR_ROLES),
                name + ' must contain exactly the author roles')
        paths = {}
        for role in AUTHOR_ROLES:
            path = absolute(raw[role], name + '[' + role + ']')
            if inside is not None:
                require(path.is_relative_to(inside),
                        'role experience DB must stay in explicit profile_dir')
            paths[role] = str(path)
        config[name] = paths
        return paths

    def _has_priority_input(self):
        q = getattr(self, '_incoming_queue', None)
        if q is None:
            return False
        with q.mutex:
            return bool(q.queue) and q.queue[0][0] <= 0

    @staticmethod
    def _queued_control_value(item):
        """Decode one queued wire line without touching queue order."""
        payload = item[2]
        if not (isinstance(payload, tuple) and len(payload) == 2):
            return None
        _, line = payload
        if not isinstance(line, str):
            return None
        try:
            value = json.loads(line)
        except (TypeError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    @staticmethod
    def _pop_queued_control(q, expected):
        """Pop exactly the observed head while the reader may append concurrently."""
        with q.mutex:
            if not q.queue or q.queue[0] != expected:
                return None
            return heapq.heappop(q.queue)

    def _answer_interrupt(self, control, request=None):
        args = control.get('args')
        valid = (set(control) == {'type', 'id', 'args'}
                 and isinstance(control['id'], str) and re.fullmatch(r'control-[0-9]+', control['id'])
                 and isinstance(args, dict) and set(args) == {'request_id', 'reason'}
                 and isinstance(args['request_id'], str) and re.fullmatch(r'lean-[0-9]+', args['request_id'])
                 and args['reason'] in ('role_message', 'operator_interrupt'))
        if not valid:
            result = {'status': 'rejected', 'reason': 'invalid_interrupt_arguments'}
        elif not request or request.get('id') != args['request_id']:
            result = {'status': 'rejected', 'reason': 'request_not_active'}
        elif not (request.get('op') == 'wait_until' or
                  (request.get('op') == 'action_chain' and args['reason'] == 'operator_interrupt')):
            result = {'status': 'rejected', 'reason': 'request_not_interruptible'}
        else:
            result = {'status': 'accepted'}
        self._emit({'type': 'interrupt_action_result', 'id': control.get('id'), 'result': result})
        return args['reason'] if result['status'] == 'accepted' else None

    def _take_action_interrupt(self, request):
        """Leave EOF, protection, heartbeats, ACKs and other actions alone."""
        q = getattr(self, '_incoming_queue', None)
        while q is not None and not self._is_quiescing():
            with q.mutex:
                if not q.queue or q.queue[0][0] <= 0:
                    return None
                # A delivery ACK may be ahead of the next ordinary wire line.
                item = min((entry for entry in q.queue if entry[0] == 2), default=None)
            if item is None:
                return None
            value = self._queued_control_value(item)
            if not value or value.get('type') != 'interrupt_action':
                return None
            protected = self._wait_state_reason()
            if protected:
                return protected
            with q.mutex:
                if self._is_quiescing() or q.queue[0][0] <= 0:
                    return None
                # The stdin thread only appends. This worker is the sole consumer.
                q.queue.remove(item)
                heapq.heapify(q.queue)
            reason = self._answer_interrupt(value, request)
            if reason:
                return reason
        return None

    def _wait_control_action(self):
        """Classify the queue head; never dispatch a non-readonly control."""
        q = getattr(self, '_incoming_queue', None)
        if q is None:
            return None
        with q.mutex:
            if not q.queue:
                return None
            item = q.queue[0]
        if not (isinstance(item, tuple) and len(item) == 3):
            return ('interrupt', 'invalid_control_pending', None)
        priority = item[0]
        if priority > 0:
            return None
        if priority < 0:
            return ('interrupt', 'host_session_quiescing', None)
        value = self._queued_control_value(item)
        if value is None:
            return ('interrupt', 'invalid_control_pending', None)
        kind = value.get('type')
        if kind == 'host_control':
            # Backward-compatible reason: existing callers/tests use this name.
            return ('interrupt', 'host_control_pending', None)
        if kind == 'role_protection_control':
            return ('interrupt', 'role_protection_control_pending', None)
        if kind != 'session_control':
            return ('interrupt', 'invalid_control_pending', None)
        args = value.get('args')
        if not (self.runtime is not None and isinstance(args, dict)
                and not set(value) - {'type', 'id', 'args'}
                and not set(args) - self._SESSION_CONTROL_FIELDS
                and isinstance(args.get('phase'), str)
                and all(isinstance(args.get(key), str) and args[key].strip()
                        for key in ('run_ref', 'generation'))
                and ('objectives' not in args or args['phase'] == 'briefing')
                and (not self._SESSION_REPAIR_FIELDS.intersection(args)
                     or args['phase'] == 'repair_observation')):
            return ('interrupt', 'invalid_session_control_pending', None)
        phase = args['phase']
        if phase in self._READONLY_SESSION_PHASES:
            if self.runtime.api is None or self.runtime.failed or self.runtime.finished:
                return ('interrupt', 'runtime_stopped', None)
            return ('readonly', value, item)
        if phase in self._MUTATING_SESSION_PHASES:
            return ('interrupt', 'session_control_pending:' + phase, None)
        return ('interrupt', 'invalid_session_control_pending', None)

    def _drain_readonly_controls(self, *, deadline=None):
        """Run queued readonly observe/health inline; never dispatch mutations.

        The control is popped only after the exact observed head is rechecked,
        so a concurrently arriving earlier key is never consumed out of order.
        Any non-readonly priority control is left at the queue head and reported
        with its exact pending reason for the caller to interrupt. A readonly
        receipt that proves gameplay loss stops the drain immediately. Returns
        None when no priority-zero control remains, or when a bounded caller's
        deadline has passed with the readonly head still queued for the main
        loop.
        """
        for _ in range(16):
            if self._is_quiescing():
                return 'host_session_quiescing'
            control = self._wait_control_action()
            if control is None:
                return None
            action, value, entry = control
            if action != 'readonly':
                return value if isinstance(value, str) else 'priority_control_pending'
            if deadline is not None and time.perf_counter() >= deadline:
                return None
            q = getattr(self, '_incoming_queue', None)
            popped = self._pop_queued_control(q, entry) if q is not None else None
            if popped is None:
                # The reader appended an earlier key between peek and pop; retry
                # without consuming the new head out of order.
                continue
            if self._is_quiescing():
                return 'host_session_quiescing'
            # Readonly observe/health runs inline on this worker, so it gets its
            # normal receipt immediately without blind-waiting in the main loop.
            result = self.session_control(value)
            if self._is_quiescing():
                return 'host_session_quiescing'
            stop_reason = self._readonly_control_interrupt_reason(result)
            if stop_reason:
                return stop_reason
        if self._is_quiescing():
            return 'host_session_quiescing'
        if deadline is None:
            control = self._wait_control_action()
            if control is not None:
                action, value, _entry = control
                if action != 'readonly':
                    return value if isinstance(value, str) else 'priority_control_pending'
                phase = (value.get('args') or {}).get('phase') if isinstance(value, dict) else None
                return ('session_control_pending:' + str(phase) if isinstance(phase, str) and phase
                        else 'readonly_session_control_pending')
        return None

    def _wait_state_reason(self):
        """State-only interrupt reasons; queued controls are classified separately."""
        if self._is_quiescing():
            return 'host_session_quiescing'
        if getattr(self, '_readonly_wait', None) is not None:
            return 'readonly_probe_pending'
        if getattr(getattr(self, 'role_protection_guard', None), 'blocked', False):
            return 'role_protection_active'
        if self._protection_blocked():
            return 'context_protection_active'
        if self._handoff_blocked():
            return 'handoff_protection_active'
        runtime = self.runtime
        if runtime.failed or runtime.finished or runtime.api is None:
            return 'runtime_stopped'
        return self._foreground_wait_reason()

    @staticmethod
    def _wait_interrupted(reason, started, resources, state, events):
        return {'status': 'interrupted', 'triggered_by': reason, 'reason': reason,
                'elapsed_ms': int((time.perf_counter() - started) * 1000),
                'resources': resources, 'state': state, 'events': events,
                'command_sent': False, 'automatic_retry': False}

    def _readonly_control_interrupt_reason(self, result):
        """Return the exact gameplay-loss reason for an inline readonly receipt."""
        if not isinstance(result, dict):
            return 'session_control_failed'
        status = result.get('status')
        reason = result.get('reason')
        if status == 'rejected' and reason in ('stale_handoff_run', 'stale_handoff_generation'):
            # A stale heartbeat is not evidence that gameplay ended.
            return None
        if status in ('pending', 'failed', 'unavailable', 'deferred', 'rejected'):
            return reason if isinstance(reason, str) and reason else 'session_control_' + str(status)
        if status not in ('observed', 'healthy'):
            return 'session_control_' + str(status or 'unknown')
        visible = result.get('visible_phase')
        # An owned handoff Menu is our proven pause, not gameplay loss. A fresh
        # terminal outcome remains stronger evidence and still interrupts.
        owned_pause = result.get('handoff_pause_owned') is True
        if (isinstance(visible, dict) and visible.get('available') is True
                and visible.get('fresh') is True):
            phase = visible.get('phase')
            if phase == 'victory_visible':
                return 'visible_victory'
            if phase == 'defeat_visible':
                return 'visible_defeat'
            if (not owned_pause and isinstance(phase, str) and phase
                    and phase not in ('gameplay', 'playing', 'unknown')):
                return 'visible_phase:' + phase
        if owned_pause:
            menu = result.get('menu_state')
            if isinstance(menu, dict) and menu.get('active') is False:
                return 'game_not_active'
            return None
        if result.get('paused') is True:
            return 'paused'
        if result.get('menu_open') is True:
            return 'menu_open'
        menu = result.get('menu_state')
        if isinstance(menu, dict):
            if menu.get('active') is False:
                return 'game_not_active'
            if menu.get('paused') is True:
                return 'paused'
            if menu.get('menu_open') is True:
                return 'menu_open'
            if menu.get('control') not in (None, 'player'):
                return 'control_changed'
        if result.get('control') not in (None, 'player'):
            return 'control_changed'
        if result.get('gameplay_allowed') is not True:
            return self._wait_state_reason() or 'gameplay_not_allowed'
        return None

    def _is_quiescing(self):
        event=getattr(self,'_quiescing',None)
        return bool(getattr(self,'closed',False) or (event is not None and event.is_set()))

    def _protection_blocked(self):
        return any(getattr(getattr(self,name,None),'blocked',False)
                   for name in ('compaction_guard','role_protection_guard'))

    def _handoff_blocked(self):
        return bool(getattr(self,'_handoff_hold',False) or getattr(self,'_handoff_failure',None))

    def _handoff_menu_open(self):
        """Read-only menu gate for the held-session event drain.

        A paused end-of-mission cutscene is not a menu pause and still needs its
        subtitle events. An unconfirmed menu read is treated as open so a human
        Menu pause never receives even read-only event work.
        """
        try:
            api=self.runtime.api
            peek=getattr(getattr(api,'_client',None),'peek',None)
            state=peek() if callable(peek) else None
            if isinstance(state,dict):
                value=state.get('menu_open')
                if type(value) is bool:return value
                if type(value) is int and value in (0,1):return bool(value)
            menu=CompactionGuard._state(api)
        except Exception:
            return True
        return menu.get('menu_open') is not False

    def _handoff_pause_record(self):
        record=getattr(self,'_handoff_pause',None)
        return record if isinstance(record,dict) else None

    def _handoff_pause_owned(self,run_ref=None):
        """True only for this run's native pause opened by the handoff itself."""
        record=self._handoff_pause_record()
        if not (record and record.get('owned') is True):
            return False
        if run_ref is not None and record.get('run_ref')!=run_ref:
            return False
        runtime=getattr(self,'runtime',None)
        current=getattr(runtime,'run_ref',None)
        return current is None or record.get('run_ref')==current

    def _set_handoff_pause(self,owned,*,run_ref,generation,reason=None,sampled=False):
        self._handoff_pause={'owned':bool(owned),'run_ref':run_ref,'generation':generation,
            'reason':reason,'sampled':bool(sampled)}

    def _clear_handoff_pause(self,reason=None):
        record=self._handoff_pause_record()
        if record is None:
            return
        try:self._private({'handoff_pause_cleared':{'reason':reason,'record':dict(record)}})
        except Exception:pass
        self._handoff_pause=None

    def _handoff_menu_state(self,api):
        """Retry only a Menu read whose publication did not start."""
        for attempt in range(3):
            if self._is_quiescing():
                raise ValueError('host_session_quiescing')
            try:
                return CompactionGuard._state(api)
            except MailboxBusyError as exc:
                if attempt==2:
                    error=ValueError('handoff_menu_state_busy')
                    error.menu_result={'status':'unavailable','reason':'mailbox_busy'}
                    raise error from exc
            except ValueError as exc:
                result=getattr(exc,'menu_result',None)
                diagnostic=result.get('diagnostic') if isinstance(result,dict) else None
                if not (attempt<2 and isinstance(diagnostic,dict)
                        and result.get('status')=='rejected' and result.get('reason')=='busy'
                        and diagnostic.get('operation')=='menu-state'
                        and diagnostic.get('phase') in ('mutex_acquire','existing_request_in_flight')
                        and diagnostic.get('publication')=='not_started'):
                    raise
            time.sleep(.02)

    def _sample_handoff_frame(self):
        """One bounded lawful pre-pause sample; never arms or presses Menu."""
        if getattr(self,'_handoff_baseline',False):
            return False
        automatic=getattr(self,'automatic',None)
        if automatic is None:
            self._handoff_baseline=True
            return False
        for attempt in range(3):
            if self._is_quiescing():
                raise ValueError('host_session_quiescing')
            try:
                automatic.tick(force=True)
                self._handoff_baseline=True
                self._private({'handoff_pause_prewarm':{'sampled':True,'attempts':attempt+1}})
                return True
            except MailboxBusyError:
                if attempt==2:
                    break
                time.sleep(.02)
            except Exception as exc:
                if isinstance(exc,ValueError) and str(exc)=='host_session_quiescing':
                    raise
                # The native pause below is the primary safety obligation. A
                # failed prewarm is reported, never retried after the pause.
                self._private({'handoff_pause_prewarm':{'sampled':False,
                    'error_type':type(exc).__name__}})
                self._handoff_baseline=True
                return False
        self._private({'handoff_pause_prewarm':{'sampled':False,'reason':'mailbox_busy'}})
        # Never scan a second time from _maybe_ready while the pause is owned.
        self._handoff_baseline=True
        return False

    def _wait_handoff_mailbox_idle(self,api,timeout=0.5):
        client=getattr(api,'_client',None)
        if client is None:
            return
        deadline=time.monotonic()+timeout
        while True:
            if self._is_quiescing():
                raise ValueError('host_session_quiescing')
            state=client.peek()
            if state.get('state') not in (1,2):
                return
            if time.monotonic()>=deadline:
                raise ValueError('handoff_pause_mailbox_busy')
            time.sleep(.01)

    def _acquire_handoff_pause(self,args):
        """Own a native pause only after one real unpaused prewarm sample.

        Preserve Tips, human pauses and script control without claiming a Menu.
        """
        api=self.runtime.api
        require(api is not None and not self.runtime.failed and not self.runtime.finished,
                'game_session_unavailable')
        run_ref,generation=args['run_ref'],args['generation']
        record=self._handoff_pause_record()
        if self._handoff_pause_owned(run_ref=run_ref):
            before=self._handoff_menu_state(api)
            if before['active'] and before['paused'] and before['menu_open']:
                self._handoff_pause=dict(record,generation=generation,run_ref=run_ref)
                return {'owned':True,'sampled':record.get('sampled') is True,'reused':True}
            self._clear_handoff_pause('native_pause_no_longer_present')
        before=self._handoff_menu_state(api)
        if not before['active']:
            raise ValueError('game_not_active')
        if before['paused'] or before['menu_open'] or before.get('control')=='script':
            reason=('pre_existing_pause' if before['paused'] else
                    'pre_existing_menu' if before['menu_open'] else 'script_controlled')
            self._set_handoff_pause(False,run_ref=run_ref,generation=generation,reason=reason,
                sampled=bool(getattr(self,'_handoff_baseline',False)))
            return {'owned':False,'reason':reason,'sampled':False}
        sampled=self._sample_handoff_frame()
        before=self._handoff_menu_state(api)
        if before['paused'] or before['menu_open'] or before.get('control')=='script':
            reason='pause_appeared_during_prewarm'
            if before.get('control')=='script' and not before['menu_open']:
                reason='script_controlled'
            self._set_handoff_pause(False,run_ref=run_ref,generation=generation,reason=reason,
                sampled=sampled)
            return {'owned':False,'reason':reason,'sampled':sampled}
        if not before['active']:
            raise ValueError('game_not_active')
        menu_control=getattr(api,'menu_control',None)
        require(callable(menu_control),'menu_control_api_unavailable')
        require(not self._is_quiescing(),'host_session_quiescing')
        try:
            submission=menu_control(action='open')
        except MailboxBusyError:
            submission={'status':'rejected','reason':'busy'}
        except Exception as exc:
            raise ValueError('handoff_pause_open_not_confirmed') from exc
        status=submission.get('status') if isinstance(submission,dict) else None
        if status=='rejected' and submission.get('reason')=='script_controlled':
            # Script control can change between the final read and native dispatch.
            self._set_handoff_pause(False,run_ref=run_ref,generation=generation,
                reason='script_controlled',sampled=sampled)
            return {'owned':False,'reason':'script_controlled','sampled':sampled}
        if status not in ('applied','enqueued','ok'):
            # A failed submission followed by an open Menu proves no ownership.
            reason=('handoff_pause_menu_busy' if status=='rejected' and submission.get('reason')=='busy'
                    else 'handoff_pause_open_not_confirmed')
            self._set_handoff_pause(False,run_ref=run_ref,generation=generation,
                reason=reason,sampled=sampled)
            error=ValueError(reason);error.menu_result=submission
            raise error
        after=self._handoff_menu_state(api)
        if not (after['active'] and after['paused'] and after['menu_open']):
            self._set_handoff_pause(False,run_ref=run_ref,generation=generation,
                reason='native_menu_pause_not_confirmed',sampled=sampled)
            error=ValueError('native_menu_pause_not_confirmed');error.menu_result=after
            raise error
        self._set_handoff_pause(True,run_ref=run_ref,generation=generation,
            reason='native_menu_owned',sampled=sampled)
        self._wait_handoff_mailbox_idle(api)
        self._private({'handoff_pause_acquired':dict(self._handoff_pause)})
        return {'owned':True,'sampled':sampled,'reused':False}

    def _release_handoff_pause(self):
        """Atomically close only this handoff's owned native Menu once."""
        require(self._handoff_pause_owned(),'handoff_pause_not_owned')
        api=self.runtime.api
        before=self._handoff_menu_state(api)
        require(before['active'] and before['paused'] and before['menu_open'],
                'handoff_pause_not_currently_confirmed')
        try:
            CompactionGuard._menu(api,'close',lambda:not self._is_quiescing())
        except Exception as exc:
            if isinstance(exc,ValueError) and str(exc)=='host_session_quiescing':
                raise
            after=None
            try:after=self._handoff_menu_state(api)
            except Exception:pass
            if after and after['active'] and not after['paused'] and not after['menu_open']:
                self._clear_handoff_pause('close_observed_after_error')
                return self._session_observation()
            error=ValueError('handoff_pause_close_not_confirmed')
            if hasattr(exc,'menu_result'):error.menu_result=exc.menu_result
            elif after is not None:error.menu_result=after
            raise error from exc
        after=self._handoff_menu_state(api)
        require(after['active'] and not after['paused'] and not after['menu_open'],
                'handoff_pause_release_not_confirmed')
        self._clear_handoff_pause('released')
        return self._session_observation()

    def _episode(self, path):
        episode = absolute(path, 'episode')
        require(episode.is_relative_to(self.evidence / 'episodes') and episode.is_dir(),
                'episode must be an existing directory within evidence_dir/episodes')
        return episode

    def _emit(self, value):
        self.output.write(json.dumps(encode_public_frame(value), ensure_ascii=False) + '\n')
        self.output.flush()

    def _private(self, value):
        self.log.write(json.dumps(value, ensure_ascii=False) + '\n')
        self.log.flush()

    def _timing(self,value):
        # Auxiliary timing must never replace an already known game outcome.
        # Missing timing rows remain missing evidence, never zero-duration data.
        try:self._private(value)
        except Exception:
            self.timing_evidence_failures=getattr(self,'timing_evidence_failures',0)+1

    def _bound(self):
        status = self.lifecycle.status()
        require(status['gameplay_allowed'] and status['pending'] is None,
                'host must resolve operation and bind lifecycle before attaching')
        row = self.lifecycle._profile()
        require(row['session'] is not None, 'host verified session missing')
        return json.loads(row['session'])

    def _binding(self, expected):
        binding = read_json(self.evidence / 'epoch-binding.json')
        process = binding['process']
        require(type(binding.get('epoch')) is int and binding['epoch'] == expected['epoch']
                and process.get('pid') == expected['pid']
                and process.get('creation_time_filetime') == expected['process_creation'],
                'epoch-binding does not match exact lifecycle session')
        return binding

    def _capture(self, episode, expected, run_id=None):
        status = read_json(episode / 'collector-status.json')
        require(status.get('running') is True and not status.get('error') and not status.get('cleanup_error'),
                'current episode collector is not running healthy')
        process = status['process']
        require(process.get('pid') == expected['pid'] and
                process.get('creation_time_filetime') == expected['process_creation'], 'collector process mismatch')
        require(absolute(status['journal'], 'collector journal') == episode / 'events.sqlite3', 'collector journal path mismatch')
        actual_run = status['run_id']
        require(type(actual_run) is int and actual_run > 0 and (run_id is None or run_id == actual_run), 'collector run mismatch')
        persisted, native = status['persisted'], status['native_status']
        require(persisted['epoch'] == native['epoch'] == expected['epoch'] and
                persisted['run_id'] == actual_run and persisted['closed_ns'] is None,
                'collector epoch/open-run mismatch')
        require(not persisted['overflow'] and all(persisted[k] == 0 for k in
                ('lost_max','gap_events','missing_sequences')), 'collector persisted loss/gap')
        require(all(native[k] == 0 for k in ('flags','lost','invalid_events','last_error')),
                'collector native stream fault')
        require(type(status.get('capture_generation')) is int and status['capture_generation'] > 0,
                'capture generation missing')
        require((episode / 'events.sqlite3').is_file(), 'episode event journal missing')
        return status

    def _cold_counts(self):
        counts = {}
        bad = []
        metadata = {'panel_scope', 'building_session_v1'}
        allow_inherited = self.config.get('allow_inherited_knowledge', False)
        require(type(allow_inherited) is bool,
                'allow_inherited_knowledge must be an explicit boolean')
        inherited_panel_tables = {'learned_panel_v2', 'learned_panel_skills_v3',
            'learned_panel_skill_name_v1', 'learned_panel_weapon_v2',
            'learned_supply_v1', 'learned_unit_name_v1',
            'learned_unit_fully_known_v1', 'learned_unit_stats_known_v1',
            'learned_unit_owned_known_v1', 'learned_unit_detector_v1',
            'learned_unit_capabilities_v1',
            'panel_migration_v1'}
        for key in ('panel_path','bookmark_path','building_path'):
            # Inherited durable facts are accepted ONLY in the panel DB and ONLY
            # in the exact learned allowlist. Runtime-scoped rows stay refused.
            allowed = (metadata | inherited_panel_tables
                       if key == 'panel_path' and allow_inherited else metadata)
            path = Path(self.config[key])
            entry = {'path':str(path), 'exists':path.exists(), 'tables':{}}
            if path.exists():
                with contextlib.closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
                    tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
                    for name in tables:
                        count = db.execute('SELECT count(*) FROM "' + name.replace('"','""') + '"').fetchone()[0]
                        entry['tables'][name] = count
                        if count and name not in allowed and not name.startswith('sqlite_'):
                            bad.append({'database':key, 'table':name, 'rows':count})
            counts[key] = entry
        continuation = self.config.get('allow_existing_profile', False)
        recovery = self.lifecycle.db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='automatic_owner_v1'").fetchone()
        owner = (self.lifecycle.db.execute('SELECT config,evidence,store_identity FROM automatic_owner_v1 WHERE profile=?',
                    (self.config['profile_id'],)).fetchone() if recovery else None)
        own_recovery = owner is not None and tuple(owner[:2]) == (str(self.config_path), str(self.evidence))
        if own_recovery:
            continuation = True
        require(type(continuation) is bool, 'allow_existing_profile must be an explicit boolean')
        if continuation:
            expected = owner[2] if own_recovery else self.config.get('expected_store_identity')
            require(isinstance(expected,str) and bool(expected.strip()), 'continuation requires exact expected_store_identity')
            panel = Path(self.config['panel_path'])
            require(panel.is_file(), 'continuation player store must exist')
            with contextlib.closing(sqlite3.connect(panel.as_uri() + '?mode=ro',uri=True)) as db:
                rows = db.execute('SELECT profile,store_identity FROM ready_runtime_profile_v1').fetchall()
            verified = len(rows) == 1 and rows[0] == (self.config['profile_id'],expected)
            record = {'before_api_construction':True, 'cold_start':False,
                'continuation':True, 'profile_id':self.config['profile_id'],
                'store_identity_verified':verified,'databases':counts,
                'control_database_excluded':True,'existing_knowledge_preserved':True}
            write_new(self.invocation / 'continuation-counts.json',record)
            require(verified, 'continuation profile/store identity mismatch')
            return
        # A fresh cold episode must not inherit episode-local role notes from an
        # earlier failed attempt. Shared/global notebooks are intentionally
        # persistent and are not inspected here. An explicit inheritance/restore
        # preparation may lawfully carry merged notes instead.
        experience_paths = getattr(self,'role_experience_paths',None) or {}
        if not allow_inherited and isinstance(experience_paths,dict):
            for role in sorted(experience_paths):
                path = Path(experience_paths[role])
                entry = {'path':str(path), 'exists':path.exists(), 'tables':{}}
                if path.exists():
                    with contextlib.closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
                        tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
                        for name in tables:
                            count = db.execute('SELECT count(*) FROM "' + name.replace('"','""') + '"').fetchone()[0]
                            entry['tables'][name] = count
                            # sqlite_sequence is a deleted-row high-water mark,
                            # not a leftover note. Any other durable row means a
                            # prior episode's knowledge would leak.
                            if count and name != 'sqlite_sequence':
                                bad.append({'database':'experience:'+str(role),
                                            'table':name,'rows':count})
                counts['experience:'+str(role)] = entry
        record = {'before_api_construction':True, 'before_public_observation':True,
                  'profile_id':self.config['profile_id'], 'databases':counts,
                  'allow_inherited_knowledge':allow_inherited,
                  'nonempty_knowledge':bad, 'accepted_fresh':not bad,
                  'control_database_excluded':True}
        write_new(self.invocation / 'cold-counts.json', record)
        require(not bad, 'nonempty old player knowledge: cold startup refused')

    def _health(self, api, expected, capture, *, armed):
        self.harness['identity'](api._client.process)
        require((api._pid,api._creation,api._epoch) ==
                (expected['pid'],expected['process_creation'],expected['epoch']), 'attached API identity mismatch')
        state = api._client.peek()
        require(state['epoch'] == expected['epoch'] and state['active'] and state['tile_pointer'], 'inactive/wrong epoch')
        require(state['hook_installed'] == 1 and bool(state['enable_actions']) is armed,
                'hook/actions arm state mismatch')
        require(state['events_enabled'] == 1 and state['event_hooks'] > 0
                and state['events_epoch'] == expected['epoch']
                and state['events_generation'] == capture['capture_generation'], 'current capture binding mismatch')
        require(state['state'] not in (1,2) and state['events_fault'] == state['building_fault'] == 0,
                'mailbox in flight or capture fault')
        memory = api.building_memory_status()
        require(memory.get('ready') is True and not memory.get('fatal') and not memory.get('fault')
                and not memory.get('closed') and not memory.get('storage_error')
                and not memory.get('source_error'), 'building capture not healthy')
        if self.diagnostics == 'full':
            self._private({'health':{'session':expected,'armed':armed,'state':state,'building_memory':memory}})
        else:
            self._private({'health':{'session':expected,'armed':armed,'verified':True}})
        self._health_snapshot = state

    def _open_context(self, episode, expected, *, run_id=None):
        self._binding(expected)
        capture = self._capture(episode, expected, run_id)
        self.stage5_class.client_factory = self.harness['PinnedClient']
        api = events = None
        try:
            with contextlib.redirect_stdout(self.log), contextlib.redirect_stderr(self.log):
                knowledge_kwargs = {}
                if 'knowledge_mode' in self.config or 'shared_knowledge_path' in self.config:
                    knowledge_kwargs = {
                        'knowledge_mode': self.knowledge_mode,
                        'shared_knowledge_path': self.shared_knowledge_path,
                    }
                api = self.stage5_class(expected['pid'], knowledge_path=Path(self.config['panel_path']),
                    bookmark_path=Path(self.config['bookmark_path']), building_memory_path=Path(self.config['building_path']),
                    **knowledge_kwargs)
                self._health(api, expected, capture, armed=False)
                events = self.event_class(episode / 'events.sqlite3', capture['run_id'], encoding='cp1252')
                # Verify actual journal health too, not only its status JSON.
                current = events.head()
                require(not current.get('incomplete') and not current.get('lost_events'), 'actual event journal incomplete')
                actual = events._journal.status(capture['run_id'])
                require(actual.epoch == expected['epoch'] and actual.closed_ns is None
                        and not actual.overflow and not actual.lost_max and not actual.gap_events
                        and not actual.missing_sequences, 'actual journal run binding/health mismatch')
            return api, events, capture
        except BaseException:
            if events is not None:
                events.close()
            if api is not None:
                try:
                    api._client.arm(False)
                finally:
                    api.close()
            raise

    def _queue_message(self, message, effects=None, advances=None, handoff_receipts=None):
        message = dict(message, run_ref=self.runtime.run_ref)
        identifier = self.outbox.enqueue(message, effects, advances, handoff_receipts)
        self._flush_outbox()
        return identifier

    def _flush_outbox(self):
        if self._emitted:
            return  # The emitter is released only by the matching receipt.
        for identifier, message, effects, received in self.outbox.pending():
            if received:
                self._apply_delivery(effects)
                self.outbox.processed(identifier)
                continue
            if self._emitted:
                return  # one model-delivery batch in flight, no unbounded tail
            if identifier not in self._emitted:
                replayed = int(identifier) <= self._replay_through
                if replayed:
                    # A new model/transport has no old view baseline. The
                    # pending row already owns its full after-delivery value;
                    # rebase this receipt without reading the game again.
                    records = message.get('records', [])
                    rebased=list(records)
                    for index,record in enumerate(records):
                        source=record.get('source')
                        if source=='events' and isinstance(record.get('result'),dict):
                            original = record['result']
                            projected = AutomaticInformation.event_page(original)
                            if original.get('events') and not projected.get('events'):
                                projected = dict(projected, filtered_onscreen_location=True)
                            rebased[index] = dict(record, result=projected)
                            continue
                        if source not in ('observe_view','own_units','resource_sites') or record.get('update')!='patch':continue
                        results=effects.get('public_results',[])
                        # Exact record/effect alignment also handles two updates
                        # of one source in a single durable batch.
                        full=results[index].get('result') if index<len(results) and results[index].get('op')==source else None
                        require(isinstance(full,dict) and isinstance(full.get('status'),str) and full['status'],
                                'pending '+source+' patch has no complete delivery snapshot; receipt withheld')
                        rebased[index]=dict(record,update='replace',result=full)
                    message=dict(message,records=rebased)
                # A replay remains explicitly historical if its run differs.
                self._emit(dict(message, delivery_id=identifier,
                    replayed=replayed,
                    current_run_ref=self.runtime.run_ref,
                    historical=replayed or message.get('run_ref') != self.runtime.run_ref))
                self._emitted.add(identifier)
                return

    @classmethod
    def _events_record_has_threat(cls, record):
        if not isinstance(record, dict) or record.get('source') != 'events':
            return False
        result = record.get('result')
        rows = result.get('events') if isinstance(result, dict) else None
        return isinstance(rows, list) and any(
            isinstance(row, dict) and row.get('kind') in cls._FRONT_ORDER_THREAT_EVENTS
            for row in rows)

    @classmethod
    def _front_order_threat_events(cls, records):
        """Put a threat-bearing events record first without touching its data."""
        if not isinstance(records, list) or len(records) < 2:
            return records
        for index, record in enumerate(records[1:], 1):
            if cls._events_record_has_threat(record):
                return [record, *records[:index], *records[index + 1:]]
        return records

    @staticmethod
    def _is_urgent_event(row):
        if not isinstance(row, dict):
            return False
        kind = row.get('kind')
        return (kind in ('nuclear_launch_warning', 'nuclear_launch_detected')
                or (kind == 'own_under_attack' and row.get('offscreen') is True))

    def _peek_urgent_events(self):
        """Publish located alerts for both roles and peek the legacy action hints."""
        runtime = getattr(self, 'runtime', None)
        events = getattr(runtime, 'events', None)
        outbox = getattr(self, 'outbox', None)
        run_ref = getattr(runtime, 'run_ref', None)
        if (events is None or outbox is None or not isinstance(run_ref, str) or not self._armed or
                runtime.finished or runtime.failed or
                self._is_quiescing() or self._protection_blocked() or self._handoff_blocked()):
            return []
        try:
            page = AutomaticInformation.event_page(events.read(limit=64, cursor=outbox.cursor('events:' + run_ref)))
        except Exception:
            return []
        rows = page.get('events') if isinstance(page, dict) else None
        if not isinstance(rows, list):
            return []
        # The shared cursor can now advance during a chain. Keep pre-existing
        # urgent action hints even for a page already sent to both roles.
        delivered = list(getattr(self, '_chain_event_rows', None) or ())
        if (any(AutomaticInformation.has_attack_location(row) for row in rows) and
                not self._outbox_blocks_scan() and self.automatic is not None):
            self.automatic.publish_location_alert_page(page)
        urgent = []
        previous = None
        for row in delivered + rows:
            if self._is_urgent_event(row) and not AutomaticInformation.is_attack_location_alert(row):
                urgent.append(row)
            elif (isinstance(row, dict) and row.get('kind') == 'notification'
                    and isinstance(row.get('camera_target'), dict)
                    and isinstance(previous, dict) and previous.get('kind') == 'own_under_attack'
                    and previous.get('offscreen') is True and not AutomaticInformation.is_attack_location_alert(previous)
                    and type(previous.get('sequence')) is int
                    and row.get('sequence') == previous['sequence'] + 1):
                # Legacy HUD and damage callbacks have no shared victim ID.
                # Keep the adjacent jump as its own notification only.
                urgent.append(row)
            previous = row
        return urgent

    def _publish_information(self, records, advances=None, handoff_receipts=None):
        records = self._front_order_threat_events(records)
        public_records=[{key:value for key,value in record.items() if key!='_delivery_result'}
                        for record in records]
        self._queue_message({'type':'information','schema':'scapi.automatic-information.v1',
                             'records':public_records},
                            {'public_results':[{'op':r['source'],
                                                'result':r.get('_delivery_result',r['result'])}
                                               for r in records]},
                            advances,handoff_receipts)
        for record in records:
            if record['source'] == 'view_minimap_markers':
                # Deduplicate only after the actual durable outbox handoff.
                self.automatic.marker_snapshot = {k:v for k,v in record['result'].items()
                                                  if k != 'observed_tick_ms'}
        if getattr(self, '_chain_event_rows', None) is not None:
            for record in records:
                if record['source']=='events':
                    self._chain_event_rows.extend(record['result'].get('events') or ())
        self._learn_delivered_buildings(records)

    def _apply_delivery(self, effects):
        if effects.get('tips'):
            if self.runtime.tips is None:
                # Menu suspension closed Stage5's connection. Use one temporary
                # same-worker connection only for durable information receipts.
                from scapi.tips import TipsRuntime
                with contextlib.closing(sqlite3.connect(self.config['panel_path'])) as db:
                    tips = TipsRuntime(db, profile_id=self.config['profile_id'])
                    tips.acknowledge(effects['tips'])
            else:
                self.runtime.tips.acknowledge(effects['tips'])
                self.runtime._refresh_startup()
        for item in effects.get('public_results', []):
            if self.runtime.api is not None:
                self.runtime.after_public_delivery(item['result'], item['op'])
            else:
                # A completed panel/event may be delivered just after a menu
                # suspension. Its lawful name gates must still persist.
                from scapi.tips import TipsRuntime
                value,op=item['result'],item['op']
                if value.get('status') not in (None,'observed','ok','selected','applied','enqueued','target_required'):
                    continue
                names,buttons=[],[]
                if op=='selected_panel':names.append(value.get('panel',{}).get('name'))
                field={'observe_view':'units','own_units':'units','current_selection':'members'}.get(op)
                if field:
                    rows=value.get(field,[])
                    rows=rows.values() if isinstance(rows,dict) else rows
                    names.extend(row.get('name') for row in rows)
                if op=='command_card':buttons.extend(row.get('name') for row in value.get('buttons',[]) if row.get('enabled') is True)
                if op=='events':
                    for event in value.get('events',[]):
                        key={'production_completed':'unit_name','building_completed':'building_name'}.get(event.get('kind'))
                        if key:names.append(event.get(key))
                names=[name for name in names if isinstance(name,str) and name.strip()]
                buttons=[name for name in buttons if isinstance(name,str) and name.strip()]
                with contextlib.closing(sqlite3.connect(self.config['panel_path'])) as db:
                    tips=TipsRuntime(db,profile_id=self.config['profile_id'])
                    source='automatic-delivery:'+self.runtime.run_ref+':'+op
                    if op=='observe_view' and hasattr(tips,'observe_view_signals'):
                        tips.observe_view_signals(value,source_ref=source)
                    if names:tips.observe_public_names(names,source_ref=source)
                    if buttons:tips.observe_button_names(buttons,source_ref=source)

    def _drain_queued_delivery_acks(self):
        """Consume receipts already queued ahead of a health/release gate.

        A host release is priority 0 while its clearing model receipt is
        priority 1, so the release can reach the worker first. Walk the queue
        in its own (priority, sequence) order and apply only well-formed
        delivery acknowledgements. Every other entry is held and put back
        untouched. EOF/input-failure entries and observed quiescing abort the
        drain before any receipt is applied; EOF therefore stays at the head.
        This helper never pumps and never calls the native API by itself.
        """
        q=getattr(self,'_incoming_queue',None)
        outbox=getattr(self,'outbox',None)
        if q is None or outbox is None or self._is_quiescing() or not outbox.has_pending():
            return 0
        held=[];drained=0
        try:
            while True:
                if self._is_quiescing():
                    break
                try:
                    item=q.get_nowait()
                except queue.Empty:
                    break
                if not (isinstance(item,tuple) and len(item)==3 and type(item[0]) is int):
                    held.append(item)
                    continue
                priority=item[0]
                if priority<0:
                    # EOF/input failure must remain ahead of every receipt and
                    # must prevent a receipt from being applied after it.
                    held.append(item)
                    break
                if priority==0:
                    # Host controls stay untouched but may sit ahead of the ack.
                    held.append(item)
                    continue
                if priority>1:
                    # A priority-2 ordinary request can never precede an ack.
                    held.append(item)
                    break
                value=self._queued_control_value(item)
                if (priority==1 and isinstance(value,dict)
                        and value.get('type')=='delivery_ack'):
                    # Hold the entry until its effect commit completes so an
                    # unexpected receipt error cannot silently drop it.
                    held.append(item)
                    if self._is_quiescing():
                        break
                    try:
                        self.delivery_ack(value)
                    except Exception:
                        # A malformed/unknown receipt stays for main(); it must
                        # never turn a pending release gate into a sticky
                        # session failure.
                        break
                    held.pop()
                    drained+=1
                    if not outbox.has_pending():
                        break
                else:
                    # Malformed JSON or a non-ack line stays for main().
                    held.append(item)
        finally:
            for item in held:
                q.put(item)
        return drained

    @staticmethod
    def _delivery_pending_fields(result, outbox):
        """Public delivery evidence for a startup-information rejection."""
        if outbox is None:
            return result
        result['information_pending']=outbox.has_pending()
        result['delivery_barrier']=outbox.public_high_water()
        return result

    def delivery_ack(self, request):
        require(isinstance(request,dict) and {'type','delivery_id'}<=set(request)
                and not set(request)-{'type','delivery_id','omitted_records'} and
                request['type'] == 'delivery_ack', 'internal information receipt required')
        identifier = request['delivery_id']
        effects, done = self.outbox.receive(identifier,request.get('omitted_records'))
        if not done:
            self._apply_delivery(effects)
            self.outbox.processed(identifier)
        self._emitted.discard(identifier)
        self._emit({'type':'delivery_acked','delivery_id':identifier})
        self._flush_outbox()
        self._startup()
        self._new_tips()
        self._maybe_ready()

    def _startup(self):
        if self.runtime.api is None or self.runtime.startup_complete:
            return
        if self.outbox.pending_tips('startup'):
            return
        page = self.runtime.startup_page(limit=64, text_budget_bytes=65536)
        if page['status'] == 'budget_required':
            page = self.runtime.startup_page(limit=64, text_budget_bytes=page['required_text_budget_bytes'])
        require(page['status'] == 'ok', 'startup Tips unavailable')
        self._queue_message({'type':'tips','phase':'startup','result':self._tip_notice(page)},
                            {'phase':'startup','tips':[item['id'] for item in page['items']]})

    def _publish_context(self):
        context = startup_context(self._health_snapshot, self.runtime, self.lifecycle,
                                  configured_interval_ms=self.ACTION_INTERVAL_MS)
        context['information_delivery'] = 'model_ack_v1'
        self._queue_message(context)
        self._published_settings = context['settings']

    def _arm(self, capture):
        require(getattr(self,'_readonly_wait',None) is None, 'readonly_probe_pending')
        self._binding(self.current_session)
        self._capture(self.episode, self.current_session, self.run_id)
        self._health(self.runtime.api, self.current_session, capture, armed=False)
        require(not self._is_quiescing(), 'host_session_quiescing')
        self.runtime.api._client.arm(True, self.ACTION_INTERVAL_MS)
        self._health(self.runtime.api, self.current_session, capture, armed=True)
        validate_armed_settings(self._health_snapshot, self._published_settings)

    def start(self):
        expected = self._bound()
        self._cold_counts()
        with contextlib.redirect_stdout(self.log), contextlib.redirect_stderr(self.log):
            self.harness = self.harness_loader(str(self.harness_path))
        require('PinnedClient' in self.harness and callable(self.harness.get('identity')), 'explicit pinned harness required')
        api, events, capture = self._open_context(self.episode, expected)
        try:
            self.runtime = ReadyRuntime(api, events, self.log, profile_id=self.config['profile_id'],
                lifecycle=self.lifecycle, run_ref=str(self.episode.name) + ':' + str(capture['run_id']),
                capabilities=self.config.get('capabilities', ()),
                tutorial_depot_limit=self.config.get('tutorial_depot_limit'),
                tutorial_new_depot_intents=self.config.get('tutorial_new_depot_intents'),
                role_experience_paths=self.role_experience_paths,
                shared_experience_paths=self.shared_experience_paths,
                diagnostics=self.diagnostics)
        except BaseException:
            events.close();api.close();raise
        self.current_session, self.run_id = expected, capture['run_id']
        self._arming_capture = capture
        if self.config.get('native_cleanup'):
            # Standalone preparation cleanup must never create a competing API
            # consumer after the normal worker has taken this exact episode.
            write_new(self.evidence/'worker-owned.json',{'session':expected,'run_id':self.run_id,
                'capture_generation':capture['capture_generation'],'invocation':str(self.invocation)})
        self.automatic = _PlayerInformation(self)
        self.automatic.configure(self._health_snapshot, calm_interval_ms=self.calm_scan_interval_ms)
        self.lifecycle.db.execute('''CREATE TABLE IF NOT EXISTS automatic_owner_v1(
            profile TEXT PRIMARY KEY,config TEXT NOT NULL,evidence TEXT NOT NULL,store_identity TEXT NOT NULL)''')
        self.lifecycle.db.execute('INSERT OR REPLACE INTO automatic_owner_v1 VALUES(?,?,?,?)',
            (self.config['profile_id'],str(self.config_path),str(self.evidence),self.runtime._store_id))
        self.lifecycle.db.commit()
        self._flush_outbox()
        self._publish_context()
        self._startup()
        self._maybe_ready()

    def _maybe_ready(self):
        if self._is_quiescing() or self._protection_blocked():
            return
        if self.runtime.api is None or not self.runtime.startup_complete or self.outbox.has_pending():
            return
        if getattr(self.runtime,'failed',False) or getattr(self.runtime,'finished',False):return
        if self._handoff_blocked():
            if getattr(self,'_handoff_failure',None):return
            if not getattr(self,'_handoff_baseline',False):
                # Read-only APIs retain their true statuses while native actions
                # are disarmed (some view/panel reads can truthfully be disabled).
                # A transport ACK never invents the missing observations.
                if self._handoff_pause_record() is not None:
                    # The pre-pause sample is the only lawful live sample. Never
                    # start a second scan while the handoff owns a Menu pause or
                    # while a Tips/human pause is deliberately preserved.
                    self._handoff_baseline=True
                else:
                    self.automatic.tick(force=True)
                    self._handoff_baseline=True
            if self.outbox.has_pending():return
            # Transport readiness releases connect(), never the game-action arm.
            # The private supervisor still owes a current-generation release.
            if not self._ready_emitted:
                self._ready_emitted=True
                self._emit({'type':'ready','request_completion':'delivery_complete',
                    'information_delivery':'model_ack_v1',
                    'result':{'status':'awaiting_handoff','startup_complete':True,'actions_armed':False}})
            return
        if not self._armed:
            self._arm(self._arming_capture)
            self._armed = True
            self.automatic.tick(force=True)
            self._new_tips()
        if not self.outbox.has_pending() and not self._ready_emitted:
            self._ready_emitted = True
            self._emit({'type':'ready','request_completion':'delivery_complete',
                        'information_delivery':'model_ack_v1',
                        'result':{'status':'ready','startup_complete':True}})

    def _outbox_blocks_scan(self):
        checker = getattr(self.outbox, 'has_pending_non_learning', None)
        return checker() if callable(checker) else self.outbox.has_pending()

    def _world_scan_blocked(self):
        checker = getattr(self.outbox, 'has_pending_world_barrier', None)
        return checker() if callable(checker) else self._outbox_blocks_scan()

    def _poll_attack_locations(self):
        poll = getattr(self.automatic, 'poll_attack_locations', None)
        if (not callable(poll) or not self._armed or self._is_quiescing() or
                self._protection_blocked() or self._handoff_blocked() or self._has_priority_input() or
                getattr(self, '_readonly_wait', None) is not None or self.runtime.failed or self.runtime.finished):
            return False
        # A previously queued alert can sit behind an accepted learning batch
        # even when the event head is now unchanged. Release only actual ACKs.
        incoming = getattr(self, '_incoming_queue', None)
        if self._emitted and incoming is not None:
            with incoming.mutex:
                receipt_waiting = bool(incoming.queue) and incoming.queue[0][0] == 1
            if receipt_waiting:
                self._drain_queued_delivery_acks()
        def can_publish():
            if self._has_priority_input() or self._wait_state_reason():
                return False
            # The journal has its own durable cursor. Current workers may
            # append a discrete page while older input awaits its receipt.
            return getattr(self.automatic, 'schedule', None) is not None or not self._outbox_blocks_scan()
        return poll(can_publish)

    def pump(self, *, cooperative=False):
        """Called only by the main worker, including while the Agent is idle."""
        if self._is_quiescing():return
        self._flush_outbox()
        if getattr(self,'_readonly_wait',None) is not None:
            if not self._poll_readonly_wait():return
        if self.runtime.api is not None and self._foreground_wait_reason():return
        if self._protection_blocked():
            # Menu protection freezes ordinary scans, preserving already lawful
            # cached state. Delivery ACKs and host controls remain live.
            return
        if self._handoff_blocked():
            live=bool(self.runtime.api is not None and not self.runtime.failed
                      and not self.runtime.finished and not self._is_quiescing())
            if live and self.lifecycle.status()['gameplay_allowed']:
                # Persist a completed lawful native observation even while the
                # startup/handoff ACK is pending; this starts no new scan.
                self.automatic.flush_learning()
            automatic=getattr(self,'automatic',None)
            if (live and automatic is not None and getattr(self,'_handoff_baseline',False)
                    and not self._protection_blocked()
                    and getattr(automatic,'scan_pending',False) is not True
                    and not self._outbox_blocks_scan()
                    and not self._handoff_menu_open()):
                # Non-menu cutscene/transmission text is read-only. Never run a
                # gameplay scan, arm, or execute while the handoff remains held.
                # A suspended scan already owns its event cursor, so wait for it
                # instead of delivering the same journal page twice.
                pump_events=getattr(automatic,'pump_events_only',None)
                if callable(pump_events) and not self._is_quiescing():pump_events()
            self._maybe_ready()
            return
        dynamic = (self._armed and cooperative and getattr(self.automatic, 'schedule', None) is not None
                   and not self.runtime.failed and not self.runtime.finished)
        if dynamic:
            if self._has_priority_input() or self._wait_state_reason():
                return
            self._poll_attack_locations()
            blocked = self._outbox_blocks_scan()
            scan_allowed = not blocked or not self._world_scan_blocked()
            if not scan_allowed:
                self.automatic.flush_learning()
            if self._has_priority_input() or self._is_quiescing():
                return
            try:
                step = self.automatic.dynamic_step(blocked=blocked, allow_scan=scan_allowed)
            except (TimeoutError,RuntimeError) as error:
                if self._hold_readonly_probe(error):return
                raise
            if step is not None:
                self._timing({'at_utc':datetime.now(timezone.utc).isoformat(),
                              'automatic_scan_step':step})
        if ((self._armed or self.pending_operation is not None)
                and (scan_allowed if dynamic else not self._outbox_blocks_scan())):
            if cooperative and (not dynamic or step is None):
                if not dynamic:
                    self._poll_attack_locations()
                try:step = self.automatic.step()
                except (TimeoutError,RuntimeError) as error:
                    if self._hold_readonly_probe(error):return
                    raise
                self._timing({'at_utc':datetime.now(timezone.utc).isoformat(),
                               'automatic_scan_step':step})
            elif not cooperative:
                try:self.automatic.tick()
                except (TimeoutError,RuntimeError) as error:
                    if self._hold_readonly_probe(error):return
                    raise
            self._new_tips()
        elif self._armed and not dynamic:
            # Model-output backpressure must not leave the native one-completion
            # slot occupied or turn completed lawful learning into volatile data.
            # Persist completions; keep only one wire batch in flight.
            self.automatic.flush_learning()
        elif (not self._ready_emitted and not self._is_quiescing() and self.runtime.api is not None
                and not self.runtime.failed and not self.runtime.finished
                and self.lifecycle.status()['gameplay_allowed']):
            # Startup ACK/model latency must not strand an already completed
            # lawful native observation in its single completion slot. This
            # only persists/drains completions; it starts no scan and arms no
            # gameplay. The normal ready/receipt path below still owns arming.
            self.automatic.flush_learning()
        self._maybe_ready()
        self._automatic_objectives()

    def _hold_readonly_probe(self,error):
        api=getattr(self.runtime,'api',None);client=getattr(api,'_client',None)
        if client is None:return False
        state=client.peek();expected=self.current_session or {}
        if (state.get('operation') not in (1,15,45) or state.get('state') not in (1,2) or
            state.get('epoch')!=expected.get('epoch') or type(state.get('serial')) is not int or
            state.get('serial',0)<=0 or state.get('completed_serial')==state['serial']):return False
        # Durable partial observations precede discarding only the failed read.
        self.automatic.flush_partial()
        iterator=getattr(self.automatic,'_scan_iterator',None)
        if iterator is not None:iterator.close()
        self.automatic._scan_iterator=None
        self.automatic._scan_records=self.automatic._scan_advances=None
        self._readonly_wait={key:state[key] for key in ('serial','epoch','operation','action_count')}
        self._private({'readonly_probe_pending':self._readonly_wait,'reason':str(error),'automatic_retry':False})
        return True

    def _game_window_foreground(self):
        process=self.runtime.api._client.reader.metadata()
        expected=self.current_session
        require((process['pid'],process['creation_time_filetime'])==
                (expected['pid'],expected['process_creation']), 'game_window_session_identity_changed')
        return exact_game_foreground(process)

    def _foreground_wait_reason(self):
        try:return None if self._game_window_foreground() else 'game_window_background'
        except Exception as error:return 'game_window_verification_failed:'+str(error)

    def _readonly_observation_wait(self):
        if getattr(self,'_readonly_wait',None) is not None:
            if not self._poll_readonly_wait():return 'readonly_probe_pending'
        state=self.runtime.api._client.peek()
        if state.get('operation') in (1,15,45) and state.get('state') in (1,2):
            if self._hold_readonly_probe(RuntimeError('readonly observation still pending')):return 'readonly_probe_pending'
        return self._foreground_wait_reason()

    def _poll_readonly_wait(self):
        pending=self._readonly_wait;state=self.runtime.api._client.peek()
        if any(state.get(key)!=pending[key] for key in ('serial','epoch','operation','action_count')):
            return False  # Identity/serial drift never permits a new publication.
        if state.get('state')==3 and state.get('completed_serial')==pending['serial']:
            self._private({'readonly_probe_naturally_completed':pending,'automatic_retry':False})
            self._readonly_wait=None
            self.automatic.next_due=time.monotonic()
            return True
        return False

    def input_wait_seconds(self):
        """Finish an active scan between queued commands without busy-spinning on receipts."""
        if getattr(self,'_readonly_wait',None) is not None:return max(.05,self.automatic.period)
        blocked_by_outbox = (self._outbox_blocks_scan()
                             if (self._armed or self.pending_operation is not None)
                             else self.outbox.has_pending())
        if self._protection_blocked() or self._handoff_blocked():
            return self.automatic.period
        wait = self.automatic.period
        if self._armed and getattr(self.automatic, 'schedule', None) is not None:
            if self._wait_state_reason():
                return wait
            wait = self.automatic.dynamic_wait(blocked=blocked_by_outbox)
            if blocked_by_outbox:
                blocked_by_outbox = self._world_scan_blocked()
        if blocked_by_outbox:
            return wait
        if self.automatic.scan_pending:
            return 0.0
        return min(wait, max(0.0,self.automatic.next_due-time.monotonic()))

    def _automatic_objectives(self):
        if self.pending_operation is not None and self.runtime.api is None:
            try:
                self._resume({})
            except ResumeRejected:
                # A missing/mismatched host receipt is a pending lifecycle state,
                # not permission to repeat any menu action.
                pass
            return
        if (not self._ready_emitted or self.runtime.api is None or self.outbox.has_pending()
                or 'objectives' not in self.runtime.capabilities
                or getattr(self.automatic, 'control_unavailable', False)
                or (self.automatic.last_control or {}).get('control') != 'player'):
            return
        key = 'objectives:' + json.dumps(self.current_session, sort_keys=True)
        if self.outbox.cursor(key) is not None:
            return
        initial = self.config.get('initial_objectives')
        if (isinstance(initial,dict) and initial.get('session') == self.current_session
                and isinstance(initial.get('text'),str) and initial['text'].strip()):
            self._publish_information([{'source':'objectives','update':'replace',
                'result':{'status':'observed','text':initial['text'],'source':'host_verified_current_briefing'}}],
                advances={key:True})
            return
        # The lifecycle transaction first creates the real operation. A failed
        # emitter must not leave a bare boolean hiding an operation that never
        # existed. Pending/unknown menu operations remain host-reconcilable.
        result = self.runtime.lifecycle.request('objectives')
        if result.get('status') == 'host_action_required':
            self._publish_information([{'source':'objectives','update':'replace',
                'result':dict(result,reason='automatic_host_acquisition')}],
                advances={key:{'operation_id':result['operation_id'],'state':'pending'}})
            self._host_request(result)
        else:
            self._publish_information([{'source':'objectives','update':'replace','result':result}],
                advances={key:{'state':'unavailable','reason':result.get('reason')}})

    def _new_tips(self):
        if self.runtime.api is None or not self.lifecycle.status()['gameplay_allowed']:
            return
        if not self.runtime.startup_complete or self.outbox.pending_tips():
            return
        page = self.runtime.pending_tips(limit=64,text_budget_bytes=65536)
        if page.get('status') == 'budget_required':
            page = self.runtime.pending_tips(limit=64,text_budget_bytes=page['required_text_budget_bytes'])
        require(page.get('status') == 'ok', 'automatic Tips unavailable')
        if page['items']:
            self._queue_message({'type':'tips','phase':'unlocked','result':self._tip_notice(page)},
                                {'tips':[item['id'] for item in page['items']]})

    @staticmethod
    def _tip_notice(page):
        return {'status':'available','source':'tips',
                'tips':[{'id':item['id'],'text':item['text']} for item in page['items']],
                'tip_ids':[item['id'] for item in page['items']],
                'message':'New Tips are available through scapi_reference.'}

    def _minimap_binding(self):
        if self.runtime.api is None or self._is_quiescing():
            raise ValueError('session_closed')
        if (not self.lifecycle.status()['gameplay_allowed'] or self._protection_blocked()
                or self._handoff_blocked() or self._handoff_menu_open()):
            raise ValueError('gameplay_unavailable')
        identity = self._session_identity()
        return {**identity, 'path': self.runtime.api._client.reader.metadata()['path']}

    def _minimap_camera(self):
        state = self.runtime.api._client.peek()
        return {'x':state['camera_x'], 'y':state['camera_y'],
                'width':32*state['width_tiles']-state['camera_max_x'],
                'height':32*state['height_tiles']-state['camera_max_y']}

    def _view_minimap_markers(self, view, camera, geometry):
        read = getattr(minimap_display, 'read_viewport_candidates', None)
        if (not callable(read) or self._is_quiescing() or self._has_priority_input()
                or self._handoff_blocked() or self._protection_blocked()):
            return None
        try:
            target = self._minimap_binding()
            api = self.runtime.api
            generation = self._arming_capture['capture_generation']
            def palette():
                # Confirm against the live color table without submitting
                # another command to the action/observation mailbox.
                from scapi.player_slots import read_current_player_colors
                return read_current_player_colors(api._client, api._client.peek())
            def current():
                return (not self._has_priority_input() and self.runtime.api is api
                        and self._minimap_binding() == target and self._minimap_camera() == camera
                        and self._capture(self.episode, self.current_session, self.run_id)['capture_generation'] == generation
                        and exact_game_foreground(target))
            # Use the already sampled terrain. Never take another mailbox
            # observation or treat a historical point as a present-day mark.
            viewport = {'camera':camera, 'terrain_cells':view['terrain'].get('cells', []),
                        'confirm_current':current}
            with contextlib.ExitStack() as stack:
                try:
                    store = self._appearance_store()
                    stack.callback(store.close)
                    viewport.update(appearance_store=store, allowed_names=self._learned_building_names(api))
                except (OSError, sqlite3.Error):
                    # An unavailable optional name index must not hide pixels.
                    pass
                snapshot = read(target, geometry, capture=capture_game_frame, viewport=viewport,
                                confirm_player_colors=palette)
            if snapshot.get('status') == 'observed' and snapshot.get('camera') == camera:
                return snapshot
        except (ValueError, RuntimeError, KeyError, OSError, sqlite3.Error) as exc:
            self._private({'view_minimap_markers_unavailable':type(exc).__name__})
        if self._is_quiescing() or self._has_priority_input():
            return None
        return {'status':'unavailable','reason':'current_viewport_unavailable','camera':camera}

    @staticmethod
    def _learned_building_names(api):
        names = set()
        knowledge = api._knowledge
        for schema in knowledge._learning_schemas():
            if knowledge._learning_table_exists(schema, 'learned_unit_name_v1'):
                names.update(name for (name,) in knowledge.db.execute(
                    f'SELECT name FROM {schema}.learned_unit_name_v1 WHERE kind BETWEEN 0 AND 227'))
        return names

    def _minimap_viewport(self, target, store, remembered):
        api = self.runtime.api
        camera = self._minimap_camera()
        view = api.observe_view(unit_budget=1700)
        terrain = view.get('terrain', {})
        if view.get('status') != 'observed' or terrain.get('camera') != camera:
            return None
        def building_key(row, position):
            point = row.get(position) or {}
            return (point.get('x'), point.get('y'), row.get('appearance_token'))
        building_points = {building_key(row, 'last_seen_position') for row in remembered}
        automatic = getattr(self, 'automatic', None)
        scope = (getattr(self.runtime, 'run_ref', None), api._pid, api._creation, api._epoch)
        own = getattr(automatic, 'last_own', None) or {}
        own_buildings = {token for token,row in own.get('units', {}).items() if 'work' in row} if (
            getattr(automatic, 'last_own_scope', None) == scope and own.get('status') == 'observed') else set()
        named = [row for row in view['units'] if row.get('name') and (
                 building_key(row, 'position') in building_points or row.get('building_appearance')
                 or row.get('entity_token') in own_buildings)]
        # The per-session reference index does not include every name learned
        # in earlier missions. Use only this profile's attached learned-name
        # tables; a name alone never labels a minimap dot or identifies a sprite.
        names = {row['name'] for row in named}
        names.update(self._learned_building_names(api))
        def current():
            return self._minimap_binding() == target and self._minimap_camera() == camera
        return {'camera':camera, 'visible_buildings':named, 'remembered_buildings':remembered,
                'terrain_cells':terrain.get('cells', []), 'appearance_store':store,
                'allowed_names':names, 'confirm_current':current}

    def _appearance_store(self):
        from scapi.fog_appearance import FogAppearanceStore
        if self.shared_knowledge_path:
            return FogAppearanceStore(str(self.shared_knowledge_path) + '.fog-appearance.sqlite3',
                                      scope='official_standard')
        return FogAppearanceStore(self.profile_dir / 'fog-appearance.sqlite3', scope=str(self.profile_dir))

    def _learn_delivered_buildings(self, records):
        # The existing observation has already identified the building. Capture
        # its visible appearance once per type without publishing another update.
        known = getattr(self, '_sampled_buildings', set())
        rows = [row for record in records if record.get('source') == 'remembered_buildings'
                for row in record.get('result', {}).get('buildings', [])
                if row.get('currently_observed') is True and row.get('name') and row.get('appearance_token')
                and (row['appearance_token'], row['name']) not in known]
        if not rows:
            return
        try:
            from scapi.fog_appearance import learn_visible_buildings
            target = self._minimap_binding()
            if not exact_game_foreground(target):
                return
            with contextlib.closing(self._appearance_store()) as store:
                viewport = self._minimap_viewport(target, store, rows)
                if not viewport or not viewport['visible_buildings']:
                    return
                frame = capture_game_frame(target)
                if frame.get('status') != 'captured':
                    return
                confirm = viewport['confirm_current']
                viewport['confirm_current'] = lambda: confirm() and exact_game_foreground(target)
                known.update(learn_visible_buildings(frame['rgb'], frame['width'], frame['height'], viewport))
                self._sampled_buildings = known
        except Exception as exc:
            self._private({'building_appearance_sample_unavailable':type(exc).__name__})

    def _minimap_reference(self):
        try:
            target = self._minimap_binding()
            api = self.runtime.api
            geometry = api.minimap_geometry()
            history = {}
            if hasattr(self.runtime.api, 'remembered_buildings'):
                try:
                    history = self.runtime.api.remembered_buildings(limit=256, text_budget_bytes=131072)
                except (OSError, ValueError, sqlite3.Error) as exc:
                    self._private({'minimap_building_history_unavailable':type(exc).__name__})
            remembered = history.get('buildings', []) if history.get('status') == 'observed' else []
            with contextlib.ExitStack() as stack:
                store = None
                try:
                    store = self._appearance_store()
                    stack.callback(store.close)
                except (OSError, sqlite3.Error) as exc:
                    self._private({'minimap_appearance_store_unavailable':type(exc).__name__})
                try:
                    viewport = self._minimap_viewport(target, store, remembered)
                except (OSError, ValueError, RuntimeError, KeyError, sqlite3.Error, AttributeError) as exc:
                    self._private({'minimap_viewport_unavailable':type(exc).__name__})
                    viewport = None
                color_check = {}
                if geometry.get('player_colors', {}).get('status') == 'observed':
                    color_check['confirm_player_colors'] = lambda: api.minimap_geometry().get('player_colors')
                display = minimap_display.read_minimap_display(target, geometry, capture=capture_game_frame,
                                               viewport=viewport, **color_check)
                if viewport and not viewport['confirm_current']():
                    raise ValueError('minimap_camera_changed')
            if display.get('status') != 'observed':
                return display
            # A displayed region can coincide with multiple historical positions.
            # Return those records separately from the pixel regions.
            last_seen_groups = []
            for mark in display.get('markers', []):
                if not isinstance(mark, dict) or not mark.get('world_bounds'):
                    continue
                bounds = mark['world_bounds']
                matches = []
                for row in remembered:
                    point = row['last_seen_position']
                    if (bounds['left'] <= point['x'] < bounds['right'] and
                            bounds['top'] <= point['y'] < bounds['bottom']):
                        matches.append({k:row[k] for k in ('record_token', 'appearance_token',
                                       'name', 'last_seen_position', 'last_seen_tick_ms') if k in row})
                if matches:
                    last_seen_groups.append({'pixel': mark['pixel'], 'world_bounds': bounds,
                                             'buildings': matches[:8], 'more': len(matches) > 8})
            if last_seen_groups:
                display['last_seen_buildings'] = last_seen_groups
            if history.get('next_cursor'):
                display['building_history_partial'] = True
            if self._minimap_binding() != target:
                raise ValueError('session_changed')
            return display
        except Exception as exc:
            self._private({'reference_read_error':type(exc).__name__,'source':'minimap'})
            return {'status':'unavailable','source':'minimap','reason':'current_minimap_unavailable'}

    def reference_read(self,args):
        """Single-worker reference read; the current minimap samples the displayed game."""
        if isinstance(args,dict) and args.get('source')=='minimap':
            if set(args)!={'source'}:
                return {'status':'rejected','source':'minimap','reason':'invalid_reference_arguments'}
            return self._minimap_reference()
        if isinstance(args,dict) and args.get('source')=='terrain':
            if 'format' in args and (not isinstance(args['format'],str)
                    or args['format'] not in ('cells','grid')):
                return {'status':'rejected','reason':'invalid_reference_arguments','source':'terrain'}
            if self.runtime.api is None:return {'status':'unavailable','reason':'session_closed','source':'terrain'}
            store=getattr(self.runtime.api._knowledge,'terrain_reference',None)
            if store is None:return {'status':'unavailable','reason':'reference_unavailable','source':'terrain'}
            try:return store.read(args)
            except Exception as exc:
                self._private({'reference_read_error':type(exc).__name__,'source':'terrain'})
                return {'status':'unavailable','reason':'reference_unavailable','source':'terrain'}
        if (not isinstance(args,dict) or set(args)-{'source','token','tip_id','query','name','cursor','limit'}
                or args.get('source') not in ('knowledge','tips')):
            return {'status':'rejected','reason':'invalid_reference_arguments'}
        source=args['source'];key='token' if source=='knowledge' else 'tip_id'
        other='tip_id' if source=='knowledge' else 'token'
        if source=='tips' and 'name' in args:
            return {'status':'rejected','reason':'invalid_reference_arguments','source':source}
        query=args.get('query')
        if source!='tips' and query is not None:
            return {'status':'rejected','reason':'invalid_reference_arguments','source':source}
        limit=args.get('limit',32);cursor=args.get('cursor');entry=args.get(key)
        name=args.get('name')
        if (other in args or type(limit) is not int or not 1<=limit<=64
                or any(value is not None and (not isinstance(value,str) or not value)
                       for value in (cursor,entry,name,query))
                or (entry is not None and cursor is not None)
                or (query is not None and (entry is not None or cursor is not None))
                or (name is not None and (entry is not None or cursor is not None))):
            return {'status':'rejected','reason':'invalid_reference_arguments','source':source}
        if self.runtime.api is None:
            return {'status':'unavailable','reason':'session_closed','source':source}
        store=self.runtime.api._knowledge if source=='knowledge' else self.runtime.tips
        if store is None:return {'status':'unavailable','reason':'reference_unavailable','source':source}
        try:
            if source=='knowledge':
                if name is not None:
                    return store.reference_read(name=name,limit=limit)
                return store.reference_read(token=entry,cursor=cursor,limit=limit)
            return store.reference_read(tip_id=entry,query=query,cursor=cursor,limit=limit)
        except Exception as exc:
            self._private({'reference_read_error':type(exc).__name__,'source':source})
            return {'status':'unavailable','reason':'reference_unavailable','source':source}

    def _client_learning_store(self, operation):
        """Host/GUI-only store lookup; disconnected or closed sessions fail shut."""
        if getattr(self,'closed',False):
            return None
        runtime=getattr(self,'runtime',None)
        if (runtime is None or getattr(runtime,'finished',False)
                or getattr(runtime,'failed',False)):
            return None
        api=getattr(runtime,'api',None)
        knowledge=getattr(api,'_knowledge',None) if api is not None else None
        return knowledge if callable(getattr(knowledge,operation,None)) else None

    def client_learning_catalog(self,args=None):
        """Private host/GUI read; never a model-facing scapi_reference operation."""
        if args is None:args={}
        if not isinstance(args,dict) or args:
            return {'status':'rejected','reason':'invalid_client_learning_arguments'}
        knowledge=self._client_learning_store('client_learning_catalog')
        if knowledge is None:
            return {'status':'unavailable','reason':'game_not_connected','entries':[]}
        try:
            return knowledge.client_learning_catalog()
        except Exception as exc:
            self._private({'client_learning_error':type(exc).__name__})
            return {'status':'unavailable','reason':'game_not_connected','entries':[]}

    def client_learning_detail(self,args=None):
        """Private host/GUI read of one opaque durable unit token."""
        if not isinstance(args,dict) or set(args)!={'token'}:
            return {'status':'rejected','reason':'invalid_client_learning_arguments'}
        token=args['token']
        if not isinstance(token,str) or not token:
            return {'status':'rejected','reason':'invalid_client_learning_arguments'}
        knowledge=self._client_learning_store('client_learning_detail')
        if knowledge is None:
            return {'status':'unavailable','reason':'game_not_connected'}
        try:
            return knowledge.client_learning_detail(token)
        except Exception as exc:
            self._private({'client_learning_error':type(exc).__name__})
            return {'status':'unavailable','reason':'game_not_connected'}

    _EXPERIENCE_REJECTIONS = frozenset((
        'invalid_experience_author_role', 'experience_author_role_mismatch',
        'global_experience_disabled_in_isolated_scope', 'experience_scope_mismatch',
        'invalid_experience_scope', 'experience_already_global',
        'episode_note_requires_connected_game',
    ))

    def role_experience(self, args):
        """Private broker request: role is supplied by trusted thread binding.

        Runs on this host's existing main worker/knowledge connection. This is
        not a model-facing scapi_action and grants no native read or write.
        Validation, ergonomic defaults and execution are shared with the
        offline CLI through scapi.experience.execute_role_experience.
        """
        base = {'automatic_retry': False, 'command_sent': False}
        if not isinstance(args, dict):
            return dict(base, status='rejected',
                        reason='invalid_role_experience_arguments',
                        detail='args must be a JSON object')
        role, operation = args.get('role'), args.get('operation')
        if not isinstance(role, str) or role not in AUTHOR_ROLES:
            return dict(base, status='rejected',
                        reason='invalid_experience_author_role',
                        detail='role must be a supported author role')
        if operation not in ROLE_EXPERIENCE_OPERATIONS:
            return dict(base, status='rejected',
                        reason='invalid_role_experience_operation',
                        detail='operation must be a supported role experience operation')
        runtime = self.runtime
        if getattr(runtime, 'failed', False) or getattr(runtime, 'finished', False):
            return dict(base, status='unavailable', reason='runtime_stopped')
        api = getattr(runtime, 'api', None)
        if api is None:
            return dict(base, status='unavailable', reason='session_closed')
        try:
            store = self._experience_store(runtime, role, api)
            result = execute_role_experience(store, role=role, args=args,
                runtime_run_ref=runtime.run_ref, offline=False)
        except (ValueError, TypeError, KeyError) as exc:
            reason = str(exc)
            if reason not in self._EXPERIENCE_REJECTIONS:
                reason = 'invalid_role_experience_arguments'
            return dict(base, status='rejected', reason=reason,
                        detail='invalid role experience arguments')
        except Exception as exc:
            # No SQL, tracebacks, authored content or private database paths enter
            # a player result or this failure's diagnostic record.
            try:self._private({'role_experience_error':type(exc).__name__, 'role':role, 'operation':operation})
            except Exception:pass
            return dict(base, status='unavailable',
                        reason='role_experience_storage_unavailable',
                        detail='role experience storage is unavailable')
        if not isinstance(result, dict):
            return dict(base, status='unavailable',
                        reason='role_experience_storage_unavailable',
                        detail='role experience storage is unavailable')
        if result.get('reason') == 'role_experience_storage_unavailable':
            try:self._private({'role_experience_error':
                    getattr(result, 'error_type', 'experience_storage_error'),
                    'role':role, 'operation':operation})
            except Exception:pass
        # Delete is never a new selector: the role notebook must not recall
        # the entry chain that was just removed.
        if (operation != 'delete' and result.get('entry_id')
                and result.get('written') is True):
            remember = getattr(getattr(self, 'automatic', None),
                               'remember_experience', None)
            if callable(remember):
                try:
                    remember(result, role=role)
                except Exception:
                    # The write is already committed; a delivery-scheduling
                    # failure must not turn it into an unavailable result.
                    pass
        return result

    @staticmethod
    def _experience_store(runtime, role, api):
        """Role-owned dual-scope store, with legacy single-store compatibility."""
        experience_for = getattr(runtime, 'experience_for', None)
        store = experience_for(role) if callable(experience_for) else None
        if store is None:
            store = getattr(runtime, 'experience', None)
        if store is None:
            store = ExperienceStore(api._knowledge, profile_id=runtime.profile_id)
        return store

    def _host_request(self, result):
        self.automatic.flush_learning()
        self.runtime.suspend()  # Before emitting the public menu permit.
        self._armed = False
        operation = result['operation_id']
        directory = self.invocation
        if (directory / 'host-request.json').exists():
            directory = self.invocation / ('menu-' + operation)
            directory.mkdir(exist_ok=False)
        path = directory / 'host-request.json'
        write_new(path, {'operation_id':operation,'request':result,'profile_id':self.config['profile_id'],
                        'session':self.current_session,'episode':str(self.episode),
                        'run_id':self.run_id,'runtime_suspended':True})
        self.pending_operation = operation
        self.notices.write(json.dumps({'type':'host_action_required','host_request_path':str(path),
            'operation_id':operation,'operation':result['operation']}) + '\n')
        self.notices.flush()

    def _resume(self, args):
        try:
            require(not args, 'resume_session accepts no caller paths/session fields')
            require(self.runtime.api is None and self.pending_operation is not None, 'no suspended menu operation')
            receipt = read_json(self.evidence / 'resume-receipt.json')
            require(receipt.get('verified') is True and receipt.get('operation_id') == self.pending_operation,
                    'trusted receipt does not match this menu request')
            require(receipt['operation_id'] not in self.used_receipts, 'resume receipt already consumed')
            expected = self._bound()
            require(receipt['session'] == expected, 'receipt does not match exact bound lifecycle session')
            op = self.lifecycle.operation_status(self.pending_operation)
            require(op['state'] in ('success','failed') and op['mode'] == 'gameplay', 'operation not definitely resolved')
            episode = self._episode(receipt['episode'])
            require(type(receipt.get('run_id')) is int and receipt['run_id'] > 0, 'receipt run required')
        except (ValueError,KeyError,FileNotFoundError,TypeError) as exc:
            raise ResumeRejected('verified resume receipt required') from exc
        api, events, capture = self._open_context(episode, expected, run_id=receipt['run_id'])
        try:
            self.runtime.attach(api, events, str(episode.name) + ':' + str(capture['run_id']))
        except BaseException:
            events.close();api.close();raise
        self.episode, self.current_session, self.run_id = episode, expected, capture['run_id']
        self._arming_capture = capture
        self._armed = self._ready_emitted = False
        self._clear_handoff_pause('new_attachment')
        if getattr(self,'require_handoff',False):
            self._handoff_hold=True
            self._handoff_generation=None
            self._handoff_run_ref=None
            self._handoff_briefing=None
            self._handoff_baseline=False
        self.automatic = _PlayerInformation(self)
        self.automatic.configure(self._health_snapshot, calm_interval_ms=self.calm_scan_interval_ms)
        self._publish_context()
        self._startup()
        self.used_receipts.add(receipt['operation_id'])
        outcome = text_read(self.lifecycle.operation_status, op_id=receipt['operation_id'])
        self._publish_information([{'source':'menu_status','update':'replace','result':outcome}])
        self.pending_operation = None
        self._maybe_ready()
        return {'status':'resumed','startup_complete':self.runtime.startup_complete}

    def request(self, request, *, input_received_ns=None, dequeued_ns=None):
        phases={'clock':'time.perf_counter_ns','input_received':input_received_ns,
                'dequeued':dequeued_ns,'request_started':time.perf_counter_ns()}
        self._chain_event_rows = [] if isinstance(request,dict) and request.get('op')=='action_chain' else None
        try:
            return self._request_with_phases(request,phases)
        finally:
            self._chain_event_rows = None
            phases['request_finished']=time.perf_counter_ns()
            self._timing({'at_utc':datetime.now(timezone.utc).isoformat(),
                           'id':request.get('id') if isinstance(request,dict) else None,
                           'op':request.get('op') if isinstance(request,dict) else None,
                           'request_phases':phases})

    def host_control(self, request):
        """Trusted driver lane; never part of the model action tool schema."""
        args=request.get('args')
        if self._is_quiescing():
            result={'status':'unavailable','reason':'host_session_quiescing','command_sent':False,'automatic_retry':False}
        elif (self.runtime is None or not isinstance(args,dict)
                or set(request)-{'type','id','args'} or request.get('type')!='host_control'):
            result={'status':'rejected','reason':'invalid_host_control','automatic_retry':False}
        elif (getattr(self,'_player_control_owned',False) and isinstance(args,dict)
                and args.get('phase') in ('start','ready','observe_pause')):
            result=self.compaction_guard._result(status='deferred',reason='player_control_active',
                command_sent=False,gameplay_allowed=False)
        elif (args.get('phase') in ('ready','observe_pause')
                and getattr(getattr(self,'role_protection_guard',None),'blocked',False)
                and ((getattr(self.role_protection_guard,'current',None) or {}).get('ready_confirmed') is not True
                     or (getattr(self.role_protection_guard,'current',None) or {}).get('phase')=='failed')):
            # Context protection must not remove a pause still required by an
            # unresolved role failure. This wrapper does not alter its guard.
            result={'status':'rejected','reason':'role_protection_active','gameplay_allowed':False,
                    'automatic_retry':False}
        else:
            if args.get('phase')=='start' and args.get('run_ref')==self.runtime.run_ref:
                # Finish only an already sampled partial batch. No new scan or
                # replay delays the priority pause behind ordinary work.
                self.automatic.flush_partial()
            result=self.compaction_guard.handle(args,run_ref=self.runtime.run_ref,api=self.runtime.api,
                lifecycle_allowed=bool(self.runtime.api is not None and self.lifecycle.status()['gameplay_allowed']
                                       and not self.runtime.failed and not self.runtime.finished),
                input_allowed=lambda:not self._is_quiescing())
            if args.get('phase')=='complete' and result.get('status')=='awaiting_ready':
                # All pre-pause queued changes must be accepted before JS takes
                # the final cached recovery snapshot. Pump stays frozen.
                result['delivery_barrier']=self.outbox.public_high_water()
            self._private({'compaction_control':dict(args),'result':result})
        self._emit({'type':'host_control_result','id':request.get('id'),'result':result})
        return result

    def role_protection_control(self, request):
        """Private priority lane. Menu reads and inputs execute on this worker."""
        args=request.get('args')
        if self._is_quiescing():
            result={'status':'unavailable','reason':'host_session_quiescing','gameplay_allowed':False,
                    'command_sent':False,'automatic_retry':False}
        elif (self.runtime is None or not isinstance(args,dict)
                or set(request)-{'type','id','args'} or request.get('type')!='role_protection_control'):
            result={'status':'rejected','reason':'invalid_role_protection_control','automatic_retry':False}
        elif (getattr(self,'_player_control_owned',False) and isinstance(args,dict)
                and args.get('phase') in ('start','ready','observe_pause')):
            result=self.role_protection_guard._result(status='deferred',reason='player_control_active',
                command_sent=False,gameplay_allowed=False,session_gameplay_allowed=False)
        else:
            guard=self.role_protection_guard
            if args.get('phase')=='start' and args.get('run_ref')==self.runtime.run_ref:
                self.automatic.flush_partial()
            peer=getattr(self,'compaction_guard',None)
            result=guard.handle(args,run_ref=self.runtime.run_ref,api=self.runtime.api,
                lifecycle_allowed=bool(self.runtime.api is not None and self.lifecycle.status()['gameplay_allowed']
                                       and not self.runtime.failed and not self.runtime.finished),
                input_allowed=lambda:not self._is_quiescing(),
                resume_allowed=lambda:(not getattr(peer,'blocked',False) or
                    ((getattr(peer,'current',None) or {}).get('ready_confirmed') is True
                     and (getattr(peer,'current',None) or {}).get('phase')!='failed')))
            result['session_gameplay_allowed']=bool(result.get('gameplay_allowed') and
                not self._protection_blocked() and not self._handoff_blocked() and not self._is_quiescing()
                and self._armed and self._ready_emitted)
            self._private({'role_protection_control':dict(args),'result':result})
        self._emit({'type':'role_protection_control_result','id':request.get('id'),'result':result})
        return result

    def _session_identity(self):
        """Cheap live binding check for phase polling; never invent a new run."""
        require(not self._is_quiescing(), 'host_session_quiescing')
        expected=self._bound()
        require(expected==self.current_session, 'current lifecycle session changed')
        self._binding(expected)
        api=self.runtime.api
        process=api._client.reader.metadata()
        self.harness['identity'](process)
        require((process['pid'],process['creation_time_filetime'])==
                (expected['pid'],expected['process_creation']), 'live API process identity changed')
        require((api._pid,api._creation,api._epoch)==
                (expected['pid'],expected['process_creation'],expected['epoch']), 'attached API identity mismatch')
        state=api._client.peek()
        require(state['epoch']==expected['epoch'] and state['active'] and state['tile_pointer'],
                'inactive/wrong epoch')
        return expected

    def _session_health(self):
        expected=self._session_identity()
        capture=self._capture(self.episode,expected,self.run_id)
        require(capture['capture_generation']==self._arming_capture['capture_generation'],
                'capture generation changed after attachment')
        require(not self._is_quiescing(), 'host_session_quiescing')
        self._health(self.runtime.api,expected,capture,armed=self._armed)
        events=self.runtime.events
        head=events.head()
        journal=events._journal.status(self.run_id)
        require(not head.get('incomplete') and not head.get('lost_events')
                and journal.epoch==expected['epoch'] and journal.closed_ns is None
                and not journal.overflow and not journal.lost_max and not journal.gap_events
                and not journal.missing_sequences, 'actual journal run binding/health mismatch')
        return capture

    def _session_observation(self):
        require(not self._is_quiescing(), 'host_session_quiescing')
        menu=self._handoff_menu_state(self.runtime.api)
        require(not self._is_quiescing(), 'host_session_quiescing')
        method=getattr(self.runtime.api,'visible_phase',None)
        visible=(method(max_age_ms=1000) if callable(method) else
                 {'available':False,'phase':'unknown','reason':'native_observer_unavailable'})
        require(isinstance(visible,dict), 'native_visible_phase_unconfirmed')
        return {'menu_state':menu,'visible_phase':visible,'control':menu.get('control'),
                'paused':menu['paused'],'menu_open':menu['menu_open'],
                'handoff_pause_owned':self._handoff_pause_owned(),
                'handoff_pause_sampled':bool((self._handoff_pause_record() or {}).get('sampled')),
                'observed_tick_ms':menu.get('observed_tick_ms'),
                'observed_at_utc':datetime.now(timezone.utc).isoformat()}

    def _observation_failure_evidence(self, args):
        """Bounded legacy log bridge for an already running pre-fix worker."""
        detail=getattr(self,'_handoff_observation_failure',None)
        if detail is not None:return detail
        # Old workers did not retain the raw menu reply. Only their own actual
        # observe-failure record can establish the permitted repair origin.
        self.log.flush()
        with Path(self.log.name).open('rb') as stream:
            stream.seek(0,2);size=stream.tell();start=max(0,size-262144);stream.seek(start)
            if start:stream.readline()
            rows=stream.read().splitlines()
        for line in reversed(rows):
            try:row=json.loads(line)
            except (ValueError,UnicodeError):continue
            control=row.get('session_control',{});result=row.get('result',{})
            if result.get('status')!='failed' or not control:continue
            return {'phase':control.get('phase'),'run_ref':control.get('run_ref'),
                'generation':control.get('generation'),'reason':result.get('reason'),
                'menu_state_failure':result.get('menu_state_failure'),'legacy_private_log_verified':True}
        raise ValueError('read_only_observe_failure_evidence_unavailable')

    def _repair_observation(self, args):
        """Explicit host repair: fresh proof, retained owned pause, no resume."""
        require(getattr(self,'_handoff_failure',None)=='native_menu_state_unconfirmed',
                'observation_failure_not_repairable')
        require(args['generation']==getattr(self,'_handoff_generation',None) and
                args['run_ref']==getattr(self,'_handoff_run_ref',None),'stale_handoff_generation')
        detail=self._observation_failure_evidence(args)
        require(detail.get('phase')=='observe' and detail.get('reason')=='native_menu_state_unconfirmed' and
                detail.get('run_ref')==args['run_ref'] and detail.get('generation')==args['generation'],
                'failure_was_not_bound_read_only_observe')
        require(self.runtime.api is not None and not self.runtime.failed and not self.runtime.finished and
                self.runtime.startup_complete and self.lifecycle.status()['gameplay_allowed'],
                'game_session_or_lifecycle_unavailable')
        guard=self.role_protection_guard;incident=getattr(guard,'current',None) or {}
        require(guard.blocked and not getattr(guard,'failure_reason',None) and
                incident.get('phase')=='protected' and incident.get('owned') is True and
                incident.get('pause_confirmed') is True and
                all(incident.get(key)==args[key] for key in ('thread_id','incident_id','run_ref')) and
                incident.get('generation')==args['incident_generation'],'matching_owned_protection_required')
        require(not self.outbox.has_pending(),'startup_information_delivery_pending')
        self._session_health()
        observation=self._session_observation()
        require(observation['menu_state']['active'] and observation['paused'] and observation['menu_open'],
                'owned_menu_pause_not_currently_confirmed')
        before=self.runtime.api._client.peek()
        require(type(before.get('action_count')) is int,'native_action_counter_unavailable')
        # Clearing a host fault cannot enable actions. Explicitly withdraw the
        # old native arm before handing control to the normal readiness flow.
        self.runtime.api._client.arm(False);self._armed=False
        capture=self._session_health();after_observation=self._session_observation()
        after=self.runtime.api._client.peek()
        require(after_observation['paused'] and after_observation['menu_open'] and
                after_observation['menu_state']['active'] and not after.get('enable_actions') and
                after.get('action_count')==before['action_count'],'protected_observation_repair_unconfirmed')
        require(not self._is_quiescing() and guard.current is incident and guard.blocked and
                self._handoff_failure=='native_menu_state_unconfirmed','repair_superseded')
        # Commit only after actual current native, collector, journal, identity
        # and pause proofs. Existing instances need no constructor reset.
        self._handoff_hold=True;self._handoff_failure=None;self._handoff_observation_failure=None
        session={**self.current_session,'process_creation':str(self.current_session['process_creation'])}
        return {'status':'repair_verified','observation_repaired':True,'run_ref':args['run_ref'],
            'generation':args['generation'],'thread_id':args['thread_id'],'incident_id':args['incident_id'],
            'incident_generation':args['incident_generation'],'session':session,'current_session':session,
            'capture_generation':capture['capture_generation'],'startup_complete':True,'information_pending':False,
            'api_healthy':True,'capture_healthy':True,'api_capture_healthy':True,'hold_preserved':True,
            'handoff_held':True,'actions_armed':False,'protection_owned':True,'pause_confirmed':True,
            'gameplay_allowed':False,'automatic_retry':False,'observation':after_observation,
            'repair_source':detail}

    def _freeze_player_actions(self, args):
        """Freeze input at the worker boundary without relying on Menu/capture.

        The existing published mailbox is observed, never submitted again. The
        worker gate remains closed even when native quiescence cannot be proved.
        """
        generation=args['generation'];used=getattr(self,'_handoff_generations',set())
        require(generation not in used,'freeze_generation_already_used')
        # CU/player ownership supersedes the handoff's own pause. Never issue a
        # Menu input here; the human/CU owns the current pause state.
        self._clear_handoff_pause('player_control_takeover')
        self._handoff_hold=True
        self._player_control_owned=True
        self._handoff_generation=generation;self._handoff_run_ref=args['run_ref']
        self._handoff_generations=used|{generation}
        require(self.runtime.api is not None and not self.runtime.finished,'game_session_unavailable')
        expected=self._session_identity();client=self.runtime.api._client
        state=client.peek();serial=state.get('serial')
        deadline=time.monotonic()+2.0
        pending=state['state'] in (1,2)
        if pending:require(type(serial) is int and serial>0,'freeze_pending_serial_unconfirmed')
        while state['state'] in (1,2):
            require(not self._is_quiescing(),'host_session_quiescing')
            require(time.monotonic()<deadline,'freeze_inflight_timeout')
            time.sleep(.01)
            self._session_identity();state=client.peek()
            require(state.get('serial')==serial,'freeze_mailbox_changed')
        if pending:require(state['state']==3 and state.get('completed_serial')==serial,
                           'freeze_pending_outcome_unconfirmed')
        require(not self._is_quiescing(),'host_session_quiescing')
        self._session_identity()
        client.arm(False)
        self._armed=False
        require(not self._is_quiescing(),'host_session_quiescing')
        self._session_identity();after=client.peek()
        require(after['state'] not in (1,2) and after.get('enable_actions')==0,
                'freeze_native_idle_unconfirmed')
        require(after.get('serial')==serial,'freeze_mailbox_changed')
        session={**expected,'process_creation':str(expected['process_creation'])}
        return dict(status='frozen',run_ref=self.runtime.run_ref,generation=generation,
            session=session,current_session=session,actions_frozen=True,actions_armed=False,
            handoff_held=True,in_flight=0,gameplay_allowed=False,player_control_owned=True,
            automatic_retry=False)

    def session_control(self, request):
        """Private handoff receipt; no model-supplied session/health/role claims."""
        args=request.get('args')
        result={'status':'rejected','reason':'invalid_session_control','gameplay_allowed':False,
                'automatic_retry':False}
        repair_fields={'thread_id','incident_id','incident_generation'}
        fields={'phase','run_ref','generation','objectives',*repair_fields}
        if self._is_quiescing():
            result.update(status='unavailable',reason='host_session_quiescing')
        elif (self.runtime is not None and isinstance(args,dict) and not set(args)-fields
                and not set(request)-{'type','id','args'} and request.get('type')=='session_control'
                and args.get('phase') in ('freeze','hold','health','observe','briefing','release','end',
                                          'repair_observation','player_control_observe')
                and all(isinstance(args.get(k),str) and args[k].strip() for k in ('run_ref','generation'))
                and ('objectives' not in args or args['phase']=='briefing')
                and (not repair_fields.intersection(args) or args['phase']=='repair_observation')):
            phase=args['phase'];generation=args['generation']
            if args['run_ref']!=self.runtime.run_ref:
                result['reason']='stale_handoff_run'
            elif phase=='freeze':
                try:result=self._freeze_player_actions(args)
                except Exception as exc:
                    result=dict(status='failed',reason=str(exc),run_ref=args['run_ref'],generation=generation,
                        gameplay_allowed=False,actions_frozen=False,automatic_retry=False)
                self._private({'session_control':dict(args),'result':result})
            elif phase=='player_control_observe':
                try:
                    require(generation==getattr(self,'_handoff_generation',None)
                            and args['run_ref']==getattr(self,'_handoff_run_ref',None),
                            'stale_handoff_generation')
                    require(getattr(self,'_player_control_owned',False) and self._handoff_hold
                            and not self._armed, 'player_control_not_frozen')
                    require(not getattr(self,'_handoff_failure',None),
                            getattr(self,'_handoff_failure',None))
                    capture=self._session_health()
                    observation=self._session_observation()
                    expected=self._session_identity()
                    require(observation['menu_state']['active'], 'native_menu_state_unconfirmed')
                    session={**expected,'process_creation':str(expected['process_creation'])}
                    result={'status':'observed','run_ref':self.runtime.run_ref,'generation':generation,
                            'session':session,'capture_generation':capture['capture_generation'],
                            'player_control_owned':True,'handoff_held':True,'actions_armed':False,
                            'role_protection_blocked':self._protection_blocked(),
                            'gameplay_allowed':False,'automatic_retry':False,**observation}
                except Exception as exc:
                    result={'status':'failed','reason':str(exc),'run_ref':args['run_ref'],
                            'generation':generation,'gameplay_allowed':False,'automatic_retry':False}
                self._private({'session_control':dict(args),'result':result})
            elif (getattr(self,'_player_control_owned',False) and phase not in ('hold','end')):
                result.update(status='deferred',reason='player_control_active',command_sent=False)
            elif phase=='repair_observation':
                try:
                    require(all(isinstance(args.get(key),str) and args[key].strip() for key in repair_fields),
                            'bound_role_incident_required')
                    result=self._repair_observation(args)
                except Exception as exc:
                    result={'status':'rejected','reason':str(exc),'run_ref':args['run_ref'],'generation':generation,
                            'gameplay_allowed':False,'automatic_retry':False}
                    if result['reason']=='startup_information_delivery_pending':
                        result=self._delivery_pending_fields(result,getattr(self,'outbox',None))
                    if hasattr(exc,'menu_result'):result['menu_state_failure']=exc.menu_result
                self._private({'session_control':dict(args),'result':result})
            elif phase=='end' and generation==getattr(self,'_handoff_generation',None) and args['run_ref']==getattr(self,'_handoff_run_ref',None):
                self._handoff_hold=True
                try:
                    self.close()
                    result=exact_process_creation_payload(dict(getattr(self,'_native_cleanup_report',None) or
                        {'status':'cleanup_unconfirmed','reason':'independent_native_cleanup_verifier_unavailable',
                         'native_cleanup_verified':False},run_ref=self.runtime.run_ref,generation=generation,
                        worker_closed=self.closed,gameplay_allowed=False,automatic_retry=False))
                except Exception:
                    result={'status':'cleanup_unconfirmed','reason':'session_close_failed',
                            'run_ref':self.runtime.run_ref,'generation':generation,
                            'native_cleanup_verified':False,'gameplay_allowed':False,'automatic_retry':False}
            elif (phase=='hold' and getattr(self,'_player_control_owned',False)
                  and not getattr(self,'_handoff_failure',None)
                  and generation not in getattr(self,'_handoff_generations',set())):
                # A fresh explicit return to the ordinary handoff may retire
                # player ownership only after a real identity/disarm check.
                # Existing pause/protection/failure facts remain untouched.
                try:
                    self._session_identity();self.runtime.api._client.arm(False);self._armed=False
                    self._clear_pending_target_meta()
                    require(not self._is_quiescing(),'host_session_quiescing')
                    self._player_control_owned=False
                    result=self.session_control(request)
                    if result.get('status')!='held':self._player_control_owned=True
                    return result
                except Exception as exc:
                    result=dict(status='failed',reason=str(exc),run_ref=args['run_ref'],generation=generation,
                        gameplay_allowed=False,automatic_retry=False)
            elif phase=='hold' and getattr(self,'_player_control_owned',False):
                result.update(reason=getattr(self,'_handoff_failure',None) or 'fresh_handoff_generation_required')
            elif getattr(self,'_handoff_failure',None):
                result.update(status='failed',reason=self._handoff_failure)
            elif phase!='hold' and (generation!=getattr(self,'_handoff_generation',None)
                    or args['run_ref']!=getattr(self,'_handoff_run_ref',None)):
                result['reason']='stale_handoff_generation'
            elif phase=='observe' and (pending_reason:=self._readonly_observation_wait()):
                result.update(status='pending' if pending_reason=='game_window_background' or pending_reason=='readonly_probe_pending' else 'unavailable',
                              reason=pending_reason,run_ref=args['run_ref'],generation=generation,
                              observation_fresh=False,command_sent=False)
            else:
                try:
                    require(self.runtime.api is not None and not self.runtime.failed and not self.runtime.finished
                            and self.lifecycle.status()['gameplay_allowed'], 'game_session_or_lifecycle_unavailable')
                    if phase in ('observe','briefing'):self._session_identity()
                    if phase=='hold':
                        same=(generation==getattr(self,'_handoff_generation',None)
                              and args['run_ref']==getattr(self,'_handoff_run_ref',None))
                        used=getattr(self,'_handoff_generations',set())
                        require((same and self._handoff_hold) or (not same and generation not in used),
                                'handoff_generation_already_released_or_used')
                        first_binding=(getattr(self,'_handoff_generation',None) is None and self._handoff_hold)
                        self._handoff_hold=True
                        if not same:
                            run_changed=args['run_ref']!=getattr(self,'_handoff_run_ref',None)
                            self._handoff_generation=generation;self._handoff_run_ref=args['run_ref']
                            self._handoff_generations=used|{generation}
                            # A new generation in the same run keeps the
                            # already-published briefing, so repeating the same
                            # text stays idempotent instead of publishing a
                            # duplicate outbox barrier.
                            if run_changed:self._handoff_briefing=None
                            # Initial transport-ready already delivered this
                            # exact attachment's unarmed baseline. Merely naming
                            # its first host generation needs no second scan.
                            if not first_binding:self._handoff_baseline=False
                        if self._armed:
                            self.runtime.api._client.arm(False)
                            self._armed=False
                            self._clear_pending_target_meta()
                        # The host's hold is the only authority allowed to open a
                        # native handoff pause. Sample one real unpaused frame
                        # first, then confirm the owned Menu pause.
                        self._acquire_handoff_pause(args)
                    if phase=='briefing':
                        text=args.get('objectives')
                        require(valid_objective_text(text) is not None,
                                'actual_current_briefing_required')
                        previous=getattr(self,'_handoff_briefing',None)
                        require(previous is None or previous==text, 'current_briefing_already_submitted')
                        if previous is None:
                            key='objectives:'+json.dumps(self.current_session,sort_keys=True)
                            self._publish_information([{'source':'objectives','update':'replace',
                                'result':{'status':'observed','text':text,'source':'host_verified_current_briefing'}}],
                                advances={key:True})
                            self._handoff_briefing=text
                        result={'status':'briefing_queued','run_ref':self.runtime.run_ref,'generation':generation,
                                'delivery_barrier':self.outbox.public_high_water(),'gameplay_allowed':False,
                                'automatic_retry':False}
                    else:
                        if (phase in ('health','release')
                                and getattr(self,'_incoming_queue',None) is not None
                                and getattr(self,'outbox',None) is not None
                                and not self._is_quiescing()
                                and self.outbox.has_pending()):
                            # A priority-0 release can overtake the priority-1
                            # receipt that clears its own outbox barrier.
                            self._drain_queued_delivery_acks()
                        if (phase=='release'
                                and getattr(self,'_readonly_wait',None) is not None
                                and not self._poll_readonly_wait()):
                            # A stuck readonly serial/identity probe must never
                            # be overtaken by a native action arm. finish/close
                            # remain available and complete without new reads.
                            raise ValueError('readonly_probe_pending')
                        capture=self._session_health() if phase in ('hold','health','release') else None
                        observation=self._session_observation()
                        # observe already revalidated the live identity above.
                        # Its active arming/collector binding is the capture
                        # health state; do not add a mailbox health read here.
                        active_capture=capture or getattr(self,'_arming_capture',None) or {}
                        api_capture_healthy=bool(capture is not None or
                            (phase=='observe' and self._armed and
                             getattr(self,'_arming_capture',None) is not None))
                        if self._is_quiescing():raise ValueError('host_session_quiescing')
                        if phase=='hold':self._maybe_ready()
                        if phase=='release':
                            require(self.runtime.startup_complete and not self.outbox.has_pending(),
                                    'startup_information_delivery_pending')
                            require(not self._protection_blocked(), 'session_protection_active')
                            if self._handoff_pause_owned():
                                require(observation['menu_state'].get('active') is True
                                        and observation['paused'] and observation['menu_open'],
                                        'handoff_pause_not_currently_confirmed')
                                # Close only our own handoff Menu; Tips and human
                                # pauses are never owned and never closed here.
                                observation=self._release_handoff_pause()
                            require(observation['control']=='player' and not observation['paused']
                                    and not observation['menu_open'], 'player_control_not_confirmed')
                            if not self._armed:
                                self._arm(capture)
                                self._armed=True
                                self.automatic.tick(force=True)
                                self._new_tips()
                            require(not self._is_quiescing(), 'host_session_quiescing')
                            self._handoff_hold=False
                        allowed=bool(not self._handoff_blocked() and not self._protection_blocked()
                                     and self._armed and not self._is_quiescing())
                        session={**self.current_session,'process_creation':str(self.current_session['process_creation'])}
                        result={'status':'released' if phase=='release' else 'held' if phase=='hold' else 'healthy' if phase=='health' else 'observed',
                            'run_ref':self.runtime.run_ref,'generation':generation,'run_id':self.run_id,
                            'current_session':session,'session':session,
                            'capture_generation':active_capture.get('capture_generation'),
                            'api_capture_healthy':api_capture_healthy,'api_healthy':api_capture_healthy,
                            'capture_healthy':api_capture_healthy,'startup_complete':self.runtime.startup_complete,
                            'outbox_pending':self.outbox.has_pending(),'information_pending':self.outbox.has_pending(),
                            'delivery_barrier':self.outbox.public_high_water(),
                            'actions_armed':self._armed,'handoff_held':self._handoff_hold,
                            'compaction_blocked':getattr(self.compaction_guard,'blocked',False),
                            'role_protection_blocked':getattr(self.role_protection_guard,'blocked',False),
                            'gameplay_allowed':allowed,'automatic_retry':False,**observation}
                except Exception as exc:
                    if phase=='observe' and self._hold_readonly_probe(exc):
                        result={'status':'pending','reason':'readonly_probe_pending','run_ref':args['run_ref'],
                                'generation':generation,'gameplay_allowed':False,'observation_fresh':False,
                                'automatic_retry':False,'command_sent':False}
                        self._private({'session_control':dict(args),'result':result})
                        self._emit({'type':'session_control_result','id':request.get('id'),'result':result})
                        return result
                    reason=str(exc) if isinstance(exc,ValueError) else 'session_control_failed'
                    # Delivery/role readiness and native player-control waits
                    # are expected, input-free gates; health/unknown input faults
                    # are terminal and must never earn an automatic re-arm.
                    waiting=reason in ('startup_information_delivery_pending','session_protection_active',
                                       'player_control_not_confirmed','actual_current_briefing_required',
                                       'current_briefing_already_submitted','handoff_generation_already_released_or_used',
                                       'readonly_probe_pending')
                    if not waiting:
                        self._handoff_failure=reason;self._handoff_hold=True
                        self._handoff_observation_failure=({'phase':phase,'run_ref':args['run_ref'],
                            'generation':generation,'reason':reason,'menu_state_failure':getattr(exc,'menu_result',None)}
                            if phase=='observe' and reason=='native_menu_state_unconfirmed' else None)
                    result={'status':'rejected' if waiting else 'failed','reason':reason,
                            'run_ref':self.runtime.run_ref,'generation':generation,
                            'gameplay_allowed':False,'automatic_retry':False}
                    if reason=='startup_information_delivery_pending':
                        result=self._delivery_pending_fields(result,getattr(self,'outbox',None))
                    if hasattr(exc,'menu_result'):result['menu_state_failure']=exc.menu_result
                self._private({'session_control':dict(args),'result':result})
        self._emit({'type':'session_control_result','id':request.get('id'),'result':result})
        return result

    def _validate_action_chain(self, request):
        if (not isinstance(request, dict) or set(request) - {'op', 'args', 'id', 'purpose'}
                or ('purpose' in request and (not isinstance(request['purpose'], str) or not request['purpose'].strip()))):
            return None, 'invalid_public_arguments'
        args = request.get('args')
        if not isinstance(args, dict) or set(args) != {'steps'}:
            return None, 'invalid_action_chain_arguments'
        steps = args.get('steps')
        if not isinstance(steps, list) or not 1 <= len(steps) <= self.MAX_CHAIN_STEPS:
            return None, 'invalid_action_chain_length'
        normalized = []
        for step in steps:
            if not isinstance(step, dict) or set(step) - {'op', 'args', 'purpose'}:
                return None, 'invalid_action_chain_step'
            step_op = step.get('op')
            if not isinstance(step_op, str) or step_op not in self.CHAIN_ALLOWED_OPS:
                return None, 'unsupported_action_chain_step_op'
            step_args = step.get('args', {})
            if not isinstance(step_args, dict):
                return None, 'invalid_action_chain_step'
            if 'purpose' in step and (not isinstance(step['purpose'], str) or not step['purpose'].strip()):
                return None, 'invalid_action_chain_step'
            if step_op == 'activate_button':
                selectors = [k for k in ('button', 'button_name', 'button_slot') if k in step_args]
                if len(selectors) != 1:
                    return None, 'invalid_action_chain_button_selector'
                if 'button_name' in step_args and (not isinstance(step_args['button_name'], str) or not step_args['button_name'].strip()):
                    return None, 'invalid_action_chain_button_selector'
                if 'button_slot' in step_args and (type(step_args['button_slot']) is not int or not 1 <= step_args['button_slot'] <= 9):
                    return None, 'invalid_action_chain_button_selector'
            normalized.append({'op': step_op, 'args': dict(step_args),
                               **({'purpose': step['purpose']} if 'purpose' in step else {})})
        return normalized, None

    def _opportunistic_observation(self, request_id, remaining, *, tail=False):
        """Do not let a read or its delivery rewrite a completed action."""
        observe = getattr(self.automatic, 'action_observation', None)
        if (not callable(observe) or not self._armed or self._has_priority_input() or
                self._wait_state_reason() or remaining <= 0.020):
            return None
        try:
            if tail:
                started = time.perf_counter()
                self._poll_attack_locations()
                if self._has_priority_input() or self._wait_state_reason():
                    return None
                remaining -= time.perf_counter() - started
            sample = observe(request_id, remaining, tail=tail)
            if sample:
                self._timing({'at_utc':datetime.now(timezone.utc).isoformat(),
                              'id':request_id, 'action_observation':sample})
            return sample
        except Exception as error:
            # A timeout can leave a read in the only mailbox. Hold new work
            # until its exact serial completes. A failed durable handoff must
            # stop further patches, never force an ACK or retry a command.
            try:
                if self._hold_readonly_probe(error):
                    return None
            except Exception:
                pass
            self._observation_fault = str(error)
            try:
                self._private({'post_action_observation_failed':traceback.format_exc(),
                               'request_id':request_id, 'automatic_retry':False})
            except Exception:
                pass
            return None

    def _wait_chain_interval(self, last_step_at, request):
        interval = getattr(self, '_chain_interval_seconds', self.ACTION_INTERVAL_MS / 1000.0)
        if interval <= 0 or last_step_at is None:
            return None
        deadline = last_step_at + interval
        attempted = False
        while True:
            # Drain observe/health inline so pacing neither starves heartbeats
            # nor mistakes them for gameplay-loss interrupts.
            reason = self._drain_readonly_controls() or self._take_action_interrupt(request)
            if reason is not None:
                return reason
            self._poll_attack_locations()
            remaining = deadline - time.perf_counter()
            if remaining <= 0:
                return self._drain_readonly_controls()
            if not attempted and getattr(self, '_chain_observation_id', None) is not None:
                attempted = True
                self._opportunistic_observation(self._chain_observation_id, remaining)
                if getattr(self, '_observation_fault', None) is not None:
                    return 'observation_delivery_failed'
                if getattr(self, '_readonly_wait', None) is not None:
                    return 'readonly_probe_pending'
                continue
            time.sleep(min(0.02, remaining))

    @staticmethod
    def _chain_interrupted(reason, completed, total, failed_step, executed,
                           last_req, last_res):
        return ({'status': 'partial' if completed else 'interrupted',
                 'reason': reason, 'interrupted_by': reason,
                 'completed_steps': completed, 'total_steps': total,
                 'failed_step': failed_step, 'steps': executed,
                 'automatic_retry': False}, last_req, last_res)

    @staticmethod
    def _available_buttons(card):
        rows = card.get('buttons', []) if isinstance(card, dict) else []
        if not isinstance(rows, list):
            return []
        return [
            {'slot': row['slot'], 'name': row.get('name'),
             'enabled': bool(row.get('enabled'))}
            for row in rows
            if isinstance(row, dict) and type(row.get('slot')) is int
        ]

    def _clear_pending_target_meta(self):
        """Drop a stale target hint locally; no mailbox/native call on hold."""
        api = getattr(getattr(self, 'runtime', None), 'api', None)
        if api is None:
            return
        try:
            api._pending_target_meta = None
        except Exception:
            pass

    def _record_resolution_diagnostic(self, *, request_id, op, args, purpose,
                                      reason, status='rejected'):
        """Pair begin/end for a step rejected before ReadyRuntime.handle.

        These resolutions happen in the session owner before any public
        native dispatch. diagnostics.jsonl must still retain the attempted
        step and its definite rejection reason.
        """
        started = time.perf_counter()
        begin = {'phase': 'begin', 'op': op,
                 'args': dict(args) if isinstance(args, dict) else {},
                 'purpose': purpose if isinstance(purpose, str) and purpose else op,
                 'purpose_source': 'agent' if isinstance(purpose, str) and purpose else 'operation',
                 'id': request_id}
        end = {'phase': 'end', 'op': op, 'id': request_id,
               'status': status if isinstance(status, str) and status else 'rejected',
               'reason': reason,
               'elapsed_ms': round((time.perf_counter() - started) * 1000, 3)}
        try:
            write = getattr(getattr(self, 'runtime', None), 'record', None)
            if callable(write):
                write(begin)
                write(end)
            else:
                now = datetime.now(timezone.utc).isoformat()
                self._private(dict(begin, at_utc=now))
                self._private(dict(end, at_utc=now))
        except Exception:
            pass

    def _button_rejection(self, reason, card=None):
        result = {'status': 'rejected', 'reason': reason,
                  'command_sent': False, 'automatic_retry': False}
        if isinstance(card, dict) and card.get('status') == 'observed':
            result['available_buttons'] = self._available_buttons(card)
        return result

    def _read_button_card(self, prev_selection, *, chain):
        """Read the current lawful command card; unknown outcomes are terminal."""
        prefix = 'chain_' if chain else ''
        selection = prev_selection
        if not (isinstance(selection, dict) and type(selection.get('count')) is int
                and selection['count'] >= 1):
            from scapi.actions import Actions
            try:
                probe = (Actions.current_selection(self.runtime.api)
                         if self.runtime.api is not None else {'status': 'unavailable'})
            except MailboxBusyError:
                return None, self._button_rejection('busy')
            if not isinstance(probe, dict):
                probe = {'status': 'unavailable'}
            if probe.get('status') == 'outcome_unknown':
                self.runtime.failed = True
                return None, {'status': 'outcome_unknown',
                              'reason': prefix + 'selection_probe_unknown',
                              'command_sent': False, 'automatic_retry': False}
            if probe.get('status') in ('rejected', 'unavailable'):
                return None, self._button_rejection(
                    probe.get('reason') or (prefix + 'selection_probe_unavailable'))
            selection = probe.get('selection')
        if not (isinstance(selection, dict) and type(selection.get('count')) is int
                and selection['count'] >= 1):
            return None, self._button_rejection(prefix + 'no_current_selection')
        try:
            card = text_read(
                lambda **kw: self.runtime.dispatch(
                    'command_card', {'ticket': dict(selection), **kw}),
                encoding='cp1252')
        except MailboxBusyError:
            return None, self._button_rejection('busy')
        if not isinstance(card, dict):
            card = {}
        if card.get('status') == 'outcome_unknown':
            self.runtime.failed = True
            return None, {'status': 'outcome_unknown',
                          'reason': prefix + 'command_card_unknown',
                          'command_sent': False, 'automatic_retry': False}
        if card.get('status') != 'observed':
            return None, self._button_rejection(
                card.get('reason') or prefix + 'command_card_unavailable')
        return card, None

    def _resolve_button_args(self, args, *, prev_selection=None, chain=False):
        """Resolve exactly one button selector without exposing raw tickets."""
        prefix = 'chain_' if chain else ''
        invalid_reason = ('invalid_action_chain_button_selector' if chain
                          else 'invalid_public_arguments')
        if not isinstance(args, dict):
            return None, self._button_rejection(invalid_reason), None
        selectors = [key for key in self._BUTTON_SELECTOR_KEYS if key in args]
        if len(selectors) != 1:
            return None, self._button_rejection(invalid_reason), None
        if 'button_name' in args and (not isinstance(args['button_name'], str)
                                      or not args['button_name'].strip()):
            return None, self._button_rejection(invalid_reason), None
        if 'button_slot' in args and (type(args['button_slot']) is not int
                                      or not 1 <= args['button_slot'] <= 9):
            return None, self._button_rejection(invalid_reason), None
        resolved = dict(args)
        if selectors[0] == 'button':
            return resolved, None, None
        card, error = self._read_button_card(prev_selection, chain=chain)
        if error is not None:
            return None, error, card
        enabled_buttons = [row for row in card.get('buttons', [])
                           if isinstance(row, dict) and row.get('enabled') is True]
        if 'button_name' in resolved:
            matches = [row for row in enabled_buttons
                       if row.get('name') == resolved['button_name']]
        else:
            matches = [row for row in enabled_buttons
                       if row.get('slot') == resolved['button_slot']]
        if not matches:
            return None, self._button_rejection(
                prefix + 'button_not_enabled_or_found', card), card
        if len(matches) > 1:
            return None, self._button_rejection(
                prefix + 'button_ambiguous', card), card
        resolved.pop('button_name', None)
        resolved.pop('button_slot', None)
        resolved['button'] = dict(matches[0]['button'])
        return resolved, None, card

    def _resolve_standalone_activate_button(self, request):
        if not isinstance(request, dict) or not isinstance(request.get('args'), dict):
            return request, self._button_rejection('invalid_public_arguments'), None
        args, error, card = self._resolve_button_args(dict(request['args']), chain=False)
        if error is not None:
            return request, error, card
        return {**request, 'args': args}, None, card

    def _attach_available_button_feedback(self, result, card, *,
                                          prev_selection=None, chain=False):
        """Attach lawful buttons to a button rejection; never guess or retry."""
        if (not isinstance(result, dict) or result.get('status') != 'rejected'
                or result.get('reason') not in self._BUTTON_FEEDBACK_REASONS):
            return result
        observed = isinstance(card, dict) and card.get('status') == 'observed'
        if not observed and result.get('reason') == 'command_unavailable':
            try:
                card, error = self._read_button_card(prev_selection, chain=chain)
            except Exception:
                # Enrichment is best-effort; the definite rejection stays known.
                return result
            if isinstance(error, dict) and error.get('status') == 'outcome_unknown':
                return error
            observed = isinstance(card, dict) and card.get('status') == 'observed'
        if not observed:
            return result
        updated = dict(result)
        updated['available_buttons'] = self._available_buttons(card)
        return updated

    def _resolve_chain_step(self, step, prev_selection, prev_target):
        op = step['op']
        args = dict(step['args'])
        if args.get('ticket') == '$prev_selection':
            if not isinstance(prev_selection, dict) or prev_selection.get('count', 0) < 1:
                return None, {'status': 'rejected', 'reason': 'chain_missing_prev_selection', 'command_sent': False, 'automatic_retry': False}, None
            args['ticket'] = dict(prev_selection)
        if args.get('target') == '$prev_target':
            if not isinstance(prev_target, dict):
                return None, {'status': 'rejected', 'reason': 'chain_missing_prev_target', 'command_sent': False, 'automatic_retry': False}, None
            args['target'] = dict(prev_target)
        card = None
        if op == 'activate_button':
            args, resolve_error, card = self._resolve_button_args(
                args, prev_selection=prev_selection, chain=True)
            if resolve_error is not None:
                return None, resolve_error, card
        return ({'op': op, 'args': args,
                 **({'purpose': step['purpose']} if 'purpose' in step else {})}, None, card)

    def _execute_action_chain(self, request, phases):
        steps, invalid_reason = self._validate_action_chain(request)
        if invalid_reason is not None:
            return {'status': 'rejected', 'reason': invalid_reason, 'command_sent': False, 'automatic_retry': False}, request, None
        executed = []
        completed = 0
        prev_selection = None
        prev_target = None
        last_step_at = None
        last_req = request
        last_res = None
        req_id = request.get('id')
        audit_client = getattr(self.runtime.api, '_client', None) if self.runtime.api is not None else None
        for index, raw_step in enumerate(steps):
            # Readonly observe/health is drained and answered inline; a
            # mutating priority-0 control or gameplay-loss receipt must stop the
            # chain before the next native command. Mutating controls stay
            # queued for the main loop.
            control_reason = self._drain_readonly_controls() or self._take_action_interrupt(request)
            if control_reason is not None:
                return self._chain_interrupted(control_reason, completed, len(steps),
                                               index, executed, last_req, last_res)
            if index > 0:
                wait_reason = self._wait_chain_interval(last_step_at, request)
                if wait_reason is not None:
                    return self._chain_interrupted(wait_reason, completed, len(steps),
                                                   index, executed, last_req, last_res)
            gate_reason = (
                'host_session_quiescing' if self._is_quiescing() else
                'readonly_probe_pending' if getattr(self, '_readonly_wait', None) is not None else
                'role_protection_active' if getattr(getattr(self, 'role_protection_guard', None), 'blocked', False) else
                'context_protection_active' if self._protection_blocked() else
                'handoff_protection_active' if self._handoff_blocked() else
                'runtime_stopped' if (self.runtime.failed or self.runtime.finished or self.runtime.api is None) else
                self._foreground_wait_reason()
            )
            if gate_reason:
                return ({'status': 'partial' if completed else 'unavailable', 'reason': gate_reason,
                         'completed_steps': completed, 'total_steps': len(steps), 'failed_step': index,
                         'steps': executed, 'automatic_retry': False}, last_req, last_res)
            if self._armed:
                self._poll_attack_locations()
                self.automatic.flush_learning()
                if index == 0:
                    flush_partial = getattr(self.automatic, 'flush_partial', None)
                    if callable(flush_partial):
                        flush_partial(before_action=True)
            resolved_step, resolve_err, resolved_card = self._resolve_chain_step(
                raw_step, prev_selection, prev_target)
            if resolve_err is not None:
                self._record_resolution_diagnostic(
                    request_id=f'{req_id}:step{index}' if req_id is not None else f'chain:step{index}',
                    op=raw_step['op'], args=raw_step.get('args'), purpose=raw_step.get('purpose'),
                    reason=resolve_err.get('reason'),
                    status=resolve_err.get('status') or 'rejected')
                executed.append({'index': index, 'op': raw_step['op'], 'result': resolve_err})
                status = ('outcome_unknown' if resolve_err.get('status') == 'outcome_unknown' else
                          'partial' if completed else resolve_err.get('status', 'rejected'))
                failure = {'status': status, 'reason': resolve_err.get('reason'),
                           'completed_steps': completed, 'total_steps': len(steps), 'failed_step': index,
                           'steps': executed, 'automatic_retry': False}
                if isinstance(resolve_err.get('available_buttons'), list):
                    failure['available_buttons'] = resolve_err['available_buttons']
                return failure, last_req, resolve_err
            step_req = {**resolved_step, 'id': f'{req_id}:step{index}' if req_id is not None else f'chain:step{index}'}
            if self._armed:
                preview = self.automatic.preview_command(step_req)
                if isinstance(preview, dict) and preview.get('status') == 'outcome_unknown':
                    self.runtime.failed = True
                    raise RuntimeError('placement preview outcome unknown; no command issued or retried')
            # Resolution and placement preview can take a mailbox round trip.
            # Recheck before publication, never retroactively cancel a sent step.
            control_reason = (self._drain_readonly_controls() or self._wait_state_reason()
                              or self._take_action_interrupt(request))
            if control_reason:
                return self._chain_interrupted(control_reason, completed, len(steps),
                                               index, executed, last_req, last_res)
            try:
                if audit_client is not None:
                    audit_client._completed_action = None
                    audit_client._audit_public_request_id = step_req['id']
                    audit_client._audit_public_op = step_req['op']
                step_res = ({'status': 'unavailable', 'reason': 'host_session_quiescing', 'command_sent': False, 'automatic_retry': False}
                            if self._is_quiescing() else self.runtime.handle(step_req))
            finally:
                if audit_client is not None:
                    for name in ('_audit_public_request_id', '_audit_public_op'):
                        if hasattr(audit_client, name):
                            delattr(audit_client, name)
            if step_req['op'] == 'activate_button':
                step_res = self._attach_available_button_feedback(
                    step_res, resolved_card, prev_selection=prev_selection, chain=True)
            last_step_at = time.perf_counter()
            self._chain_observation_id = step_req['id']
            last_req, last_res = step_req, step_res
            if self.automatic is not None:
                self.automatic.remember_authoring(step_res)
                self.automatic.remember_target(step_res)
            executed.append({'index': index, 'op': step_req['op'], 'result': step_res})
            step_status = step_res.get('status')
            if step_status == 'outcome_unknown':
                self.runtime.failed = True
                return ({'status': 'outcome_unknown', 'reason': step_res.get('reason') or 'chain_step_outcome_unknown',
                         'completed_steps': completed, 'total_steps': len(steps), 'failed_step': index,
                         'steps': executed, 'automatic_retry': False}, last_req, last_res)
            if step_status not in self._CHAIN_SUCCESS_STATUSES:
                failure = {'status': 'partial' if completed else step_status or 'rejected',
                           'reason': step_res.get('reason') or step_status,
                           'completed_steps': completed, 'total_steps': len(steps), 'failed_step': index,
                           'steps': executed, 'automatic_retry': False}
                if isinstance(step_res.get('available_buttons'), list):
                    failure['available_buttons'] = step_res['available_buttons']
                if isinstance(step_res.get('error_text'), str) and step_res['error_text']:
                    failure['error_text'] = step_res['error_text']
                return failure, last_req, last_res
            completed += 1
            if isinstance(step_res.get('selection'), dict):
                prev_selection = step_res['selection']
            if step_status == 'target_required' and isinstance(step_res.get('target'), dict):
                prev_target = step_res['target']
            else:
                prev_target = None
        return ({'status': 'completed', 'completed_steps': completed, 'total_steps': len(steps),
                 'steps': executed, 'automatic_retry': False}, last_req, last_res)

    @staticmethod
    def _has_action_purpose(value):
        # Match operatorActionError. Inspect a copy, retaining the original for review.
        if not isinstance(value, str):
            return False
        text = re.sub(r'\\(?:[rntfv]|u[0-9a-f]{4}|x[0-9a-f]{2})|[\u115f\u1160\u3164\uffa0]', '', value, flags=re.I)
        return any(char.isalnum() for char in text)

    def _validate_wait_until(self, request):
        if not isinstance(request, dict) or set(request) - {'op', 'args', 'id', 'purpose'}:
            return None, 'invalid_public_arguments'
        args = request.get('args')
        allowed = {'timeout_ms', 'minerals_at_least', 'gas_at_least', 'supply_available_at_least',
                   'event_kinds', 'wake_on_threat'}
        if not isinstance(args, dict) or set(args) - allowed or 'timeout_ms' not in args:
            return None, 'invalid_wait_until_arguments'
        timeout_ms = args['timeout_ms']
        if type(timeout_ms) is not int or not 250 <= timeout_ms <= 30000:
            return None, 'invalid_wait_until_timeout'
        for key in ('minerals_at_least', 'gas_at_least', 'supply_available_at_least'):
            if key in args and (type(args[key]) is not int or args[key] < 0):
                return None, 'invalid_wait_until_arguments'
        event_kinds = args.get('event_kinds')
        if event_kinds is not None:
            if (not isinstance(event_kinds, list) or len(event_kinds) > 16
                    or any(not isinstance(item, str) or not item.strip() for item in event_kinds)):
                return None, 'invalid_wait_until_arguments'
        wake_on_threat = args.get('wake_on_threat', False)
        if type(wake_on_threat) is not bool:
            return None, 'invalid_wait_until_arguments'
        if 'purpose' in request and not self._has_action_purpose(request['purpose']):
            return None, 'wait_purpose_required'
        return {
            'timeout_ms': timeout_ms,
            'minerals_at_least': args.get('minerals_at_least'),
            'gas_at_least': args.get('gas_at_least'),
            'supply_available_at_least': args.get('supply_available_at_least'),
            # Historical scripts used this spelling. Only normalize subscriptions.
            'event_kinds': frozenset(
                'building_completed' if kind == 'construction_completed' else kind
                for kind in (event_kinds or ())),
            'wake_on_threat': wake_on_threat,
        }, None

    def _can_refresh_action(self):
        return (self._armed and not self._has_priority_input() and not self._wait_state_reason()
                and not getattr(self, '_observation_fault', None)
                and callable(getattr(self.runtime, '_ready', None)) and self.runtime._ready())

    def _refresh_failure(self, error):
        # Preserve the known outcome. A timed-out probe can still own the
        # mailbox, and a failed durable handoff must stop subsequent work.
        try:
            if self._hold_readonly_probe(error):
                return 'readonly_probe_pending'
        except Exception:
            pass
        self._observation_fault = str(error)
        try:
            self._private({'refresh_failed': traceback.format_exc(), 'automatic_retry': False})
        except Exception:
            pass
        return 'observation_delivery_failed'

    def _refresh_current_view(self, events=(), *, control_tick=None):
        """Try one legal dynamic frame. The ordinary outbox still owns delivery."""
        automatic = self.automatic
        schedule = getattr(automatic, 'schedule', None)
        pending = {'status': 'not_ready'}
        if events:
            pending['event_tick_ms'] = events[-1].get('observed_tick_ms')
        try:
            if schedule is None or not self._can_refresh_action():
                return dict(pending, reason='observation_unavailable')
            from scapi.observation_schedule import later_tick
            automatic._inspect_hints(time.monotonic())
            if not schedule.can_sample:
                return dict(pending, reason='view_unavailable')
            if any(r['source'] in ('observe_view', 'knowledge_updates')
                   for r in automatic._scan_records or ()):
                automatic.flush_partial()
            if not self._can_refresh_action():
                return dict(pending, reason='observation_unavailable')
            ticks = [ev.get('observed_tick_ms') for ev in events]
            if control_tick is not None:
                ticks.append(control_tick)
            sample = automatic._observe_dynamic_view(
                timeout=self.ACTION_INTERVAL_MS / 1000.0, finished=ticks[-1] if ticks else None, tail=True)
            tick = sample.get('observed_tick_ms')
            pending['observed_tick_ms'] = tick
            if (sample['status'] != 'observed' or type(tick) is not int or not 0 <= tick <= 0xffffffff
                    or not all(later_tick(tick, earlier) or (type(earlier) is int and tick == earlier)
                               for earlier in ticks)):
                schedule.view_at = 0.0
                return dict(pending, reason='fresh_view_unconfirmed')
            # A position-only change can normally wait for its cadence. This
            # response is a boundary, but never force an ACK or wait for one.
            if self._emitted and not self._has_priority_input():
                self._drain_queued_delivery_acks()
            if not automatic.delivery.blocked():
                automatic.delivery.flush(boundary=True)
            return dict(pending, status='fresh')
        except Exception as error:
            return dict(pending, reason=self._refresh_failure(error))

    def _interrupt_feedback(self, request, result):
        unavailable = {'schema': 'scapi.action-feedback.v1', 'status': 'unavailable',
                       'reason': 'control_unconfirmed', 'non_atomic': True}
        result['view_refresh'] = {'status': 'not_ready', 'reason': 'control_unconfirmed'}
        if not self._can_refresh_action() or self.automatic is None:
            return unavailable
        schedule = getattr(self.automatic, 'schedule', None)
        if schedule is not None:
            self.automatic._inspect_hints(time.monotonic())
            if not schedule.can_sample or not self._can_refresh_action():
                return unavailable
        state = self.runtime.api.control_state()
        if state.get('status') == 'outcome_unknown':
            self.runtime.failed = True
        if (state.get('status') != 'observed' or state.get('control') != 'player'
                or state.get('actions_allowed') is not True or not self._can_refresh_action()):
            return unavailable
        # Use the outer request, never the last step's cached selection. Probe
        # the actual current ticket and card without issuing an ESC or target.
        feedback = self.automatic.action_feedback(request, result, enrich_selection=True)
        card = feedback.get('command_card') or {}
        current = card.get('result') or {}
        mode = current.get('mode') if card.get('fresh') and current.get('status') == 'observed' else None
        target = feedback.get('target')
        ticket = ((feedback.get('selection') or {}).get('result') or {}).get('selection')
        if (mode not in ('placing', 'targeting') or mode != feedback.get('mode')
                or not isinstance(target, dict) or not isinstance(ticket, dict)
                or any(target.get(k) != ticket.get(k) for k in ('pid', 'process_creation', 'epoch', 'generation', 'count'))
                or not self._can_refresh_action()
                or self.runtime.api._client.peek().get('target_serial') != target.get('target_generation')):
            feedback['target'] = None
        feedback['mode'] = mode
        result['view_refresh'] = self._refresh_current_view(control_tick=state.get('observed_tick_ms'))
        return feedback

    def _new_wait_events(self, rows):
        # Journal.append rejects gaps/backfill. EventLog.read projects its
        # ascending pages in order, possibly omitting invisible raw rows.
        # Advance only through returned rows, never head().last_sequence
        # (which can be pages ahead) or the opaque automatic delivery cursor.
        scope = (self.runtime.run_ref, getattr(self.runtime.api, '_epoch', None))
        if getattr(self, '_wait_event_scope', None) != scope:
            self._wait_event_scope = scope
            self._wait_event_through = None
            self._wait_event_sequences = set()
        # Injected event providers need not have the journal's ordering
        # guarantee. Preserve individual identities for those streams.
        ordered = type(self.runtime.events) is EventLog
        fresh = []
        for row in rows:
            sequence = row.get('sequence') if isinstance(row, dict) else None
            if type(sequence) is int:
                if ((self._wait_event_through is not None and sequence <= self._wait_event_through)
                        or sequence in self._wait_event_sequences):
                    continue
                if ordered:
                    self._wait_event_through = sequence
                else:
                    self._wait_event_sequences.add(sequence)
            fresh.append(row)
        return fresh

    def _execute_wait_until(self, request):
        spec, invalid_reason = self._validate_wait_until(request)
        if invalid_reason is not None:
            return {'status': 'rejected', 'reason': invalid_reason, 'command_sent': False, 'automatic_retry': False}
        started = time.perf_counter()
        deadline = started + spec['timeout_ms'] / 1000.0
        poll_interval = getattr(self, '_wait_poll_interval_seconds', 0.20)
        event_source = 'events:' + self.runtime.run_ref
        wait_cursor = self.outbox.cursor(event_source)
        last_resources = None
        last_state = None
        seen_events = []
        threat_kinds = AutomaticInformation.DISCRETE_THREAT_EVENTS
        while True:
            if self._is_quiescing():
                return self._wait_interrupted('host_session_quiescing', started,
                                              last_resources, last_state, seen_events)
            # Drain queued readonly controls before any native poll. This
            # preserves priority-control order when, for example, an observe is
            # ahead of a freeze while a wake threshold is already satisfied.
            stop_reason = self._drain_readonly_controls(deadline=deadline)
            if stop_reason:
                return self._wait_interrupted(stop_reason, started,
                                              last_resources, last_state, seen_events)
            interrupt_reason = self._wait_state_reason() or self._take_action_interrupt(request)
            if interrupt_reason:
                return self._wait_interrupted(interrupt_reason, started,
                                              last_resources, last_state, seen_events)
            api = self.runtime.api
            if self._armed and self.automatic is not None:
                self.automatic.flush_learning()
            state = api.control_state()
            if not isinstance(state, dict):
                state = {}
            status = state.get('status')
            if status == 'outcome_unknown':
                self.runtime.failed = True
                return {'status': 'outcome_unknown', 'reason': 'wait_control_state_unknown',
                        'elapsed_ms': int((time.perf_counter() - started) * 1000),
                        'command_sent': False, 'automatic_retry': False}
            # A busy mailbox is transient collector mutex contention, not proof
            # that control moved away from the player. Keep the last confirmed
            # state (or None) and retry after the normal poll delay instead of
            # manufacturing a control_changed interrupt.
            busy = status == 'rejected' and state.get('reason') == 'busy'
            if not busy:
                last_state = state
                if state.get('control') != 'player':
                    return {'status': 'interrupted', 'triggered_by': 'control_changed', 'reason': 'control_changed',
                            'elapsed_ms': int((time.perf_counter() - started) * 1000),
                            'resources': last_resources, 'state': last_state, 'events': seen_events,
                            'command_sent': False, 'automatic_retry': False}
            if not busy:
                self._poll_attack_locations()
            if not busy and callable(getattr(api, 'resources', None)):
                res = api.resources()
                if isinstance(res, dict) and res.get('status') == 'observed':
                    last_resources = res
                    if self.automatic is not None:
                        self.automatic._cache_feedback('resources', res)
                    if spec['minerals_at_least'] is not None and res.get('minerals', -1) >= spec['minerals_at_least']:
                        return {'status': 'woken', 'triggered_by': 'minerals_at_least',
                                'elapsed_ms': int((time.perf_counter() - started) * 1000),
                                'resources': last_resources, 'state': last_state, 'events': seen_events,
                                'command_sent': False, 'automatic_retry': False}
                    if spec['gas_at_least'] is not None and res.get('gas', -1) >= spec['gas_at_least']:
                        return {'status': 'woken', 'triggered_by': 'gas_at_least',
                                'elapsed_ms': int((time.perf_counter() - started) * 1000),
                                'resources': last_resources, 'state': last_state, 'events': seen_events,
                                'command_sent': False, 'automatic_retry': False}
                    if spec['supply_available_at_least'] is not None:
                        supply = res.get('supply') or []
                        if any(isinstance(row, dict) and row.get('available', -1) >= spec['supply_available_at_least'] for row in supply):
                            return {'status': 'woken', 'triggered_by': 'supply_available_at_least',
                                    'elapsed_ms': int((time.perf_counter() - started) * 1000),
                                    'resources': last_resources, 'state': last_state, 'events': seen_events,
                                    'command_sent': False, 'automatic_retry': False}
            if not busy and getattr(self.runtime, 'events', None) is not None:
                page = AutomaticInformation.event_page(self.runtime.events.read(limit=64, cursor=wait_cursor))
                previous_cursor = wait_cursor
                if page.get('next_cursor') is not None:
                    wait_cursor = page['next_cursor']
                new_events = self._new_wait_events(page.get('events') or [])
                if new_events:
                    # The private wait cursor may wake before the normal event
                    # page is published. Update levels without moving that cursor.
                    if any(isinstance(ev, dict) and ev.get('kind') == 'upgrade_completed'
                           for ev in new_events):
                        refresh = getattr(api, 'refresh_own_grades', None)
                        if callable(refresh) and not self._is_quiescing() and not self._wait_state_reason():
                            refresh()
                    if any(AutomaticInformation.has_attack_location(row) for row in new_events):
                        self._poll_attack_locations()
                    seen_events.extend(new_events)
                    matches = [ev for ev in new_events if isinstance(ev, dict) and (
                        ev.get('kind') in spec['event_kinds'] or
                        (spec['wake_on_threat'] and ev.get('kind') in threat_kinds))]
                    if matches:
                        reason = (self._drain_readonly_controls(deadline=deadline) or
                                  self._wait_state_reason() or self._take_action_interrupt(request))
                        if reason:
                            return self._wait_interrupted(reason, started, last_resources, last_state, seen_events)
                        threat = spec['wake_on_threat'] and any(ev.get('kind') in threat_kinds for ev in matches)
                        result = {'status': 'woken', 'triggered_by': 'threat_event' if threat else 'event_kind',
                                  'resources': last_resources, 'state': last_state, 'events': seen_events,
                                  'command_sent': False, 'automatic_retry': False}
                        visible = [ev for ev in matches if ev.get('offscreen') is not True and
                                   (ev['kind'] == 'enemy_in_view' or (ev['kind'] == 'own_under_attack' and
                                    (ev.get('feedback') == 'visible_weapon_impact' or ev.get('offscreen') is False)))]
                        if visible:
                            result['view_refresh'] = self._refresh_current_view(visible)
                        result['elapsed_ms'] = int((time.perf_counter() - started) * 1000)
                        return result
                if page.get('has_more') and wait_cursor != previous_cursor and time.perf_counter() < deadline:
                    continue
            now = time.perf_counter()
            if now >= deadline:
                return {'status': 'timeout', 'triggered_by': 'timeout',
                        'elapsed_ms': int((now - started) * 1000),
                        'resources': last_resources, 'state': last_state, 'events': seen_events,
                        'command_sent': False, 'automatic_retry': False}
            sleep_until = min(deadline, now + poll_interval)
            while True:
                if self._is_quiescing() or self._has_priority_input():
                    break
                reason = self._take_action_interrupt(request)
                if reason:
                    return self._wait_interrupted(reason, started, last_resources, last_state, seen_events)
                rem = sleep_until - time.perf_counter()
                if rem <= 0:
                    break
                time.sleep(min(0.05, rem))

    def _request_with_phases(self, request, phases):
        require(self.runtime is not None, 'session not started')
        op = request.get('op') if isinstance(request,dict) else None
        if self._is_quiescing():
            result={'status':'unavailable','reason':'host_session_quiescing','command_sent':False,'automatic_retry':False}
            self._emit({'type':'response','id':request.get('id') if isinstance(request,dict) else None,'result':result})
            self._emit({'type':'delivery_complete','id':request.get('id') if isinstance(request,dict) else None})
            return result
        try:
            request=decode_request(request)
        except (ValueError, TypeError):
            result={'status':'rejected','reason':'invalid_public_arguments','command_sent':False,'automatic_retry':False}
            self._emit({'type':'response','id':request.get('id') if isinstance(request,dict) else None,'result':result})
            self._emit({'type':'delivery_complete','id':request.get('id') if isinstance(request,dict) else None})
            return result
        if op=='reference_read':
            phases['reference_started']=time.perf_counter_ns()
            result=self.reference_read(request.get('args',{})) if not set(request)-{'op','args','id'} else {'status':'rejected','reason':'invalid_reference_arguments'}
            phases['reference_finished']=time.perf_counter_ns()
            phases['response_emit_started']=time.perf_counter_ns()
            self._emit({'type':'response','id':request.get('id'),'result':result})
            phases['response_emit_finished']=time.perf_counter_ns()
            self._emit({'type':'delivery_complete','id':request.get('id')})
            phases['delivery_complete_emitted']=time.perf_counter_ns()
            return result
        if op in ('client_learning_catalog','client_learning_detail'):
            # Private host/GUI learning reads stay outside INFORMATION_OPS and
            # scapi_reference: they never become an agent schema or notice.
            if set(request)-{'op','args','id'}:
                result={'status':'rejected','reason':'invalid_client_learning_arguments'}
            elif op=='client_learning_catalog':
                result=self.client_learning_catalog(request.get('args',{}))
            else:
                result=self.client_learning_detail(request.get('args'))
            self._emit({'type':'response','id':request.get('id'),'result':result})
            self._emit({'type':'delivery_complete','id':request.get('id')})
            return result
        if op=='role_experience':
            result=(self.role_experience(request.get('args')) if not set(request)-{'op','args','id'} else
                    {'status':'rejected','reason':'invalid_role_experience_arguments',
                     'automatic_retry':False,'command_sent':False})
            self._emit({'type':'response','id':request.get('id'),'result':result})
            self._emit({'type':'delivery_complete','id':request.get('id')})
            return result
        feedback_request, feedback_result = request, None
        attach_urgent = False
        if getattr(self,'_readonly_wait',None) is not None and op!='finish':
            result={'status':'unavailable','reason':'readonly_probe_pending','command_sent':False,'automatic_retry':False}
        elif getattr(getattr(self,'role_protection_guard',None),'blocked',False) and op!='finish':
            result={'status':'rejected','reason':'role_protection_active','command_sent':False,'automatic_retry':False}
        elif self._protection_blocked() and op!='finish':
            result={'status':'rejected','reason':'context_protection_active','command_sent':False,'automatic_retry':False}
        elif self._handoff_blocked() and op!='finish':
            result={'status':'rejected','reason':'handoff_protection_active','command_sent':False,'automatic_retry':False}
        elif op == 'finish' and not self._has_action_purpose(request.get('purpose')):
            result = {'status':'rejected','reason':'finish_purpose_required','command_sent':False,'automatic_retry':False}
        elif op in INFORMATION_OPS:
            result = {'status':'rejected','reason':'information_is_automatic','automatic_retry':False}
        elif op not in ('finish','resume_session') and not self._ready_emitted:
            result = {'status':'unavailable','reason':'information_delivery_pending','automatic_retry':False}
        elif (op not in ('finish','resume_session') and not op.startswith('experience_')
                and self.runtime.api is not None and (foreground_reason:=self._foreground_wait_reason())):
            result={'status':'unavailable','reason':foreground_reason,'command_sent':False,'automatic_retry':False}
        elif op == 'resume_session':
            require(not set(request) - {'op','args','id'} and isinstance(request.get('args',{}),dict), 'invalid resume request')
            try:
                result = self._resume(request.get('args',{}))
            except ResumeRejected:
                self._private({'resume_rejected':traceback.format_exc()})
                result = {'status':'unavailable','reason':'verified_resume_receipt_required','automatic_retry':False}
        elif op == 'action_chain':
            attach_urgent = True
            phases['handle_started']=time.perf_counter_ns()
            result, feedback_request, feedback_result = self._execute_action_chain(request, phases)
            phases['handle_finished']=time.perf_counter_ns()
            if self.automatic is not None and callable(getattr(self.automatic, 'mark_action_completed', None)):
                self.automatic.mark_action_completed()
        elif op == 'wait_until':
            phases['handle_started']=time.perf_counter_ns()
            result = self._execute_wait_until(request)
            phases['handle_finished']=time.perf_counter_ns()
            if self.automatic is not None and callable(getattr(self.automatic, 'mark_action_completed', None)):
                self.automatic.mark_action_completed()
        else:
            attach_urgent = op not in ('finish', 'resume_session')
            resolved_button_card = None
            button_resolution_error = None
            if op == 'activate_button':
                request, button_resolution_error, resolved_button_card = (
                    self._resolve_standalone_activate_button(request))
            if button_resolution_error is not None:
                self._record_resolution_diagnostic(
                    request_id=request.get('id') if isinstance(request, dict) else None,
                    op=op, args=request.get('args') if isinstance(request, dict) else None,
                    purpose=request.get('purpose') if isinstance(request, dict) else None,
                    reason=button_resolution_error.get('reason'),
                    status=button_resolution_error.get('status') or 'rejected')
                result = button_resolution_error
                phases['handle_started'] = phases['handle_finished'] = time.perf_counter_ns()
            else:
                if op != 'finish' and self._armed:
                    phases['learning_started']=time.perf_counter_ns()
                    self.automatic.flush_learning()
                    phases['learning_finished']=time.perf_counter_ns()
                    flush_partial=getattr(self.automatic,'flush_partial',None)
                    phases['partial_started']=time.perf_counter_ns()
                    if callable(flush_partial):
                        flush_partial(before_action=True)
                    phases['partial_finished']=time.perf_counter_ns()
                    phases['preview_started']=time.perf_counter_ns()
                    preview=self.automatic.preview_command(request)
                    phases['preview_finished']=time.perf_counter_ns()
                    if isinstance(preview,dict) and preview.get('status')=='outcome_unknown':
                        # An unknown native preview is not permission to publish a
                        # later game command into the same uncertain mailbox.
                        self.runtime.failed=True
                        raise RuntimeError('placement preview outcome unknown; no command issued or retried')
                audit_client = getattr(self.runtime.api,'_client',None) if self.runtime.api is not None else None
                try:
                    if audit_client is not None:
                        audit_client._completed_action = None
                        audit_client._audit_public_request_id = request.get('id') if isinstance(request,dict) else None
                        audit_client._audit_public_op = op
                    phases['handle_started']=time.perf_counter_ns()
                    result = ({'status':'unavailable','reason':'host_session_quiescing','command_sent':False,'automatic_retry':False}
                              if self._is_quiescing() else self.runtime.handle(request))
                finally:
                    phases['handle_finished']=time.perf_counter_ns()
                    # Capture the original client: finish/menu dispatch may clear
                    # runtime.api. Preview and feedback reads stay outside this tag.
                    if audit_client is not None:
                        for name in ('_audit_public_request_id','_audit_public_op'):
                            if hasattr(audit_client,name):
                                delattr(audit_client,name)
                if op == 'activate_button':
                    result = self._attach_available_button_feedback(
                        result, resolved_button_card, chain=False)
                if self.automatic is not None:
                    self.automatic.remember_authoring(result)
                    self.automatic.remember_target(result)
                    if callable(getattr(self.automatic, 'mark_action_completed', None)):
                        self.automatic.mark_action_completed()
        if result.get('status') == 'host_action_required':
            self._host_request(result)
        if self.runtime.finished:
            if self.runtime.api is not None:
                self.automatic.flush_learning()
            self.runtime.suspend()
            self._armed = False
            result = {'status':'finished','actions_disarmed':True,'automatic_retry':False}
        if self.runtime.failed and self.runtime.api is not None:
            self.runtime.suspend()
        if attach_urgent and not self.runtime.finished and isinstance(result, dict):
            # Located damage is delivered once through the shared event stream.
            # Legacy urgent hints remain available directly on this action.
            if op != 'action_chain' or result.get('status') in ('completed', 'partial'):
                urgent = self._peek_urgent_events()
                if urgent:
                    result = dict(result, urgent_events=urgent)
        feedback_started = time.perf_counter()
        phases['feedback_started']=time.perf_counter_ns()
        chain_selected = (op == 'action_chain' and isinstance(result, dict) and any(
            isinstance(step, dict) and (step.get('op') in ('select_at','select_box','select_same_type','select_group')
                                       or (step.get('op')=='activate_button' and (step.get('result') or {}).get('selection')))
            for step in (result.get('steps') or ())))
        feedback_fn = getattr(self.automatic, 'action_feedback', None) if self.automatic is not None else None
        if op in ('action_chain','wait_until') and result.get('reason') == 'operator_interrupt':
            try:
                feedback = self._interrupt_feedback(request, result)
            except Exception as error:
                reason = self._refresh_failure(error)
                result['view_refresh'] = {'status': 'not_ready', 'reason': reason}
                feedback = {'schema': 'scapi.action-feedback.v1', 'status': 'unavailable',
                            'reason': reason, 'non_atomic': True}
        elif (result.get('reason') in ('context_protection_active','role_protection_active','handoff_protection_active',
                                     'host_session_quiescing','readonly_probe_pending','game_window_background')
                or result.get('interrupted_by') is not None
                or (op == 'wait_until' and (result.get('status') == 'interrupted' or
                    self._has_priority_input() or self._is_quiescing() or
                    getattr(self, '_observation_fault', None) or getattr(self, '_readonly_wait', None)))
                or str(result.get('reason','')).startswith('game_window_verification_failed:')):
            feedback = {'schema':'scapi.action-feedback.v1','status':'unavailable',
                        'reason':result.get('reason'),'non_atomic':True}
        elif callable(feedback_fn):
            fb_res = feedback_result if feedback_result is not None else result
            if chain_selected and AutomaticInformation._accepts_keyword(feedback_fn, 'enrich_selection'):
                feedback = feedback_fn(feedback_request, fb_res, enrich_selection=True)
            else:
                feedback = feedback_fn(feedback_request, fb_res)
        else:
            feedback = {'schema':'scapi.action-feedback.v1','status':'unavailable','reason':'not_sampled','non_atomic':True}
        refresh = result.get('view_refresh')
        if isinstance(refresh, dict) and isinstance(feedback, dict) and refresh.get('status') == 'fresh':
            units = self.automatic.feedback_cache.get('observe_view')
            if units and units.get('result', {}).get('observed_tick_ms') == refresh['observed_tick_ms']:
                feedback['units'] = dict(units, fresh=True)
        phases['feedback_finished']=time.perf_counter_ns()
        self._timing({'at_utc':datetime.now(timezone.utc).isoformat(),
                       'action_feedback_elapsed_ms':(time.perf_counter()-feedback_started)*1000,
                       'op':op,'id':request.get('id') if isinstance(request,dict) else None})
        if (attach_urgent and isinstance(feedback_request, dict)
                and result.get('status') in self._CHAIN_SUCCESS_STATUSES | {'completed'}
                and getattr(self.automatic, 'schedule', None) is not None):
            # The caller has a known result. The normal receipt lane is still
            # independent even if the new frame has not reached the model.
            phases['tail_observation_started']=time.perf_counter_ns()
            sample = self._opportunistic_observation(
                feedback_request.get('id'), self.ACTION_INTERVAL_MS/1000.0, tail=True)
            if sample and sample.get('after_action') and isinstance(feedback,dict):
                units = self.automatic.feedback_cache.get('observe_view')
                if units and units.get('result',{}).get('observed_tick_ms')==sample['observed_tick_ms']:
                    feedback['units'] = dict(units, fresh=True)
            phases['tail_observation_finished']=time.perf_counter_ns()
        phases['response_emit_started']=time.perf_counter_ns()
        self._emit({'type':'response','id':request.get('id') if isinstance(request,dict) else None,
                    'result':result,'feedback':feedback})
        phases['response_emit_finished']=time.perf_counter_ns()
        if result.get('status') != 'outcome_unknown':
            # This marker closes the known action result, not a background
            # world scan. The main worker's normal pump still owns automatic
            # information/Tips; learning persistence above precedes commands.
            self._emit({'type':'delivery_complete','id':request.get('id') if isinstance(request,dict) else None})
            phases['delivery_complete_emitted']=time.perf_counter_ns()
        if getattr(self, '_observation_fault', None) is not None:
            raise RuntimeError('observation handoff failed after known command result; no automatic retry')
        if self.runtime.failed:
            raise RuntimeError('runtime failed; automatic retry prohibited')
        return result

    def _preserve_completed_on_close(self):
        """Persist lawful completed learning before native ACK; no model receipt forged."""
        projector=self.automatic or AutomaticInformation(self.runtime,self.outbox,None)
        def preserve_notices(records):
            self.outbox.enqueue({'type':'information','schema':'scapi.automatic-information.v1',
                'run_ref':self.runtime.run_ref,'records':records},
                {'public_results':[{'op':r['source'],'result':r['result']} for r in records]})
        projector.flush_reference_notices(publish=preserve_notices)
        while True:
            drained=self.runtime.api.drain_observations()
            require(drained.get('status')=='ok','completed learning persistence failed on close')
            if drained.get('observations'):
                records=[]
                for item in drained['observations']:
                    projector._record(records,item.get('kind','learned_observation'),item,append=True)
                identities=[item['observation_id'] for item in drained['observations'] if 'observation_id' in item]
                require(not drained.get('receipts') or len(identities)==len(drained['receipts']),
                        'stable completed-observation identity missing on close')
                self.outbox.enqueue({'type':'information','schema':'scapi.automatic-information.v1',
                    'run_ref':self.runtime.run_ref,'records':records},
                    {'public_results':[{'op':r['source'],'result':r['result']} for r in records]},
                    handoff_receipts=identities)
            receipts=drained.get('receipts',[])
            if receipts:
                require(self.runtime.api.ack_observations(receipts).get('status')=='ok',
                        'completed learning handoff failed on close')
            if drained.get('pending',0)<=len(receipts):return 0
            require(bool(receipts),'completed learning close drain made no progress')

    def _native_cleanup_binding(self):
        """Exact current binding used by cleanup and its process-exit fallback."""
        cfg=self.config.get('native_cleanup')
        require(isinstance(cfg,dict),'independent_native_cleanup_verifier_unavailable')
        return dict(self.current_session,run_id=cfg['run_id'],
            candidate=str(self.runtime.api._client.dll_path),
            capture_generation=self._arming_capture['capture_generation'])

    def _process_exit_cleanup(self,binding):
        """Verified native receipt after exact game exit and owned collector exit.

        Unknown probes, access denial or an unconfirmed collector exit return
        None so the caller preserves its original fail-closed error.
        """
        from player_session_native import (bound_process_exited,
            process_exited_cleanup_report,wait_collector_exit)
        process_exit=bound_process_exited(binding['pid'],binding['process_creation'])
        if process_exit.get('exited') is not True:return None
        cfg=self.config.get('native_cleanup')
        stop_value=(cfg.get('collector_stop_file') if isinstance(cfg,dict) else None)
        stop=absolute(stop_value or self.episode/'collector.stop','collector stop file')
        if stop!=(self.episode/'collector.stop').resolve():
            raise ValueError('collector stop file not current episode')
        if not stop.exists():
            try:write_new(stop,{'run_id':binding.get('run_id'),'binding':binding,
                'reason':'bound_process_exited','automatic_retry':False})
            except FileExistsError:pass
        try:collector_exit=wait_collector_exit(self.evidence)
        except Exception:return None
        if not isinstance(collector_exit,dict) or collector_exit.get('exited') is not True:
            return None
        report=process_exited_cleanup_report(self.evidence,binding,process_exit,collector_exit)
        return None if report is None else report['native_cleanup']

    def _cleanup_owned_native(self):
        """One bound episode, one detach attempt; preserve unknown results explicitly."""
        from tools.session_native_cleanup import NativeCleanupAttempt,validate_original_snapshot,validate_quiescence
        from player_session_native import process_probe_failed
        cfg=self.config.get('native_cleanup')
        require(isinstance(cfg,dict),'independent_native_cleanup_verifier_unavailable')
        api=self.runtime.api;client=api._client
        expected=self.current_session
        binding=self._native_cleanup_binding()
        snapshot=absolute(cfg['original_snapshot'],'original snapshot')
        require(snapshot.is_relative_to(self.evidence),'original snapshot outside current evidence')
        original=read_json(snapshot);validate_original_snapshot(binding,original)
        # This worker is the unique action owner; close admission was frozen
        # before entry. Disarm before waiting on any durable resource drain.
        stop=absolute(cfg['collector_stop_file'],'collector stop file')
        require(stop==self.episode/'collector.stop','collector stop file not current episode')
        try:
            return self._cleanup_owned_native_attempt(binding,original,api,client,stop)
        except Exception as error:
            # A vanished bound process makes every image/memory probe fail. Only
            # after exact process identity AND collector exit is cleanup verified.
            if not process_probe_failed(error):raise
            native=self._process_exit_cleanup(binding)
            if native is None:raise
            return native

    def _cleanup_owned_native_attempt(self,binding,original,api,client,stop):
        from tools.session_native_cleanup import NativeCleanupAttempt,validate_quiescence
        from player_session_native import process_probe_failed
        try:
            client.arm(False);self._armed=False
        finally:
            # Even an unknown in-flight read must not strand the collector.
            # This marker requests shutdown; it is never a quiescence receipt.
            if not stop.exists():write_new(stop,{'run_id':binding['run_id'],'binding':binding})
        deadline=time.monotonic()+6.0
        while True:
            collector=read_json(self.episode/'collector-status.json')
            if collector.get('running') is False:break
            require(time.monotonic()<deadline,'collector_stop_unconfirmed')
            time.sleep(.025)
        quiet={'binding':binding,'actions_frozen':True,'inflight_actions':0,'collector':collector}
        validate_quiescence(binding,quiet)
        from player_session_native import wait_collector_exit
        collector_exit=wait_collector_exit(self.evidence)
        # Stop/drain the building worker BEFORE the cleanup attempt owns the
        # outer recursive mailbox lease; its ACK runs on a different thread.
        api._building_source.stop()
        building=api._building_memory.close()
        require(building.get('closed') is True and building.get('flushed') is True,
                'building_memory_not_closed_and_flushed')
        api._building_memory=None
        drain_failures=[]
        def preserve_completed(stage):
            try:
                return self._preserve_completed_on_close()
            except Exception as error:
                # Preserve the detach receipt and run the full native verification
                # even if persistence failed. An unacked panel still blocks cleanup.
                drain_failures.append({'stage':stage,
                    'reason':str(error),'error_type':type(error).__name__})
                try:self._private({'native_cleanup_drain_failed':drain_failures[-1],
                    'automatic_retry':False})
                except Exception:pass
                return None

        cleanup_client = _EpisodeCleanupClient(
            client, binding, lambda: preserve_completed('detached_panel_drain'))
        def drain_after_stop(owned,scope):
            require(owned is cleanup_client and scope==binding,'cleanup callback binding changed')
            pending=preserve_completed('completed_learning_drain')
            if pending is None:
                return {'binding':binding,'building_worker_closed':True,
                        'building_flushed':True,'completed_delivery_pending':0,
                        'completed_delivery_pending_unknown':True}
            return {'binding':binding,'building_worker_closed':True,'building_flushed':True,
                    'completed_delivery_pending':pending}
        if self._native_cleanup_attempt is None:
            self._native_cleanup_attempt=NativeCleanupAttempt(binding=binding,original=original)
        result=self._native_cleanup_attempt.execute(cleanup_client,quiescence=quiet,drain_after_stop=drain_after_stop)
        if process_probe_failed(result.get('reason') or ''):
            native=self._process_exit_cleanup(binding)
            if native is not None:return native
        result['collector_exit']=collector_exit
        if drain_failures:
            result['persistence_errors']=drain_failures
        return result

    def close(self):
        if self.closed:return
        # Stop/close never sends an extra Menu input. Relinquish ownership only;
        # the existing cleanup contract withdraws hooks/DLL without a blind toggle.
        self._clear_handoff_pause('session_close')
        event=getattr(self,'_quiescing',None)
        if event is not None:event.set()
        report={'status':'cleanup_unconfirmed','reason':'independent_native_cleanup_verifier_unavailable',
                'native_cleanup_verified':False,'gameplay_allowed':False,'automatic_retry':False}
        runtime=getattr(self,'runtime',None)
        if runtime is not None:
            report.update(run_ref=runtime.run_ref,session=self.current_session)
        warnings=[]
        report['persistence_status']='ok'
        report['persistence_warnings']=warnings

        def warn(stage,error):
            if isinstance(error,str):
                detail=error;payload={'reason':error}
            else:
                detail=type(error).__name__+':'+str(error)
                payload={'reason':str(error),'error_type':type(error).__name__}
            warnings.append(stage+':'+detail)
            report['persistence_status']='failed'
            report['persistence_warnings']=list(warnings)
            try:self._private({stage:payload,'automatic_retry':False})
            except Exception:pass

        def native_verified():
            return report.get('native_cleanup_verified') is True

        def recover_process_exit(error,stage):
            from player_session_native import process_probe_failed
            if not process_probe_failed(error):return None
            try:return self._process_exit_cleanup(self._native_cleanup_binding())
            except Exception as recovery_error:
                try:self._private({'process_exit_cleanup_recovery_error':{
                    'stage':stage,'reason':str(recovery_error),
                    'error_type':type(recovery_error).__name__}})
                except Exception:pass
                return None

        try:
            if runtime is not None and getattr(runtime,'api',None) is not None:
                # Partial persistence is its own isolated step: a broken DB
                # flush must never skip native hook/DLL withdrawal below.
                partial=getattr(getattr(self,'automatic',None),'flush_partial',None)
                if callable(partial):
                    try:partial()
                    except Exception as error:warn('partial_flush_failed',error)
                config=getattr(self,'config',None)
                native_cleanup=config.get('native_cleanup') if isinstance(config,dict) else None
                if native_cleanup:
                    try:
                        native=self._cleanup_owned_native()
                        report.update(native_cleanup=native,
                            native_cleanup_verified=native.get('fully_withdrawn') is True)
                        for failure in (native.get('persistence_errors') or ()):
                            warn('native_cleanup_drain_failed',
                                 str(failure.get('error_type','Error'))+':'
                                 +str(failure.get('reason','')))
                        report['status']='cleaned' if report['native_cleanup_verified'] else 'cleanup_unconfirmed'
                        report['reason']=None if report['native_cleanup_verified'] else native.get('reason',native.get('status'))
                        if report['native_cleanup_verified']:report.pop('error_type',None)
                    except Exception as error:
                        recovered=recover_process_exit(error,'cleanup')
                        if recovered is not None:
                            report.update(native_cleanup=recovered,native_cleanup_verified=True,
                                status='cleaned',reason=None)
                            report.pop('error_type',None)
                            try:self._private({'native_cleanup_recovered_after_process_exit':True,
                                'original_error':str(error),'automatic_retry':False})
                            except Exception:pass
                        else:
                            report.update(reason=str(error),error_type=type(error).__name__)
                else:
                    try:self._preserve_completed_on_close()
                    except Exception as error:warn('completed_persistence_failed',error)
            # Persistence is committed/closed only after native withdrawal was
            # attempted, but its failures never replace verified native proof.
            if runtime is not None:
                try:runtime.suspend()
                except Exception as error:
                    secondary='runtime_close_failed:'+str(error)
                    if native_verified():
                        warn('runtime_suspend_failed',error)
                        # Preserve the historical private receipt shape: a
                        # bound process that is already gone still explains the
                        # persistence-close error without weakening proof.
                        from player_session_native import process_probe_failed
                        native=report.get('native_cleanup')
                        process_exited=bool(isinstance(native,dict)
                            and native.get('process_already_exited') is True
                            and process_probe_failed(error))
                        if process_exited:
                            try:self._private({'runtime_close_failed':secondary,
                                'process_already_exited':True,
                                'native_cleanup_verified':True,
                                'automatic_retry':False})
                            except Exception:pass
                    else:
                        recovered=recover_process_exit(error,'runtime_suspend')
                        if recovered is not None:
                            report.update(native_cleanup=recovered,native_cleanup_verified=True,
                                status='cleaned',reason=None)
                            report.pop('error_type',None)
                        else:
                            if report.get('reason') not in (None,'independent_native_cleanup_verifier_unavailable'):
                                report.setdefault('secondary_errors',[]).append(secondary)
                            else:report['reason']=secondary
                            report.update(status='cleanup_unconfirmed',native_cleanup_verified=False)
                try:
                    runtime_close=getattr(runtime,'close',None)
                    if callable(runtime_close):runtime_close()
                except Exception as error:
                    if native_verified():
                        warn('runtime_close_failed',error)
                    else:
                        secondary='runtime_persistence_close_failed:'+str(error)
                        recovered=recover_process_exit(error,'runtime_close')
                        if recovered is not None:
                            report.update(native_cleanup=recovered,native_cleanup_verified=True,
                                status='cleaned',reason=None)
                            report.pop('error_type',None)
                        elif report.get('reason') not in (None,'independent_native_cleanup_verifier_unavailable'):
                            report.setdefault('secondary_errors',[]).append(secondary)
                        else:report['reason']=secondary
        finally:
            self._native_cleanup_report=report
            try:self._private({'native_cleanup_result':report})
            except Exception:pass
            lifecycle=getattr(self,'lifecycle',None)
            try:
                close_lifecycle=getattr(lifecycle,'close',None)
                if callable(close_lifecycle):close_lifecycle()
            except Exception as error:
                warn('lifecycle_close_failed',error)
            log=getattr(self,'log',None)
            try:
                close_log=getattr(log,'close',None)
                if callable(close_log):close_log()
            except Exception as error:
                warn('log_close_failed',error)
            self.closed=True
            try:
                invocation=getattr(self,'invocation',None)
                if invocation is not None:write_new(invocation/'native-cleanup.json',report)
            except FileExistsError:pass
            except Exception:pass
            # The on-disk original keeps native integers for Python binding
            # validation; only the JSON wire keeps every nested FILETIME as an
            # exact decimal string (NM-01).
            wire=exact_process_creation_payload(report)
            try:self._emit({'type':'native_cleanup_result','result':wire})
            except Exception:pass


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--episode', required=True)
    parser.add_argument('--require-handoff',action='store_true')
    args = parser.parse_args(argv)
    session = None
    try:
        session = PlayerSession(args.config,args.episode,require_handoff=args.require_handoff)
        session.start()
        # Reading stdin may block; the reader owns no API/storage objects.
        # Lean permits one outstanding ordinary request and one durable delivery.
        # Priority controls remain independent. Main owns all API/SQLite calls.
        incoming = queue.PriorityQueue()
        session._incoming_queue = incoming
        eof = object()
        threading.Thread(target=read_player_input,args=(sys.stdin,incoming,eof,session._quiescing),
                         name='scapi-stdin-only',daemon=True).start()
        while True:
            try:
                _,_,line = incoming.get(timeout=session.input_wait_seconds())
            except queue.Empty:
                session.pump(cooperative=True)
                continue
            if line is eof:
                break
            if line == ('input_failed',):
                session._emit({'type':'error','result':{'status':'unavailable','reason':'player_input_failed',
                                                       'automatic_retry':False}})
                break
            if session._is_quiescing():
                break  # Finally persists/disarms; queued commands never resume Menu.
            received_ns,line=line
            dequeued_ns=time.perf_counter_ns()
            try:
                value = json.loads(line)
            except ValueError:
                session._emit({'type':'response','id':None,'result':{'status':'rejected','reason':'invalid_json','automatic_retry':False}})
                continue
            if isinstance(value,dict) and value.get('type') == 'host_control':
                session.host_control(value)
            elif isinstance(value,dict) and value.get('type') == 'role_protection_control':
                session.role_protection_control(value)
            elif isinstance(value,dict) and value.get('type') == 'session_control':
                session.session_control(value)
            elif isinstance(value,dict) and value.get('type') == 'delivery_ack':
                session.delivery_ack(value)
            elif isinstance(value,dict) and value.get('type') == 'interrupt_action':
                session._answer_interrupt(value)
            else:
                session.request(value,input_received_ns=received_ns,dequeued_ns=dequeued_ns)
            if session.closed:break
            if session.runtime.finished and not session.outbox.has_pending():
                break
            if incoming.empty():
                session.pump(cooperative=True)
        return 0
    except BaseException:
        if session is not None:
            try:
                session._private({'fatal_error':traceback.format_exc()})
            except BaseException:
                pass  # Evidence failure must never prevent disarming/closing.
            try:
                session.close()
            finally:
                session._emit({'type':'error','result':{'status':'unavailable','reason':'player_session_stopped','automatic_retry':False}})
        else:
            print(json.dumps({'type':'error','result':{'status':'unavailable','reason':'player_session_not_ready','automatic_retry':False}}),flush=True)
        return 1
    finally:
        if session is not None:
            session.close()


if __name__ == '__main__':
    raise SystemExit(main())
