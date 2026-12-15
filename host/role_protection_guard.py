"""Private host role-failure protection, independent of context compaction.

Only the session worker calls the API. Readiness is a trusted supervisor receipt
for repaired roles, never a delivery ACK. Unknown Menu submissions are terminal;
observing a player's menu intervention does not earn permission to resume.
"""
from copy import deepcopy

from compaction_guard import CompactionGuard


class RoleProtectionGuard:
    def __init__(self):
        self.current = None
        self.blocked = False
        self.thread_id = None
        self.run_ref = None
        self.generations = set()
        self.failure_reason = None

    def _result(self, **extra):
        state = self.current or {}
        return {'status':state.get('phase','unprotected'),
                'run_ref':state.get('run_ref'),'generation':state.get('generation'),
                'incident_id':state.get('incident_id'),
                'protection_owned':state.get('owned',False),
                'pause_confirmed':state.get('pause_confirmed',False),
                'ready_confirmed':state.get('ready_confirmed',False),
                'gameplay_allowed':not self.blocked,'automatic_retry':False,**extra}

    def fail(self, reason, **extra):
        self.blocked = True
        self.failure_reason = reason
        if self.current is not None:
            # The last successful read is not a fresh protection guarantee once
            # a channel/input failed. Direct observed fields, if any, are kept
            # separately in the returned diagnostic evidence.
            self.current.update(phase='failed',failure_reason=reason,pause_confirmed=False)
        return self._result(status='failed',reason=reason,**extra)

    @staticmethod
    def _observed(state):
        return {'observed_control':state.get('control'),
                'observed_tick_ms':state.get('observed_tick_ms'),
                'paused':state['paused'],'menu_open':state['menu_open'],
                'pause_released':not state['paused'] and not state['menu_open']}

    def handle(self, request, *, run_ref, api, lifecycle_allowed, input_allowed=None,
               resume_allowed=None):
        fields=('thread_id','run_ref','generation','incident_id')
        if (not isinstance(request,dict)
                or set(request)-{'phase',*fields,'reason','ready'}
                or request.get('phase') not in ('start','ready','observe_pause','fail')
                or any(not isinstance(request.get(key),str) or not request[key].strip() for key in fields)
                or ('reason' in request and (not isinstance(request['reason'],str) or not request['reason'].strip()))):
            return self._result(status='rejected',reason='invalid_role_protection_control')
        if request['run_ref']!=run_ref:
            return self._result(status='rejected',reason='stale_role_protection_run')
        if self.failure_reason is not None:
            return self._result(status='failed',reason=self.failure_reason)
        if self.run_ref is not None and self.run_ref!=run_ref:
            return self.fail('role_protection_run_changed')
        if self.thread_id is not None and self.thread_id!=request['thread_id']:
            return self._result(status='rejected',reason='different_player_thread')
        phase=request['phase']
        same=bool(self.current and all(self.current[key]==request[key] for key in fields))
        if phase!='start' and not same:
            return self._result(status='rejected',reason='stale_role_protection_generation')
        if phase=='start' and not same:
            if (request['generation'] in self.generations or
                    self.current and self.current['phase'] not in ('resumed',)):
                return self._result(status='rejected',reason='role_protection_generation_already_active_or_used')
            if not request.get('reason'):
                return self._result(status='rejected',reason='role_failure_reason_required')
        if phase=='ready' and request.get('ready') is not True:
            return self._result(status='rejected',reason='explicit_repaired_roles_ready_required')
        if phase=='fail':
            return self.fail(request.get('reason','role_protection_failed'))
        if api is None or not lifecycle_allowed:
            return self.fail('game_session_or_lifecycle_unavailable')
        if callable(input_allowed) and not input_allowed():
            return self.fail('host_session_quiescing')
        if phase=='start' and same:
            return self._result()
        if phase=='ready' and self.current['phase'] in ('resumed','preserved_pause'):
            return self._result()  # No duplicate native input or player-menu recovery.
        if phase=='observe_pause' and self.current['phase']=='resumed':
            return self._result(status='rejected',reason='no_active_role_protection')
        self.blocked=True
        try:
            before=CompactionGuard._state(api)
            if callable(input_allowed) and not input_allowed():
                return self.fail('host_session_quiescing')
            if not before['active']:
                return self.fail('game_not_active',**self._observed(before))
            if phase=='start':
                self.thread_id=request['thread_id'];self.run_ref=run_ref
                self.generations.add(request['generation'])
                self.current={key:request[key] for key in fields}
                self.current.update(phase='pausing',owned=False,pause_confirmed=False,
                                    ready_confirmed=False,reason=request['reason'],before=deepcopy(before))
                if not before['paused'] and not before['menu_open']:
                    CompactionGuard._menu(api,'open',input_allowed)
                    after=CompactionGuard._state(api)
                    if callable(input_allowed) and not input_allowed():
                        return self.fail('host_session_quiescing')
                    if not after['active'] or not after['menu_open'] or not after['paused']:
                        return self.fail('native_menu_pause_not_confirmed',**self._observed(after))
                    self.current['owned']=True
                elif before['menu_open'] and not before['paused']:
                    return self.fail('existing_menu_pause_not_confirmed',**self._observed(before))
                self.current.update(phase='protected',pause_confirmed=True)
                return self._result()
            self.current['pause_confirmed']=before['paused']
            observed=self._observed(before)
            if phase=='observe_pause':
                return self._result(**observed,reason=(
                    'protection_pause_released_keep_actions_blocked' if observed['pause_released']
                    else 'role_protection_retained'),
                    player_instruction='Do not control the game during fault recovery; exit to end the task.')
            self.current['ready_confirmed']=True
            if not before['paused']:
                return self.fail('protection_pause_changed_before_ready',**observed)
            if not self.current['owned']:
                self.current['phase']='preserved_pause'
                return self._result(reason='pre_existing_pause_preserved',**observed)
            if not before['menu_open']:
                return self.fail('owned_protection_menu_changed',**observed)
            if callable(resume_allowed) and not resume_allowed():
                return self._result(reason='other_protection_not_ready',**observed)
            self.current['phase']='resuming'
            CompactionGuard._menu(api,'close',input_allowed)
            after=CompactionGuard._state(api)
            if callable(input_allowed) and not input_allowed():
                return self.fail('host_session_quiescing')
            if (not after['active'] or after['menu_open'] or after['paused']
                    or after.get('control')!='player'):
                return self.fail('native_game_resume_not_confirmed',**self._observed(after))
            self.current.update(phase='resumed',owned=False,pause_confirmed=False)
            self.blocked=False
            return self._result(native_resume_confirmed=True,**self._observed(after))
        except Exception as exc:
            return self.fail(str(exc) if isinstance(exc,ValueError) else 'menu_api_call_failed')
