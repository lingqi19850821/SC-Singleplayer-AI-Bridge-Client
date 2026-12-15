"""Host-only context protection; all API calls stay on the session worker.

No direct pause flags, GUI input, command replay, or implicit ready receipt.
An uncertain Menu operation is never repeated by this state machine.
"""
from copy import deepcopy


class CompactionGuard:
    def __init__(self):
        self.current = None
        self.thread_id = None
        self.run_ref = None
        self.blocked = False

    def _result(self, **extra):
        state = self.current or {}
        return {'status':state.get('phase','unprotected'),
                'run_ref':state.get('run_ref'), 'generation':state.get('generation'),
                'protection_owned':state.get('owned',False),
                'pause_confirmed':state.get('pause_confirmed',False),
                'gameplay_allowed':not self.blocked, 'automatic_retry':False, **extra}

    def fail(self, reason):
        self.blocked = True
        if self.current is not None:
            self.current.update(phase='failed',reason=reason)
        return self._result(status='failed',reason=reason)

    @staticmethod
    def _state(api):
        method = getattr(api,'menu_state',None)
        if not callable(method):
            raise ValueError('menu_state_api_unavailable')
        value = method()
        if (not isinstance(value,dict) or value.get('status')!='observed'
                or any(type(value.get(key)) is not bool for key in ('active','paused','menu_open'))):
            error=ValueError('native_menu_state_unconfirmed')
            error.menu_result=deepcopy(value)
            raise error
        return value

    @staticmethod
    def _menu(api, action, input_allowed=None):
        method = getattr(api,'menu_control',None)
        if not callable(method):
            raise ValueError('menu_control_api_unavailable')
        if callable(input_allowed) and not input_allowed():
            raise ValueError('host_session_quiescing')
        value = method(action=action)
        # Applied/enqueued only means submission. The separate state read below
        # is the evidence for pause/resume; unknown submissions are never retried.
        if not isinstance(value,dict) or value.get('status') not in ('applied','enqueued','ok'):
            raise ValueError('menu_'+action+'_not_definitely_submitted')
        return value

    def handle(self, request, *, run_ref, api, lifecycle_allowed, input_allowed=None):
        if (not isinstance(request,dict) or set(request)-{'phase','thread_id','run_ref','generation','item_id','ready'}
                or request.get('phase') not in ('start','complete','ready','observe_pause','fail')
                or any(not isinstance(request.get(key),str) or not request[key]
                       for key in ('thread_id','run_ref','generation','item_id'))):
            return self._result(status='rejected',reason='invalid_compaction_control')
        if request['run_ref']!=run_ref:
            return self._result(status='rejected',reason='stale_compaction_run')
        if self.run_ref is not None and self.run_ref!=run_ref:
            # A load/restart/new attachment invalidates every old readiness and
            # pause ownership claim. It never earns an automatic close input.
            self.current=None;self.blocked=True;self.thread_id=None;self.run_ref=run_ref
        if self.thread_id is not None and self.thread_id!=request['thread_id']:
            return self._result(status='rejected',reason='different_player_thread')
        if self.current and self.current.get('phase')=='failed':
            return self._result(reason=self.current.get('reason'))
        phase=request['phase']
        same=bool(self.current and all(self.current[key]==request[key]
                  for key in ('thread_id','run_ref','generation','item_id')))
        if phase!='start' and not same:
            return self._result(status='rejected',reason='stale_compaction_generation')
        if phase=='fail':
            return self.fail('player_compaction_or_connection_failed')
        # Validate even duplicate/completed readiness before returning a cached
        # resumed result. A stopped/failed session cannot remain gameplay-ready.
        if api is None or not lifecycle_allowed:
            return self.fail('game_session_or_lifecycle_unavailable')
        if callable(input_allowed) and not input_allowed():
            return self.fail('host_session_quiescing')
        if phase=='start' and same:
            return self._result(reason=(self.current or {}).get('reason'))
        if phase=='complete':
            if self.current['phase']=='compacting':self.current['phase']='awaiting_ready'
            return self._result()
        if phase=='observe_pause' and (self.current['phase']!='preserved_pause'
                or self.current.get('ready_confirmed') is not True or self.current.get('owned')):
            return self._result(status='rejected',reason='no_ready_preserved_human_pause')
        if phase=='ready':
            if request.get('ready') is not True:
                return self._result(status='rejected',reason='explicit_agent_ready_required')
            if self.current['phase'] in ('resumed','externally_resumed','preserved_pause'):
                return self._result()  # Duplicate ready never toggles Menu.
            if self.current['phase']!='awaiting_ready':
                return self._result(status='rejected',reason='compaction_not_ready_for_handshake')
        self.blocked=True
        try:
            before=self._state(api)
            if not before['active']:
                return self.fail('game_not_active')
            if phase=='observe_pause':
                if callable(input_allowed) and not input_allowed():
                    return self.fail('host_session_quiescing')
                self.current['pause_confirmed']=before['paused']
                # Human pause ownership is never acquired or closed here. The
                # first explicit readiness remains accepted while the host only
                # observes whether the human has actually returned to play.
                if before.get('control')=='player' and not before['paused'] and not before['menu_open']:
                    self.current.update(phase='externally_resumed',pause_confirmed=False)
                    self.blocked=False
                    return self._result(native_resume_confirmed=True,resume_source='external_pause_release')
                return self._result(reason='pre_existing_pause_preserved' if before['paused'] or before['menu_open']
                    else 'waiting_for_player_control',ready_confirmed=True,observed_control=before.get('control'))
            if phase=='start':
                previous=self.current
                # A second compaction can inherit only this guard's proven open
                # Menu in the same run. Human pause/menu ownership stays human.
                owned=bool(previous and previous.get('owned') and
                           previous.get('run_ref')==run_ref and previous.get('pause_confirmed')
                           and before['menu_open'] and before['paused'])
                self.thread_id=request['thread_id'];self.run_ref=run_ref
                self.current={key:request[key] for key in ('thread_id','run_ref','generation','item_id')}
                self.current.update(phase='pausing',owned=owned,pause_confirmed=False,before=deepcopy(before))
                if not before['paused'] and not before['menu_open']:
                    self._menu(api,'open',input_allowed)
                    after=self._state(api)
                    if not after['active'] or not after['menu_open'] or not after['paused']:
                        return self.fail('native_menu_pause_not_confirmed')
                    self.current['owned']=True
                elif before['menu_open'] and not before['paused']:
                    return self.fail('existing_menu_pause_not_confirmed')
                self.current.update(phase='compacting',pause_confirmed=True)
                return self._result()
            # Explicit ready is distinct from outbox/input receipt. Recheck the
            # exact native pause immediately before considering one close input.
            if not before['paused']:
                return self.fail('protection_pause_changed_before_ready')
            if not self.current['owned']:
                self.current.update(phase='preserved_pause',ready_confirmed=True)
                return self._result(reason='pre_existing_pause_preserved',ready_confirmed=True,
                    message='Readiness accepted. The pre-existing human pause remains; the host will automatically observe actual resumption without closing its Menu or asking for readiness again.')
            if not before['menu_open']:
                return self.fail('owned_protection_menu_changed')
            self.current['phase']='resuming'
            self._menu(api,'close',input_allowed)
            after=self._state(api)
            if not after['active'] or after['menu_open'] or after['paused']:
                return self.fail('native_game_resume_not_confirmed')
            self.current.update(phase='resumed',pause_confirmed=False,owned=False)
            self.blocked=False
            return self._result(native_resume_confirmed=True)
        except Exception as exc:
            # No retry: even a thrown native-call error may follow publication.
            return self.fail(str(exc) if isinstance(exc,ValueError) else 'menu_api_call_failed')
