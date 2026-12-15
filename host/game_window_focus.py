"""Exact-process window scheduling recovery. No game input or pause control."""
from __future__ import annotations
import ctypes as C
from ctypes import wintypes as W
import json
import ntpath
from pathlib import Path
import sys
import time

from api_context import game_executable, state_root

GAME = ntpath.normcase(str(game_executable()))
GAME_WINDOW_CLASS = 'SWarClass'

def _identity(value):
    if not isinstance(value, dict):raise ValueError('game_window_identity_required')
    pid=value.get('pid');creation=value.get('creation_time_filetime',value.get('process_creation'))
    if type(pid) is not int or pid<1:raise ValueError('game_window_pid_invalid')
    if isinstance(creation,str) and creation.isdecimal():creation=int(creation)
    if type(creation) is not int or creation<1:raise ValueError('game_window_creation_invalid')
    if ntpath.normcase(ntpath.normpath(str(value.get('path',''))))!=GAME:raise ValueError('game_window_path_invalid')
    return pid,creation

class Windows:
    def __init__(self):
        if sys.platform!='win32':raise RuntimeError('game_window_windows_required')
        self.k=C.WinDLL('kernel32',use_last_error=True);self.u=C.WinDLL('user32',use_last_error=True)
        signatures={
            'OpenProcess':([W.DWORD,W.BOOL,W.DWORD],W.HANDLE),
            'CloseHandle':([W.HANDLE],W.BOOL),
            'GetProcessTimes':([W.HANDLE]+[C.POINTER(W.FILETIME)]*4,W.BOOL),
            'QueryFullProcessImageNameW':([W.HANDLE,W.DWORD,W.LPWSTR,C.POINTER(W.DWORD)],W.BOOL)}
        for name,(args,result)in signatures.items():getattr(self.k,name).argtypes=args;getattr(self.k,name).restype=result
        self.callback=C.WINFUNCTYPE(W.BOOL,W.HWND,W.LPARAM)
        for name,args,result in [('EnumWindows',[self.callback,W.LPARAM],W.BOOL),
            ('GetWindowThreadProcessId',[W.HWND,C.POINTER(W.DWORD)],W.DWORD),
            ('IsWindowVisible',[W.HWND],W.BOOL),('GetWindow',[W.HWND,W.UINT],W.HWND),
            ('GetForegroundWindow',[],W.HWND),('IsIconic',[W.HWND],W.BOOL),
            ('GetClassNameW',[W.HWND,W.LPWSTR,C.c_int],C.c_int),
            ('ShowWindowAsync',[W.HWND,C.c_int],W.BOOL),('SetForegroundWindow',[W.HWND],W.BOOL)]:
            getattr(self.u,name).argtypes=args;getattr(self.u,name).restype=result
    def metadata(self,pid):
        handle=self.k.OpenProcess(0x1000,False,pid)
        if not handle:raise RuntimeError('game_window_process_unavailable')
        try:
            times=[W.FILETIME() for _ in range(4)];buffer=C.create_unicode_buffer(32768);size=W.DWORD(len(buffer))
            if not self.k.GetProcessTimes(handle,*(C.byref(v)for v in times)):raise RuntimeError('game_window_creation_unavailable')
            if not self.k.QueryFullProcessImageNameW(handle,0,buffer,C.byref(size)):raise RuntimeError('game_window_path_unavailable')
            return {'pid':pid,'path':buffer.value,'creation_time_filetime':times[0].dwLowDateTime|(times[0].dwHighDateTime<<32)}
        finally:self.k.CloseHandle(handle)
    def window_pid(self,hwnd):
        pid=W.DWORD();self.u.GetWindowThreadProcessId(hwnd,C.byref(pid));return pid.value
    def windows(self,pid):
        found=[]
        def visit(hwnd,_):
            if self.window_pid(hwnd)==pid and self.u.IsWindowVisible(hwnd) and not self.u.GetWindow(hwnd,4):found.append(int(hwnd))
            return True
        if not self.u.EnumWindows(self.callback(visit),0):raise RuntimeError('game_window_enumeration_failed')
        return found
    def foreground(self):return int(self.u.GetForegroundWindow() or 0)
    def window_class(self,hwnd):
        buffer=C.create_unicode_buffer(256)
        if not self.u.GetClassNameW(hwnd,buffer,len(buffer)):raise RuntimeError('game_window_class_unavailable')
        return buffer.value
    def minimized(self,hwnd):return bool(self.u.IsIconic(hwnd))
    def restore(self,hwnd):return bool(self.u.ShowWindowAsync(hwnd,9))
    def activate(self,hwnd):return bool(self.u.SetForegroundWindow(hwnd))

def _main_window(platform,pid):
    windows=[hwnd for hwnd in platform.windows(pid) if platform.window_class(hwnd)==GAME_WINDOW_CLASS]
    if len(windows)!=1:raise RuntimeError('game_window_not_unique')
    return windows[0]

def activate_exact_game(expected, *, platform=None, timeout=1.5, interval=.025, clock=time.monotonic, sleep=time.sleep):
    """Revalidate PID/creation/path/window before and after one activation."""
    pid,creation=_identity(expected);platform=Windows() if platform is None else platform
    if _identity(platform.metadata(pid))!=(pid,creation):raise RuntimeError('game_window_process_changed')
    hwnd=_main_window(platform,pid)
    if platform.window_pid(hwnd)!=pid:raise RuntimeError('game_window_owner_changed')
    deadline=clock()+timeout
    def wait_until(predicate):
        while True:
            if (_identity(platform.metadata(pid))!=(pid,creation) or platform.window_pid(hwnd)!=pid
                    or _main_window(platform,pid)!=hwnd):raise RuntimeError('game_window_identity_changed_after_activation')
            if predicate():return True
            remaining=deadline-clock()
            if remaining<=0:return False
            sleep(min(interval,remaining))
    before=platform.foreground();restored=False;restore_confirmed=True
    if platform.minimized(hwnd):
        restored=platform.restore(hwnd)
        restore_confirmed=wait_until(lambda:not platform.minimized(hwnd))
    requested=False
    if restore_confirmed and platform.foreground()!=hwnd:requested=platform.activate(hwnd)
    foreground_confirmed=restore_confirmed and wait_until(lambda:platform.foreground()==hwnd)
    if _identity(platform.metadata(pid))!=(pid,creation) or platform.window_pid(hwnd)!=pid:
        raise RuntimeError('game_window_identity_changed_after_activation')
    after=platform.foreground()
    return {'status':'foreground' if foreground_confirmed else 'activation_unconfirmed','pid':pid,
        'process_creation':str(creation),'hwnd':hwnd,'foreground_before':before,'foreground_after':after,
        'activation_requested':requested,'restore_requested':restored,'restore_confirmed':restore_confirmed,
        'reason':None if foreground_confirmed else 'restore_timeout' if not restore_confirmed else 'foreground_timeout',
        'game_input_sent':False,'pause_control_sent':False}

def exact_game_foreground(expected, *, platform=None):
    """Read-only identity/window check; never activates or restores a window."""
    pid,creation=_identity(expected);platform=Windows() if platform is None else platform
    if _identity(platform.metadata(pid))!=(pid,creation):raise RuntimeError('game_window_process_changed')
    hwnd=_main_window(platform,pid)
    if platform.window_pid(hwnd)!=pid:raise RuntimeError('game_window_owner_changed')
    foreground=platform.foreground()
    if _identity(platform.metadata(pid))!=(pid,creation):raise RuntimeError('game_window_process_changed')
    return foreground==hwnd


def activate_manifest_window(manifest, *, platform=None):
    manifest=Path(manifest).resolve()
    if not manifest.is_relative_to(state_root()/'evidence/player-sessions') or manifest.name!='native-manifest.json':
        raise ValueError('game_window_manifest_outside_current_runs')
    value=json.loads(manifest.read_text(encoding='utf-8-sig'))
    result=activate_exact_game(value['process'],platform=platform)
    if result['status']!='foreground':raise RuntimeError('game_window_activation_unconfirmed')
    return result

