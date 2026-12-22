"""Single-episode native host preparation; import performs no live operation.

Every live command requires an explicit run directory and exact PID/creation.
The normal player worker owns final withdrawal after bind. No game/menu input,
save, restart, DLL overwrite, resident reinstall or process discovery exists.
"""
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
import argparse
import ctypes as C
import json
import os
import re
import secrets
import sqlite3
import struct
import subprocess
import sys
import time

from api_context import HOST_ROOT, PE, game_executable, install_public_api, require_native_game, state_root

ROOT = install_public_api()
STATE = state_root()
from tools import session_native_cleanup as cleanup
from tools.native_loader_runtime import prepare_loader_runtime, NativeLoaderRuntimeError
from tools.native_episode_artifacts import episode_spec, build_episode_candidate

CANDIDATE=cleanup.CANDIDATE
NEXT_CANDIDATE=cleanup.NEXT_CANDIDATE
PRIOR_V63_CANDIDATE=getattr(cleanup,'PRIOR_V63_CANDIDATE',None)
PRIOR_V63_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V63_NEXT_CANDIDATE',None)
PRIOR_V62_CANDIDATE=getattr(cleanup,'PRIOR_V62_CANDIDATE',None)
PRIOR_V62_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V62_NEXT_CANDIDATE',None)
PRIOR_V61_CANDIDATE=getattr(cleanup,'PRIOR_V61_CANDIDATE',None)
PRIOR_V61_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V61_NEXT_CANDIDATE',None)
PRIOR_V60_CANDIDATE=getattr(cleanup,'PRIOR_V60_CANDIDATE',None)
PRIOR_V60_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V60_NEXT_CANDIDATE',None)
PRIOR_V59_CANDIDATE=getattr(cleanup,'PRIOR_V59_CANDIDATE',None)
PRIOR_V59_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V59_NEXT_CANDIDATE',None)
PRIOR_V58_CANDIDATE=getattr(cleanup,'PRIOR_V58_CANDIDATE',None)
PRIOR_V58_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V58_NEXT_CANDIDATE',None)
PRIOR_V57_CANDIDATE=getattr(cleanup,'PRIOR_V57_CANDIDATE',None)
PRIOR_V57_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V57_NEXT_CANDIDATE',None)
PRIOR_V56_CANDIDATE=getattr(cleanup,'PRIOR_V56_CANDIDATE',None)
PRIOR_V56_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V56_NEXT_CANDIDATE',None)
PRIOR_V55_CANDIDATE=getattr(cleanup,'PRIOR_V55_CANDIDATE',None)
PRIOR_V55_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V55_NEXT_CANDIDATE',None)
PRIOR_V54_CANDIDATE=getattr(cleanup,'PRIOR_V54_CANDIDATE',None)
PRIOR_V54_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V54_NEXT_CANDIDATE',None)
PRIOR_V53_CANDIDATE=getattr(cleanup,'PRIOR_V53_CANDIDATE',None)
PRIOR_V53_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V53_NEXT_CANDIDATE',None)
PRIOR_V52_CANDIDATE=getattr(cleanup,'PRIOR_V52_CANDIDATE',None)
PRIOR_V52_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V52_NEXT_CANDIDATE',None)
PRIOR_V51_CANDIDATE=getattr(cleanup,'PRIOR_V51_CANDIDATE',None)
PRIOR_V51_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V51_NEXT_CANDIDATE',None)
PRIOR_V49_CANDIDATE=getattr(cleanup,'PRIOR_V49_CANDIDATE',None)
PRIOR_V49_NEXT_CANDIDATE=getattr(cleanup,'PRIOR_V49_NEXT_CANDIDATE',None)
V49_SPANS=cleanup.V49_SPANS
PING_ABI=cleanup.PING_ABI
ZERO_FIELDS=cleanup.ZERO_FIELDS
validate_original_snapshot=cleanup.validate_original_snapshot
module_entry_for_api=cleanup.module_entry_for_api
approved_candidate=cleanup.approved_candidate

LOADER_ROOT=ROOT/'build/stage5'
V69_LOADER=LOADER_ROOT/'stage5_loader_v69_selected_path.exe'
V69_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v69_next_episode.exe'
V68_LOADER=LOADER_ROOT/'stage5_loader_v68_selected_path.exe'
V68_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v68_next_episode.exe'
V67_LOADER=LOADER_ROOT/'stage5_loader_v67_selected_path.exe'
V67_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v67_next_episode.exe'
V66_LOADER=LOADER_ROOT/'stage5_loader_v66_selected_path.exe'
V66_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v66_next_episode.exe'
V65_LOADER=LOADER_ROOT/'stage5_loader_v65_selected_path.exe'
V65_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v65_next_episode.exe'
V64_LOADER=LOADER_ROOT/'stage5_loader_v64_selected_path.exe'
V64_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v64_next_episode.exe'
V63_LOADER=LOADER_ROOT/'stage5_loader_v63_selected_path.exe'
V63_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v63_next_episode.exe'
V62_LOADER=LOADER_ROOT/'stage5_loader_v62_selected_path.exe'
V62_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v62_next_episode.exe'
V61_LOADER=LOADER_ROOT/'stage5_loader_v61_gas_depletion.exe'
V61_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v61_next_episode.exe'
PRIOR_V60_LOADER=LOADER_ROOT/'stage5_loader_v60_offscreen_alerts.exe'
PRIOR_V60_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v60_next_episode.exe'
PRIOR_V59_LOADER=LOADER_ROOT/'stage5_loader_v59_placement_alerts.exe'
PRIOR_V59_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v59_next_episode.exe'
PRIOR_V58_LOADER=LOADER_ROOT/'stage5_loader_v58_game_api.exe'
PRIOR_V58_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v58_next_episode.exe'
PRIOR_V57_LOADER=LOADER_ROOT/'stage5_loader_v57_damage_overlay.exe'
PRIOR_V57_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v57_next_episode.exe'
PRIOR_V56_LOADER=LOADER_ROOT/'stage5_loader_v56_ui_error.exe'
PRIOR_V56_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v56_next_episode.exe'
PRIOR_V55_LOADER=LOADER_ROOT/'stage5_loader_v55_stability.exe'
PRIOR_V55_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v55_next_episode.exe'
PRIOR_V54_LOADER=LOADER_ROOT/'stage5_loader_v54_stability.exe'
PRIOR_V54_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v54_next_episode.exe'
PRIOR_V53_LOADER=LOADER_ROOT/'stage5_loader_v53_stability.exe'
PRIOR_V53_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v53_next_episode.exe'
PRIOR_V52_LOADER=LOADER_ROOT/'stage5_loader_v52_cargo_stationary.exe'
PRIOR_V52_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v52_next_episode.exe'
PRIOR_V51_LOADER=LOADER_ROOT/'stage5_loader_v51_perception_fixes.exe'
PRIOR_V51_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v51_next_episode.exe'
PRIOR_V49_LOADER=LOADER_ROOT/'stage5_loader_v49_minimap_ping.exe'
PRIOR_V49_NEXT_LOADER=LOADER_ROOT/'stage5_loader_v49_next_episode.exe'
# The selected API can itself be an older release. Match both fixed names
# against the same known pair before constructing any loader arguments.
_LOADER_PAIRS={
    69:(V69_LOADER,V69_NEXT_LOADER),
    68:(V68_LOADER,V68_NEXT_LOADER),
    67:(V67_LOADER,V67_NEXT_LOADER),
    66:(V66_LOADER,V66_NEXT_LOADER),
    65:(V65_LOADER,V65_NEXT_LOADER),
    64:(V64_LOADER,V64_NEXT_LOADER),
    63:(V63_LOADER,V63_NEXT_LOADER),
    62:(V62_LOADER,V62_NEXT_LOADER),
    61:(V61_LOADER,V61_NEXT_LOADER),
    60:(PRIOR_V60_LOADER,PRIOR_V60_NEXT_LOADER),
    59:(PRIOR_V59_LOADER,PRIOR_V59_NEXT_LOADER),
    58:(PRIOR_V58_LOADER,PRIOR_V58_NEXT_LOADER),
    57:(PRIOR_V57_LOADER,PRIOR_V57_NEXT_LOADER),
    56:(PRIOR_V56_LOADER,PRIOR_V56_NEXT_LOADER),
    55:(PRIOR_V55_LOADER,PRIOR_V55_NEXT_LOADER),
    54:(PRIOR_V54_LOADER,PRIOR_V54_NEXT_LOADER),
    53:(PRIOR_V53_LOADER,PRIOR_V53_NEXT_LOADER),
    52:(PRIOR_V52_LOADER,PRIOR_V52_NEXT_LOADER),
    51:(PRIOR_V51_LOADER,PRIOR_V51_NEXT_LOADER),
    49:(PRIOR_V49_LOADER,PRIOR_V49_NEXT_LOADER),
}


def _dll_name(loader):
    return 'scapi_stage5_'+loader.stem.removeprefix('stage5_loader_')+'.dll'


def _fixed_candidates():
    names=tuple(PureWindowsPath(path).name.casefold() for path in (CANDIDATE,NEXT_CANDIDATE))
    for pair in _LOADER_PAIRS.values():
        if names==tuple(map(_dll_name,pair)):
            yield from zip((CANDIDATE,NEXT_CANDIDATE),pair)
            break
    else:
        raise ValueError('unsupported native candidate pair')
    for version,(loader,next_loader) in _LOADER_PAIRS.items():
        for field,expected in (('CANDIDATE',loader),('NEXT_CANDIDATE',next_loader)):
            candidate=getattr(cleanup,f'PRIOR_V{version}_{field}',None)
            if candidate:
                if PureWindowsPath(candidate).name.casefold()!=_dll_name(expected):
                    raise ValueError('unsupported native candidate for prior loader')
                yield candidate,expected


FIXED_CANDIDATES=tuple(_fixed_candidates())
LOADER,NEXT_LOADER=FIXED_CANDIDATES[0][1],FIXED_CANDIDATES[1][1]


def candidate_spec(candidate=CANDIDATE):
    for path,loader in FIXED_CANDIDATES:
        if key(candidate)==key(path):return path,loader
    try:return episode_spec(candidate)
    except (OSError, ValueError, TypeError) as error:raise ValueError('unapproved native candidate') from error


def read(path):return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def write_new(path,value):
    with Path(path).open('x',encoding='utf-8') as stream:
        json.dump(value,stream,ensure_ascii=False,indent=2);stream.write('\n')


def write_loader_receipt(directory,name,value):
    """Preserve earlier pre-install diagnostics without adding a retry lock."""
    path=directory/name
    try:write_new(path,value)
    except FileExistsError:
        write_new(path.with_name(path.stem+'-'+secrets.token_hex(12)+path.suffix),value)


def key(path):return str(PureWindowsPath(path)).casefold()


def _selected_game_path(value):
    """Validate the exact selected game target before it crosses the loader ABI."""
    path=PureWindowsPath(value)
    if (not path.is_absolute() or len(path.drive)!=2 or path.drive[1]!=':' or
        not path.drive[0].isascii() or not path.drive[0].isalpha() or
        path.drive.startswith('\\\\') or ':' in str(path)[2:] or
        path.name.casefold()!='starcraft.exe' or len(str(path))>=260):
        raise ValueError('game_executable_invalid')
    return str(path)


def _loader_supports_selected_path(candidate,loader):
    """Use the approved image's ABI even when a newer API handles an old run."""
    for version,pair in _LOADER_PAIRS.items():
        if loader in pair:
            return version>=62
    # episode_spec already checked the recipe, including the exact DLL and
    # loader paths. Compact names are used only by selected-path APIs.
    name=PureWindowsPath(loader).name.casefold()
    dll=PureWindowsPath(candidate).name.casefold()
    if re.fullmatch(r'scapi_[0-9a-f]{32}\.exe',name) and dll==name[:-4]+'.dll':
        return True
    for version in _LOADER_PAIRS:
        if (name.startswith(f'stage5_loader_v{version}_episode_') and name.endswith('.exe')
                and dll==_dll_name(PureWindowsPath(name))):
            return version>=62
    raise ValueError('unsupported native candidate episode loader')


def loader_arguments(pid,candidate=CANDIDATE,game=None):
    """Return the exact argv for the selected candidate's loaders.

    Fixed and episode loaders from v62 through v69 receive the selected game
    executable as argv[3]. Older loaders keep the three-argument ABI.
    """
    if type(pid) is not int or not 0<pid<2**32:raise ValueError('positive Win32 PID required')
    candidate,loader=candidate_spec(candidate)
    arguments=[str(PureWindowsPath(loader)),str(pid),str(PureWindowsPath(candidate))]
    if _loader_supports_selected_path(candidate,loader):
        expected_game=game if game is not None else game_executable()
        arguments.append(_selected_game_path(expected_game))
    return arguments


def run_directory(value):
    path=Path(value).resolve();path.relative_to((STATE/'evidence').resolve())
    return path


def identity(actual,expected):
    if (actual.get('pid')!=expected['pid'] or
        actual.get('creation_time_filetime')!=expected['creation_time_filetime'] or
        key(actual.get('path',''))!=key(game_executable())):
        raise ValueError('exact game process identity changed')


def modules(win,pid):
    entry=module_entry_for_api(win)
    handle=win.snapshot(0x18,pid);rows={}
    try:
        ok=win.k.Module32FirstW(handle,C.byref(entry))
        while ok:
            row={'path':entry.szExePath,'base':entry.modBaseAddr,'size':entry.modBaseSize}
            rows[(key(row['path']),row['base'],row['size'])]=row
            ok=win.k.Module32NextW(handle,C.byref(entry))
        if C.get_last_error()!=18:raise ValueError('module inventory incomplete')
    finally:win.k.CloseHandle(handle)
    return list(rows.values())


def candidate_layout(candidate=CANDIDATE):
    from tools.stage3_client import dll_export_rva
    from tools.stage5_client import State
    candidate,loader=candidate_spec(candidate)
    image=PE(candidate);rva=dll_export_rva('SCAPI_State',Path(candidate),State)
    if C.sizeof(State)!=676 or struct.unpack('<3I',image.read(image.base+rva,12))!=(0x33504353,27,676):
        raise ValueError('current candidate is not protocol27/State676')
    # Match native loader's exact UTF-16 allowlist; no loading/execution here.
    # The candidate argument is argv[2] for both the v62 through v69 four-argument and
    # historical three-argument loaders, so this check needs no game selection.
    if (str(PureWindowsPath(candidate))+'\0').encode('utf-16le') not in loader.read_bytes():
        raise ValueError('candidate loader allowlist not confirmed')
    return {'protocol':27,'state_bytes':676,'candidate':candidate,'loader':str(loader)}


def capture_original(*,process,run_id,candidate=CANDIDATE,inspection_only=False):
    """Fresh read-only identity, current scene and complete original-byte proof."""
    from tools.stage2_readprobe import WinAPI,WinReader
    from tools.stage3_client import dll_export_rva
    from tools.stage5_client import Client,State
    game=str(PureWindowsPath(game_executable()))
    candidate,_=candidate_spec(candidate);candidate_layout(candidate)
    if (type(process.get('pid')) is not int or process['pid']<=0 or
        type(process.get('creation_time_filetime')) is not int or process['creation_time_filetime']<=0):
        raise ValueError('explicit positive PID and creation FILETIME required')
    identity(process,process)
    win=WinAPI();reader=WinReader(win,process['pid'])
    try:
        actual=reader.metadata();identity(actual,process);inventory=modules(win,process['pid'])
        main=[row for row in inventory if key(row['path'])==key(game)]
        if len(main)!=1 or main[0]['base']!=0x400000:raise ValueError('target image mapping changed')
        residents=[]
        for row in inventory:
            if key(row['path'])==key(candidate) and not inspection_only:raise ValueError('candidate already resident; never reinstall')
            if not PureWindowsPath(row['path']).name.casefold().startswith('scapi_'):continue
            if not approved_candidate(row['path']):
                raise ValueError('unknown prior resident candidate')
            address=row['base']+dll_export_rva('SCAPI_State',Path(row['path']),State)
            if struct.unpack('<3I',reader.read(address,12))!=(0x33504353,27,676):
                raise ValueError('prior resident has unknown layout')
            native=State.from_buffer_copy(reader.read(address,676))
            zeros={name:getattr(native,name) for name in ZERO_FIELDS}
            if any(zeros.values()):raise ValueError('prior resident is not inert')
            residents.append(dict(row,zero_fields=zeros))
        image=PE(game);code=[];abi=[]
        for va,count in V49_SPANS:
            expected=image.read(va,count);actual_bytes=reader.read(va,count)
            if actual_bytes!=expected:raise ValueError('original code differs at '+hex(va))
            code.append(dict(va=hex(va),bytes=count,expected_hex=expected.hex(),matched=True))
        for va,data in PING_ABI:
            expected=bytes.fromhex(data)
            if image.read(va,len(expected))!=expected or reader.read(va,len(expected))!=expected:
                raise ValueError('target ping ABI differs at '+hex(va))
            abi.append(dict(va=hex(va),bytes=len(expected),expected_hex=data,matched=True))
        iat=struct.unpack('<I',reader.read(0x4e5190,4))[0]
        system=[row for row in inventory if PureWindowsPath(row['path']).name.casefold()
            in ('kernel32.dll','kernelbase.dll') and row['base']<=iat<row['base']+row['size']]
        if len(system)!=1:raise ValueError('original IAT system target unconfirmed')
        active=reader.read(0x63c548,1)[0];tiles=struct.unpack('<I',reader.read(0x63c568,4))[0]
        pause=struct.unpack('<I',reader.read(0x653940,4))[0]
        if not active or not tiles:raise ValueError('current active loaded episode required')
        identity(reader.metadata(),process)
        return dict(run_id=run_id,process=process,pinned_dll=candidate,protocol=27,state_bytes=676,
            captured_before_install=True,captured_utc=datetime.now(timezone.utc).isoformat(),
            code_matches=code,minimap_ping_abi_checks=abi,IAT=iat,IAT_system_module=system[0],
            resident_candidates=residents,scene=dict(active=active,tile_pointer=tiles,pause=pause))
    finally:reader.close()


DEFAULT_SHARED_KNOWLEDGE = STATE / 'knowledge' / 'official-standard.sqlite3'
DEFAULT_SHARED_EXPERIENCE_DIR = STATE / 'knowledge' / 'experience'


def _resolve_knowledge_settings(knowledge_mode='official_standard', shared_knowledge_path=None):
    if knowledge_mode not in ('official_standard', 'isolated_scope'):
        raise ValueError('knowledge_mode must be official_standard or isolated_scope')
    if knowledge_mode == 'isolated_scope':
        return knowledge_mode, None
    path = DEFAULT_SHARED_KNOWLEDGE if shared_knowledge_path is None else Path(shared_knowledge_path)
    if not path.is_absolute():
        raise ValueError('shared_knowledge_path must be absolute')
    return knowledge_mode, str(path.resolve())


def _resolve_experience_settings(knowledge_mode='official_standard', shared_experience_dir=None):
    """Per-role global experience paths; isolated_scope never attaches them."""
    if knowledge_mode not in ('official_standard', 'isolated_scope'):
        raise ValueError('knowledge_mode must be official_standard or isolated_scope')
    if knowledge_mode == 'isolated_scope':
        return None
    base = DEFAULT_SHARED_EXPERIENCE_DIR if shared_experience_dir is None else Path(shared_experience_dir)
    if not base.is_absolute():
        raise ValueError('shared_experience_dir must be absolute')
    base = base.resolve()
    return {role: str((base / (role + '.sqlite3')).resolve())
            for role in ('operator', 'tactics', 'interaction')}


INHERITED_EXPERIENCE_ROLES = ('interaction', 'tactics', 'operator')
INHERITED_PANEL_TABLES = ('learned_panel_v2', 'learned_panel_skills_v3',
    'learned_panel_skill_name_v1', 'learned_panel_weapon_v2', 'learned_supply_v1',
    'learned_unit_name_v1', 'learned_unit_fully_known_v1',
    'learned_unit_stats_known_v1', 'learned_unit_owned_known_v1',
    'learned_unit_detector_v1', 'learned_unit_capabilities_v1')


def _table_exists(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                      (name,)).fetchone() is not None


def _merge_panel_source(target_path, source_path):
    """Union durable learned facts, never runtime-scoped token/grade rows."""
    merged = 0
    with closing(sqlite3.connect(str(source_path))) as source, \
         closing(sqlite3.connect(str(target_path))) as target:
        if _table_exists(source, 'learned_panel_v2'):
            for row in source.execute(
                    'SELECT kind,channel,profile,grade,base,bonus FROM learned_panel_v2'):
                merged += target.execute(
                    '''INSERT INTO learned_panel_v2(kind,channel,profile,grade,base,bonus)
                       SELECT ?,?,?,?,?,? WHERE NOT EXISTS(
                         SELECT 1 FROM learned_panel_v2 WHERE kind IS ? AND channel IS ?
                         AND profile IS ? AND grade IS ? AND base IS ? AND bonus IS ?)''',
                    row + row).rowcount
        if _table_exists(source, 'learned_panel_skills_v3'):
            for row in source.execute('SELECT kind,signature FROM learned_panel_skills_v3'):
                merged += target.execute(
                    'INSERT OR IGNORE INTO learned_panel_skills_v3(kind,signature) VALUES(?,?)',
                    row).rowcount
        if _table_exists(source, 'learned_panel_skill_name_v1'):
            for row in source.execute('SELECT kind,slot,name FROM learned_panel_skill_name_v1'):
                merged += target.execute(
                    '''INSERT OR IGNORE INTO learned_panel_skill_name_v1(kind,slot,name)
                       VALUES(?,?,?)''', row).rowcount
        if _table_exists(source, 'learned_panel_weapon_v2'):
            for row in source.execute(
                    '''SELECT kind,channel,profile,weapon,name,label,raw,encoding,mapping
                       FROM learned_panel_weapon_v2'''):
                merged += target.execute(
                    '''INSERT INTO learned_panel_weapon_v2(
                         kind,channel,profile,weapon,name,label,raw,encoding,mapping)
                       SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(
                         SELECT 1 FROM learned_panel_weapon_v2 WHERE kind IS ? AND channel IS ?
                         AND profile IS ? AND weapon IS ? AND name IS ? AND label IS ?
                         AND raw IS ? AND encoding IS ? AND mapping IS ?)''',
                    row + row).rowcount
        if _table_exists(source, 'learned_supply_v1'):
            # SupplyKnowledge creates this table lazily in the live profile.
            target.execute('''CREATE TABLE IF NOT EXISTS learned_supply_v1(
                kind INTEGER NOT NULL CHECK(kind >= 0 AND kind < 228),
                raw INTEGER NOT NULL CHECK(raw >= 0 AND raw <= 255),
                amount INTEGER NOT NULL CHECK(amount = ((raw + 1) >> 1)),
                PRIMARY KEY(kind,raw)) WITHOUT ROWID''')
            for row in source.execute('SELECT kind,raw,amount FROM learned_supply_v1'):
                merged += target.execute(
                    '''INSERT OR IGNORE INTO learned_supply_v1(kind,raw,amount)
                       VALUES(?,?,?)''', row).rowcount
        if _table_exists(source, 'learned_unit_name_v1'):
            target.execute('''CREATE TABLE IF NOT EXISTS learned_unit_name_v1(
                kind INTEGER PRIMARY KEY,name TEXT NOT NULL)''')
            for kind, name in source.execute('SELECT kind,name FROM learned_unit_name_v1'):
                merged += target.execute(
                    '''INSERT INTO learned_unit_name_v1(kind,name)
                       SELECT ?,? WHERE NOT EXISTS(
                         SELECT 1 FROM learned_unit_name_v1 WHERE kind=?)''',
                    (kind, name, kind)).rowcount
        if _table_exists(source, 'learned_unit_detector_v1'):
            target.execute('''CREATE TABLE IF NOT EXISTS learned_unit_detector_v1(
                kind INTEGER PRIMARY KEY CHECK(kind >= 0 AND kind < 228),
                learned_at_utc TEXT NOT NULL)''')
            for kind, learned_at_utc in source.execute(
                    'SELECT kind,learned_at_utc FROM learned_unit_detector_v1'):
                merged += target.execute(
                    '''INSERT OR IGNORE INTO learned_unit_detector_v1(
                         kind,learned_at_utc) VALUES(?,?)''',
                    (kind, learned_at_utc)).rowcount
        if _table_exists(source, 'learned_unit_capabilities_v1'):
            target.execute('''CREATE TABLE IF NOT EXISTS learned_unit_capabilities_v1(
                kind INTEGER PRIMARY KEY,name TEXT,payload TEXT NOT NULL)''')
            for kind, name, payload in source.execute(
                    'SELECT kind,name,payload FROM learned_unit_capabilities_v1'):
                merged += target.execute(
                    '''INSERT INTO learned_unit_capabilities_v1(kind,name,payload)
                       SELECT ?,?,? WHERE NOT EXISTS(
                         SELECT 1 FROM learned_unit_capabilities_v1 WHERE kind=?)''',
                    (kind, name, payload, kind)).rowcount
        for marker_table in ('learned_unit_fully_known_v1',
                             'learned_unit_stats_known_v1',
                             'learned_unit_owned_known_v1'):
            if _table_exists(source, marker_table):
                target.execute(f'''CREATE TABLE IF NOT EXISTS {marker_table}(
                    kind INTEGER PRIMARY KEY,marked_at_utc TEXT NOT NULL)''')
                for kind, marked_at_utc in source.execute(
                        f'SELECT kind,marked_at_utc FROM {marker_table}'):
                    merged += target.execute(
                        f'''INSERT INTO {marker_table}(kind,marked_at_utc)
                           SELECT ?,? WHERE NOT EXISTS(
                             SELECT 1 FROM {marker_table} WHERE kind=?)''',
                        (kind, marked_at_utc, kind)).rowcount
        target.commit()
    return merged


def _merge_experience_source(target_path, source_path, *, run_id):
    """Union one role notebook; stable entry ids make reload merges idempotent."""
    from scapi.experience import ExperienceStore
    merged = 0
    with closing(ExperienceStore(target_path, profile_id=run_id)) as store, \
         closing(sqlite3.connect(str(source_path))) as source:
        if _table_exists(source, 'experience_entry_v1'):
            columns = {row[1] for row in source.execute('PRAGMA table_info(experience_entry_v1)')}
            role_column = 'author_role' if 'author_role' in columns else "'legacy_unassigned'"
            rows = source.execute(
                'SELECT entry_id,root_id,parent_id,kind,relation,content,payload,payload_bytes,'
                + role_column + ' FROM experience_entry_v1 ORDER BY seq').fetchall()
            for row in rows:
                merged += store.db.execute(
                    '''INSERT OR IGNORE INTO experience_entry_v1
                       (profile,entry_id,root_id,parent_id,kind,relation,content,payload,payload_bytes,author_role)
                       VALUES(?,?,?,?,?,?,?,?,?,?)''', (run_id,) + row).rowcount
        if _table_exists(source, 'experience_tag_v1'):
            for entry_id, tag in source.execute('SELECT entry_id,tag FROM experience_tag_v1'):
                merged += store.db.execute(
                    '''INSERT OR IGNORE INTO experience_tag_v1(profile,entry_id,tag)
                       VALUES(?,?,?)''', (run_id, entry_id, tag)).rowcount
        store.db.commit()
    return merged


def merge_inherited_knowledge(profile_dir, source_dirs, *, run_id):
    """Add previously learned unit facts and per-role notes to a fresh profile.

    Sources are read-only. Target rows are deduplicated by their durable keys
    (tuple for seq-keyed learned panels, exact entry id for experience), so the
    same snapshot can be replayed across reloads without wiping or duplicating.
    """
    from scapi.panel_knowledge import PanelKnowledge
    if not isinstance(run_id, str) or not run_id.strip():
        raise ValueError('run_id must be a nonempty string')
    if isinstance(source_dirs, (str, Path)):
        source_dirs = [source_dirs]
    sources = [Path(value) for value in source_dirs]
    for source in sources:
        if not source.is_dir():
            raise ValueError('inherit source must be an existing directory: ' + str(source))
    profile_dir = Path(profile_dir)
    if profile_dir.exists() and not profile_dir.is_dir():
        raise ValueError('profile_dir must be a directory')
    profile_dir.mkdir(parents=True, exist_ok=True)
    summary = {'panel_rows_merged': 0,
               'experience_rows_merged': {role: 0 for role in INHERITED_EXPERIENCE_ROLES},
               'sources_used': []}
    panel_target = profile_dir / 'panel.sqlite3'
    panel_initialized = False
    for source in sources:
        panel_source = source / 'panel.sqlite3'
        if panel_source.is_file():
            if not panel_initialized:
                # Schema creation only. PanelKnowledge always writes its scope
                # row, so remove the init-only scope immediately afterwards.
                with closing(PanelKnowledge('inherit-init', panel_target)):
                    pass
                with closing(sqlite3.connect(str(panel_target))) as db:
                    db.execute("DELETE FROM panel_scope WHERE scope='inherit-init'")
                    db.commit()
                panel_initialized = True
            summary['panel_rows_merged'] += _merge_panel_source(panel_target, panel_source)
        for role in INHERITED_EXPERIENCE_ROLES:
            for name in ('experience-' + role + '.sqlite3',
                         'experience_' + role + '.sqlite3'):
                experience_source = source / name
                if experience_source.is_file():
                    # Live profile/ layout uses '-' and SaveContextStore
                    # snapshots/ uses '_'; both map to this role's target.
                    summary['experience_rows_merged'][role] += _merge_experience_source(
                        profile_dir / ('experience-' + role + '.sqlite3'),
                        experience_source, run_id=run_id)
                    break
        summary['sources_used'].append(str(source))
    return summary


def prepare(run_root,*,process,resume_from=None,recovery_receipt=None,next_from=None,next_cleanup=None,start_invocation_id=None,
            knowledge_mode='official_standard',shared_knowledge_path=None,shared_experience_dir=None,
            inherit_knowledge_from=None):
    knowledge_mode, resolved_shared_path = _resolve_knowledge_settings(knowledge_mode, shared_knowledge_path)
    resolved_shared_experience = _resolve_experience_settings(knowledge_mode, shared_experience_dir)
    directory=run_directory(run_root)
    try:directory.mkdir(parents=True,exist_ok=False)
    except FileExistsError:
        # The cancellation writer may win the mkdir race. Only its lone
        # marker can be accepted; no prepared artifacts/identities are reused.
        if set(directory.iterdir())=={directory/'preparation.stop'}:
            return {'status':'no_install_performed','cancelled':True,'installed':False}
        if set(directory.iterdir())!={directory/'preparation-attempt.json'}:raise
        attempt=read(directory/'preparation-attempt.json')
        if (not start_invocation_id or attempt.get('invocation_id')!=start_invocation_id or
            attempt.get('source')!='native_preparation_start_v1' or attempt.get('run_root')!=str(directory) or
            attempt.get('next_from')!=(None if next_from is None else str(run_directory(next_from))) or
            attempt.get('next_cleanup')!=(None if next_cleanup is None else str(Path(next_cleanup).resolve())) or
            attempt.get('resume_from')!=(None if resume_from is None else str(run_directory(resume_from)))):
            raise ValueError('preparation attempt binding changed')
    # Original snapshots are captured immediately before install, never after.
    if (directory/'preparation.stop').exists():return {'cancelled':True,'installed':False}
    candidate=build_episode_candidate()[0] if next_from is not None else CANDIDATE
    if (directory/'preparation.stop').exists():return {'cancelled':True,'installed':False}
    candidate,loader=candidate_spec(candidate);candidate_layout(candidate)
    profile=directory/'profile';profile.mkdir()
    episode=directory/'episodes/current';episode.mkdir(parents=True)
    run_id='episode-'+secrets.token_hex(12)
    inherited=(merge_inherited_knowledge(profile,inherit_knowledge_from,run_id=run_id)
               if inherit_knowledge_from else None)
    manifest={'run_id':run_id,'process':process,'candidate':candidate,'loader':str(loader)}
    if next_from is not None:
        manifest.update(next_from=str(run_directory(next_from)),next_cleanup=str(Path(next_cleanup).resolve()))
    if resume_from is not None:
        manifest.update(resume_from=str(run_directory(resume_from)),recovery_receipt=recovery_receipt)
    config={'profile_id':run_id,'profile_dir':str(profile),'evidence_dir':str(directory),
        'harness':str(directory/'runtime_harness.py'),'save_dir':str(game_executable().parent / 'save'),
        'diagnostics':'minimal','capabilities':[],
        'calm_scan_interval_ms':2000,
        'knowledge_mode':knowledge_mode,
        **({'shared_knowledge_path':resolved_shared_path} if resolved_shared_path is not None else {}),
        'role_experience_paths':{role:str(profile/f'experience-{role}.sqlite3')
                                 for role in ('operator','tactics','interaction')},
        **({'shared_experience_paths':resolved_shared_experience}
           if resolved_shared_experience is not None else {}),
        **{name+'_path':str(profile/filename) for name,filename in
           (('panel','panel.sqlite3'),('bookmark','bookmarks.sqlite3'),('building','buildings.sqlite3'),
            ('lifecycle','lifecycle.sqlite3'))},
        'native_cleanup':{'run_id':run_id,'original_snapshot':str(directory/'original-before-install.json'),
            'collector_stop_file':str(episode/'collector.stop')}}
    if inherited is not None:
        manifest['inherited_knowledge']=inherited
        # A stale-only snapshot still creates the inherited schema; accepting
        # that empty allowlisted panel keeps reload cold-start viable.
        if inherited['panel_rows_merged']>0 or (profile/'panel.sqlite3').is_file():
            config['allow_inherited_knowledge']=True
    from scapi.lifecycle import Lifecycle
    with closing(Lifecycle(config['lifecycle_path'],profile_id=run_id,save_dir=config['save_dir'])):pass
    write_new(directory/'native-manifest.json',manifest);write_new(directory/'profile-manifest.json',config)
    (directory/'runtime_harness.py').write_text('from player_session_native import pinned_client\n'
        'PinnedClient, identity = pinned_client('+repr(str(directory))+')\n',encoding='utf-8')
    return {'config':str(directory/'profile-manifest.json'),'episode':str(episode),'prepared':True,
            'installed':False,'game_connected':False}


def pinned_client(run_root):
    from tools.stage5_client import Client
    from tools.stage3_client import MailboxBusyError
    directory=run_directory(run_root);manifest=read(directory/'native-manifest.json')
    expected=manifest['process']
    def check(process):identity(process,expected)
    def unpublished(call):
        deadline=time.monotonic()+2
        while True:
            try:return call()
            except MailboxBusyError as error:
                if type(error) is not MailboxBusyError or error.args!=('another client owns mailbox',):raise
                remaining=deadline-time.monotonic()
                if remaining<=0:raise
                time.sleep(min(.01,remaining))
    class PinnedClient(Client):
        dll_path=Path(candidate_spec(manifest.get('candidate',CANDIDATE))[0])
        def __init__(self,pid):
            if pid!=expected['pid']:raise ValueError('wrong pinned PID')
            super().__init__(pid)
            try:check(self.process)
            except BaseException:self.close();raise
        def request(self,*args,**kwargs):
            op=args[0] if args else kwargs.get('op')
            def attempt():
                check(self.reader.metadata());return super(PinnedClient,self).request(*args,**kwargs)
            return (unpublished(attempt) if op in ('capture-stop','building-stop','detach')
                    else attempt())
        def arm(self,enabled,interval_ms=None):
            def attempt():
                check(self.reader.metadata());return super(PinnedClient,self).arm(enabled,interval_ms)
            return unpublished(attempt) if enabled is False else attempt()
    return PinnedClient,check


def install(run_root):
    directory=run_directory(run_root);manifest=read(directory/'native-manifest.json')
    if (directory/'install-attempt.json').exists():raise ValueError('installation already attempted; inspect only')
    if (directory/'preparation.stop').exists():raise ValueError('preparation cancelled before installation')
    candidate,source_loader=candidate_spec(manifest.get('candidate',CANDIDATE))
    runtime_attempt=secrets.token_hex(12)
    runtime_complete=directory/('loader-runtime-completed-'+runtime_attempt+'.json')
    # A helper interrupted during CreateProcess/token inspection must not later
    # be reported as having no child resources merely because no install ran.
    write_new(directory/('loader-runtime-started-'+runtime_attempt+'.json'),
              {'source_loader':str(source_loader),'run_id':manifest['run_id']})
    try:runtime=prepare_loader_runtime(source_loader)
    except NativeLoaderRuntimeError as error:
        try:write_loader_receipt(directory,'loader-runtime-failure.json',error.receipt)
        finally:
            try:write_new(runtime_complete,error.receipt)
            except Exception:pass
        raise
    try:
        write_loader_receipt(directory,'loader-runtime.json',runtime.receipt)
        if (directory/'preparation.stop').exists():raise ValueError('preparation cancelled before installation')
        selected_game=str(PureWindowsPath(game_executable()))
        if key(manifest['process'].get('path',''))!=key(selected_game):
            raise ValueError('exact game process identity changed')
        # Deployment and token inspection precede the fresh original-byte read.
        # They cannot make the original snapshot older while a game is running.
        original=capture_original(process=manifest['process'],run_id=manifest['run_id'],candidate=candidate)
        if manifest.get('next_from'):
            predecessor=next_predecessor(manifest['next_from'],manifest['next_cleanup'])
            identity(original['process'],predecessor['process'])
            if resident_identities(original['resident_candidates'])!=predecessor['resident_candidates']:
                raise ValueError('exact inert predecessor resident required')
        if manifest.get('resume_from'):
            old=run_directory(manifest['resume_from'])
            receipt=read(manifest['recovery_receipt'])
            if (receipt.get('status')!='no_install_verified' or receipt.get('retry_permitted') is not True or
                run_directory(receipt.get('old_run_root',''))!=old):
                raise ValueError('verified same-process predecessor receipt required')
            identity(original['process'],receipt['process'])
            # The new before-install read also rechecks every old original span/IAT,
            # so a game swap or resident change after verify cannot slip through.
            classify_no_install(old,dict(original,run_id=read(old/'native-manifest.json')['run_id']))
        write_new(directory/'original-before-install.json',original)
        argv=loader_arguments(manifest['process']['pid'],candidate,game=manifest['process']['path'])
        argv[0]=str(PureWindowsPath(runtime.execution_path))
        if (directory/'preparation.stop').exists():raise ValueError('preparation cancelled before installation')
        write_new(directory/'install-attempt.json',{'run_id':manifest['run_id'],'process':manifest['process'],
            'candidate':candidate,'source_loader':str(source_loader),'loader_argv':argv,
            'started_utc':datetime.now(timezone.utc).isoformat()})
        runtime.mark_execution_started()
        try:result=subprocess.run(argv,capture_output=True,text=True,timeout=25)
        except BaseException as error:
            cleanup=runtime.close(completed=False)
            write_new(directory/'install-result.json',{'status':'outcome_unknown','error':str(error),
                'automatic_retry':False,'loader_runtime_cleanup':cleanup});raise
        cleanup=runtime.close(completed=True)
        write_new(directory/'install-result.json',{'returncode':result.returncode,'stdout':result.stdout,
            'stderr':result.stderr,'automatic_retry':False,'loader_runtime_cleanup':cleanup})
    finally:
        cleanup=runtime.close(completed=False)
        # This private file is diagnostic only. A removal/write failure must not
        # hide a successful install result from the existing cleanup owner.
        try:write_loader_receipt(directory,'loader-runtime-cleanup.json',cleanup)
        except Exception:pass
        try:write_new(runtime_complete,runtime.receipt)
        except Exception:pass
    if result.returncode:raise RuntimeError('installation not confirmed; no retry')
    cls,check=pinned_client(directory)
    with closing(cls(manifest['process']['pid'])) as client:
        check(client.reader.metadata());client.configure_attention(view_ms=500,dynamic_ms=2000,detail_ms=2000,contact_ms=5000)
        reply=client.request('probe');state=client.peek()
        if reply['result']!='ok' or not state['active'] or not state['tile_pointer'] or state['hook_installed']!=1 or state['enable_actions']:
            raise RuntimeError('unarmed active current episode not confirmed')
        write_new(directory/'installed-probe.json',{'state':state,'process':client.process})
    return {'installed':True,'actions_enabled':False}


def adopt_collector(directory,collector_pid):
    """Bind a Node-parented collector by exact PID before readiness/bind."""
    if type(collector_pid) is not int or not 0<collector_pid<2**32:
        raise ValueError('positive collector PID required')
    directory=run_directory(directory);manifest=read(directory/'native-manifest.json')
    receipt_path=directory/'collector-process.json'
    if receipt_path.exists():
        result=read(receipt_path);process=result.get('process')
        if (result.get('pid')!=collector_pid or result.get('run_id')!=manifest['run_id'] or
            not isinstance(process,dict) or process.get('pid')!=collector_pid or
            key(process.get('path',''))!=key(sys.executable) or
            type(process.get('creation_time_filetime')) is not int or process['creation_time_filetime']<=0):
            raise ValueError('collector process receipt does not match adopted PID')
        return result
    from tools.stage2_readprobe import WinAPI,WinReader
    reader=WinReader(WinAPI(),collector_pid)
    try:process=reader.metadata()
    finally:reader.close()
    if (process.get('pid')!=collector_pid or key(process.get('path',''))!=key(sys.executable) or
        type(process.get('creation_time_filetime')) is not int or process['creation_time_filetime']<=0):
        raise ValueError('adopted collector is not the expected console Python process')
    result={'pid':collector_pid,'process':process,'run_id':manifest['run_id']}
    write_new(receipt_path,result)
    return result


def wait_collector_ready(directory,*,collector_pid):
    """Wait for one complete durable poll while proving the adopted PID lives."""
    from tools.stage2_readprobe import WinAPI,WinReader
    episode=directory/'episodes/current';status_path=episode/'collector-status.json'
    manifest=read(directory/'native-manifest.json')
    epoch=read(directory/'installed-probe.json')['state']['epoch']
    receipt=read(directory/'collector-process.json')
    deadline=time.monotonic()+8;capture=None
    while True:
        if status_path.exists():
            status=read(status_path)
            capture,ready=collector_readiness(status,process=manifest['process'],epoch=epoch,
                journal=episode/'events.sqlite3',capture=capture)
            if ready:return capture
        try:
            reader=WinReader(WinAPI(),collector_pid)
            try:current=reader.metadata()
            finally:reader.close()
        except Exception as error:
            raise RuntimeError('collector exited before readiness') from error
        if (current.get('pid')!=receipt['process'].get('pid') or
            key(current.get('path',''))!=key(receipt['process'].get('path','')) or
            current.get('creation_time_filetime')!=receipt['process'].get('creation_time_filetime')):
            raise ValueError('collector identity changed before readiness')
        if time.monotonic()>=deadline:raise RuntimeError('collector readiness timeout')
        time.sleep(.025)


def bind(run_root,*,collector_pid=None):
    from scapi.lifecycle import Lifecycle
    directory=run_directory(run_root);manifest=read(directory/'native-manifest.json')
    config=read(directory/'profile-manifest.json');episode=directory/'episodes/current'
    adopted=None
    if collector_pid is not None:
        adopted=adopt_collector(directory,collector_pid);wait_collector_ready(directory,collector_pid=collector_pid)
    capture=read(episode/'collector-status.json');cls,check=pinned_client(directory)
    with closing(cls(manifest['process']['pid'])) as client:
        check(capture['process']);state=client.peek()
        if (capture.get('running') is not True or capture.get('error') or capture.get('cleanup_error') or
            state['events_generation']!=capture['capture_generation'] or state['epoch']!=capture['native_status']['epoch']
            or not state['active'] or not state['tile_pointer'] or state['enable_actions'] or state['hook_installed']!=1):
            raise RuntimeError('current unarmed capture handshake failed')
        session=dict(pid=manifest['process']['pid'],process_creation=manifest['process']['creation_time_filetime'],epoch=state['epoch'])
        binding=dict(session,run_id=manifest['run_id'],candidate=manifest.get('candidate',CANDIDATE),capture_generation=capture['capture_generation'])
        validate_original_snapshot(binding,read(directory/'original-before-install.json'))
        with closing(Lifecycle(config['lifecycle_path'],profile_id=config['profile_id'],save_dir=config['save_dir'])) as lifecycle:
            lifecycle.bind_session(session)
        write_new(directory/'epoch-binding.json',{'process':client.process,'epoch':state['epoch']})
    result={'bound':True,'session':session,'config':str(directory/'profile-manifest.json'),'episode':str(episode)}
    if adopted is not None:
        result.update(status='prepared',collector_pid=adopted['pid'],collector_process=adopted['process'],run_root=str(directory))
    return result


def collector_readiness(status,*,process,epoch,journal,capture=None):
    """Wait for first durable poll; running alone is an incomplete receipt.

    Active capture may have an unpersisted tail. Only the acknowledged prefix
    must already be durable; no drain/ACK equality is required here.
    """
    if status.get('error') or status.get('cleanup_error'):
        raise RuntimeError('collector failed: '+str(status))
    if status.get('running') is not True:raise RuntimeError('collector stopped before readiness')
    required=('process','run_id','capture_generation','journal')
    if any(name not in status for name in required):return capture,False
    identity(status['process'],process)
    if Path(status['journal']).resolve()!=journal.resolve():raise ValueError('collector journal changed')
    if any(type(status[name]) is not int or status[name]<=0 for name in ('run_id','capture_generation')):
        raise ValueError('collector run/generation invalid')
    current=(status['run_id'],status['capture_generation'])
    if capture is not None and current!=capture:raise ValueError('collector run/generation changed during readiness')
    native,persisted=status.get('native_status'),status.get('persisted')
    native_fields=('epoch','flags','lost','invalid_events','last_error','write_seq','ack_seq')
    persisted_fields=('run_id','epoch','closed_ns','overflow','lost_max','gap_events','missing_sequences','last_sequence')
    if (not isinstance(native,dict) or not isinstance(persisted,dict) or
        any(name not in native for name in native_fields) or
        any(name not in persisted for name in persisted_fields)):
        return current,False
    if (native['epoch']!=epoch or persisted['epoch']!=epoch or persisted['run_id']!=current[0] or
        persisted['closed_ns'] is not None):raise ValueError('collector epoch/open journal binding changed')
    if (any(type(native[name]) is not int or native[name]!=0 for name in ('flags','lost','invalid_events','last_error')) or
        persisted['overflow'] is not False or
        any(type(persisted[name]) is not int or persisted[name]!=0 for name in ('lost_max','gap_events','missing_sequences'))):
        raise RuntimeError('collector durable/native health invalid')
    if (any(type(value) is not int for value in (native['ack_seq'],native['write_seq'],persisted['last_sequence'])) or
        not 1<=native['ack_seq']<=native['write_seq'] or
        not native['ack_seq']-1<=persisted['last_sequence']<native['write_seq']):
        raise ValueError('collector durable acknowledged prefix invalid')
    return current,journal.is_file()


def ensure_collector(directory):
    """Start one owned collector and retain its exact process identity."""
    episode=directory/'episodes/current';status_path=episode/'collector-status.json'
    manifest=read(directory/'native-manifest.json')
    epoch=read(directory/'installed-probe.json')['state']['epoch']
    receipt=directory/'collector-process.json'
    child=None
    if receipt.exists():result=read(receipt)
    else:
        output=(directory/'collector.stdout').open('xb');errors=(directory/'collector.stderr').open('xb')
        try:
            child=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'collect','--run-root',str(directory)],
                stdout=output,stderr=errors,cwd=str(ROOT),creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        finally:output.close();errors.close()
        from tools.stage2_readprobe import WinAPI,WinReader
        reader=WinReader(WinAPI(),child.pid)
        try:process=reader.metadata()
        finally:reader.close()
        result={'pid':child.pid,'process':process,'run_id':manifest['run_id']}
        write_new(receipt,result)
    deadline=time.monotonic()+8;capture=None
    while True:
        if status_path.exists():
            status=read(status_path)
            capture,ready=collector_readiness(status,process=manifest['process'],epoch=epoch,
                journal=episode/'events.sqlite3',capture=capture)
            if ready:return result
        if child is not None and child.poll() is not None:raise RuntimeError('collector exited before readiness: '+str(child.returncode))
        if time.monotonic()>=deadline:raise RuntimeError('collector readiness timeout')
        time.sleep(.025)


def wait_collector_exit(directory,*,timeout_ms=2000):
    """Wait on the identity-checked owned process handle; never terminate it."""
    from ctypes import wintypes as W
    from tools.stage2_readprobe import WinAPI
    owned=read(Path(directory)/'collector-process.json')['process'];win=WinAPI()
    handle=win.k.OpenProcess(0x101000,False,owned['pid'])
    if not handle:
        if C.get_last_error()==87:return {'exited':True,'process':owned,'already_absent':True}
        raise win.failure('OpenProcess(owned collector exit)')
    try:
        # An exited process can still be opened while another owner retains a
        # kernel handle. Its image query is no longer reliable, but its creation
        # FILETIME remains available and binds the signaled object to startup.
        times=[W.FILETIME() for _ in range(4)]
        if not win.k.GetProcessTimes(handle,*(C.byref(value) for value in times)):
            raise win.failure('GetProcessTimes(owned collector exit)')
        created=(times[0].dwHighDateTime<<32)|times[0].dwLowDateTime
        if created!=owned['creation_time_filetime']:raise ValueError('owned collector identity changed')
        win.k.WaitForSingleObject.argtypes=[W.HANDLE,W.DWORD];win.k.WaitForSingleObject.restype=W.DWORD
        state=win.k.WaitForSingleObject(handle,timeout_ms)
        if state==258:raise RuntimeError('owned collector exit unconfirmed')
        if state!=0:raise win.failure('WaitForSingleObject(owned collector exit)')
        return {'exited':True,'process':owned,'identity_verified':True,
                'creation_time_verified':True,'startup_image_identity_retained':True}
    finally:win.k.CloseHandle(handle)


def bound_process_exited(pid, expected_creation):
    """Positive exact-identity proof that one bound game process has exited.

    Only an absent PID (ERROR_INVALID_PARAMETER), a reused PID with a different
    creation FILETIME, or a terminated exact process with a retained handle is
    proof. Every other outcome fails closed; a Win32 handle is always closed.
    """
    from ctypes import wintypes as W
    from tools.stage2_readprobe import WinAPI
    result={'exited':False,'reason':'unconfirmed','pid':pid,'expected_creation':expected_creation}
    if type(pid) is not int or not 0<pid<2**32:
        result['reason']='invalid_pid';return result
    if type(expected_creation) is not int or expected_creation<=0:
        result['reason']='invalid_expected_creation';return result
    handle=None
    try:
        win=WinAPI()
        handle=win.k.OpenProcess(0x1000,False,pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            error=C.get_last_error()
            result['winerror']=error
            if error==87:result.update(exited=True,reason='pid_absent')
            else:result['reason']='open_process_failed'
            return result
        times=[W.FILETIME() for _ in range(4)]
        if not win.k.GetProcessTimes(handle,*(C.byref(value) for value in times)):
            result.update(reason='get_process_times_failed',winerror=C.get_last_error())
            return result
        creation=(times[0].dwHighDateTime<<32)|times[0].dwLowDateTime
        result['actual_creation']=creation
        if creation!=expected_creation:
            result.update(exited=True,reason='pid_reused_after_exit')
            return result
        exit_code=W.DWORD()
        exit_function=win.k.GetExitCodeProcess
        try:
            exit_function.argtypes=[W.HANDLE,C.POINTER(W.DWORD)]
            exit_function.restype=W.BOOL
        except (AttributeError,TypeError):
            pass
        if not exit_function(handle,C.byref(exit_code)):
            result.update(reason='get_exit_code_failed',winerror=C.get_last_error())
            return result
        result['exit_code']=int(exit_code.value)
        if exit_code.value==259:
            result['reason']='still_active'
        else:
            result.update(exited=True,reason='bound_process_terminated')
        return result
    except Exception as error:
        result.update(reason='probe_error',error_type=type(error).__name__,error=str(error))
        return result
    finally:
        if handle:
            try:win.k.CloseHandle(handle)
            except Exception:
                # Closing a query-only handle cannot establish the exit proof.
                pass


def process_probe_failed(error):
    """Only a failed bound-process probe can justify an exit re-check."""
    if type(error).__name__=='ProbeError':return True
    text=str(error)
    return any(token in text for token in (
        'QueryFullProcessImageNameW','VirtualQueryEx','GetProcessTimes',
        'GetExitCodeProcess','OpenProcess'))


def process_exited_cleanup_report(directory,binding,process_exit,collector_exit,*,takeover=False):
    """Verified receipt only after exact process exit and collector exit.

    A terminated game process owns no live native state; this receipt does not
    claim a detach/verification operation that could not be performed.
    """
    from copy import deepcopy
    if (not isinstance(process_exit,dict) or process_exit.get('exited') is not True or
        not isinstance(collector_exit,dict) or collector_exit.get('exited') is not True):
        return None
    binding=deepcopy(binding);process_exit=deepcopy(process_exit);collector_exit=deepcopy(collector_exit)
    return {'status':'cleaned','reason':None,'native_cleanup_verified':True,
        'gameplay_allowed':False,'automatic_retry':False,'run_root':str(directory),'takeover':bool(takeover),
        'native_cleanup':{'binding':binding,'fully_withdrawn':True,'status':'verified',
            'process_already_exited':True,'process_exit':process_exit,'collector_exit':collector_exit,
            'operations':[{'operation':'verify_bound_process_exit','confirmed':True}],
            'automatic_retry':False,
            'verification':{'binding':binding,'fully_withdrawn':True,'process_already_exited':True,
                'saved_game':False,'process_terminated':False,'human_accepted':False}}}


def cleanup(run_root,*,collector_pid=None):
    """Prepared-but-unattached cancellation; never recreate an attached worker."""
    import io
    from player_session import PlayerSession
    from scapi.player_runtime import ReadyRuntime
    directory=run_directory(run_root)
    if not (directory/'install-attempt.json').exists():
        unresolved=loader_runtime_cleanup_unconfirmed(directory)
        if unresolved:
            return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                    'reason':'loader_runtime_cleanup_unconfirmed','loader_runtime':unresolved,
                    'no_install_performed':True,'automatic_retry':False}
        return {'status':'no_install_performed','native_cleanup_verified':True,
                'native_cleanup':{'fully_withdrawn':True,'no_install_performed':True},'automatic_retry':False}
    if (directory/'worker-owned.json').exists():
        return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                'reason':'attached_worker_owns_cleanup','automatic_retry':False}
    if (directory/'preparation-cleanup.json').exists():return read(directory/'preparation-cleanup.json')
    install_result=read(directory/'install-result.json') if (directory/'install-result.json').exists() else {}
    if install_result.get('returncode') not in (0,11):
        return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                'reason':'install_outcome_unconfirmed_read_only_inspection_required','automatic_retry':False}
    receipt=directory/'collector-process.json'
    if collector_pid is not None:
        # The Node host owns the collector. Adopt its exact PID before touching
        # readiness, so cleanup never creates a second short-lived collector.
        adopt_collector(directory,collector_pid)
    elif not receipt.exists():
        status_path=directory/'episodes/current/collector-status.json'
        if status_path.exists():
            try:active=read(status_path).get('running') is True
            except Exception:active=False
            if active:
                return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                        'reason':'collector_process_receipt_required','automatic_retry':False}
    # No game action/model is started. The API adapter persists already lawful
    # observations using the normal shutdown path and retains its mailbox handle.
    session=None
    try:
        ensure_collector(directory)
        if not (directory/'epoch-binding.json').exists():bind(directory)
        session=PlayerSession(directory/'profile-manifest.json',directory/'episodes/current',
                              output=io.StringIO(),notices=io.StringIO(),require_handoff=True)
        session.harness={'PinnedClient':pinned_client(directory)[0],'identity':pinned_client(directory)[1]}
        expected=session._bound();api,events,capture=session._open_context(session.episode,expected)
        session.current_session=expected;session.run_id=capture['run_id'];session._arming_capture=capture
        session.runtime=ReadyRuntime(api,events,session.log,profile_id=session.config['profile_id'],
            lifecycle=session.lifecycle,run_ref='current:'+str(capture['run_id']),capabilities=(),diagnostics='minimal',
            role_experience_paths=session.config.get('role_experience_paths'),
            shared_experience_paths=session.config.get('shared_experience_paths'))
        session.close();result=session._native_cleanup_report
    except Exception as error:
        if session is not None and not session.closed:session.close()
        result={'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                'reason':str(error),'automatic_retry':False}
    finally:
        # Even an early failure must request the owned collector's ordinary
        # bounded close; this is best effort and never invents an exit receipt.
        if receipt.exists():
            stop=directory/'episodes/current/collector.stop'
            if not stop.exists():
                try:write_new(stop,{'reason':'preparation_cleanup_helper_stop','automatic_retry':False})
                except FileExistsError:pass
                except Exception:pass
            try:wait_collector_exit(directory)
            except Exception:pass
    write_new(directory/'preparation-cleanup.json',result)
    return result


def loader_runtime_cleanup_unconfirmed(directory):
    """Inspect private receipts only; never kill or infer a probe's disappearance."""
    unresolved=[]
    for path in sorted(directory.glob('loader-runtime-started-*.json')):
        complete=path.with_name(path.name.replace('loader-runtime-started-','loader-runtime-completed-',1))
        if not complete.is_file():
            unresolved.append({'receipt':str(path),'reason':'preflight_completion_missing'})
    for path in sorted(directory.glob('loader-runtime*.json')):
        try:
            receipt=read(path)
            probe=receipt.get('probe',{})
            cleanup=receipt.get('cleanup',receipt if path.name.startswith('loader-runtime-cleanup') else {})
            if probe.get('pid') and probe.get('exited') is not True:
                unresolved.append({'receipt':str(path),'reason':'suspended_probe_exit_unconfirmed','probe':probe})
            if cleanup.get('errors'):
                unresolved.append({'receipt':str(path),'reason':'runtime_cleanup_errors','errors':cleanup['errors']})
        except Exception as error:
            unresolved.append({'receipt':str(path),'reason':'runtime_receipt_unreadable','error':str(error)})
    return unresolved


def confirm_dead_worker(owner,proof):
    """Validate host exit provenance and current OS absence; never kill/attach."""
    if (proof.get('source')!='actual_child_close' or proof.get('exited') is not True or
        type(proof.get('exitcode')) is not int or type(proof.get('worker_pid')) is not int or
        proof['worker_pid']<=0 or proof['worker_pid']==owner['session']['pid'] or
        Path(proof.get('invocation','')).resolve()!=Path(owner['invocation']).resolve()):
        raise ValueError('exact owner child-exit proof required')
    directory=Path(owner['invocation']).resolve().parents[1]
    argv=proof.get('worker_spawnargs',[]);exit_value=proof.get('worker_exit',{})
    if (not isinstance(argv,list) or key(str(HOST_ROOT/'player_session.py')) not in [key(str(v)) for v in argv] or
        exit_value.get('worker_exit_observed') is not True or exit_value.get('code')!=proof['exitcode']):
        raise ValueError('actual worker command/exit binding required')
    for flag,expected in (('--config',directory/'profile-manifest.json'),('--episode',directory/'episodes/current')):
        if argv.count(flag)!=1 or argv.index(flag)+1>=len(argv) or key(argv[argv.index(flag)+1])!=key(str(expected)):
            raise ValueError('worker exit command belongs to another episode')
    from ctypes import wintypes as W
    from tools.stage2_readprobe import WinAPI
    def confirmed(**fields):
        result=dict(fields)
        for name in ('native_cleanup_verified','native_cleanup_status','native_cleanup'):
            if name in proof:result[name]=proof[name]
        return result
    win=WinAPI();handle=win.k.OpenProcess(0x101000,False,proof['worker_pid'])
    if not handle:
        if C.get_last_error()==87:
            return confirmed(worker_pid=proof['worker_pid'],exited=True,currently_absent=True)
        raise win.failure('OpenProcess(exited worker verification)')
    try:
        win.k.WaitForSingleObject.argtypes=[W.HANDLE,W.DWORD];win.k.WaitForSingleObject.restype=W.DWORD
        if win.k.WaitForSingleObject(handle,0)!=0:raise ValueError('owner worker still alive or PID reused; no takeover')
        return confirmed(worker_pid=proof['worker_pid'],exited=True,signaled_process_handle=True)
    finally:win.k.CloseHandle(handle)


PREVIOUS_CLEANUP_READ_ONLY='previous native cleanup attempt requires read-only inspection; no takeover retry'


def previous_cleanup_scope(directory,owner,previous):
    """Strict read-only agreement of a prior verified receipt with this run."""
    try:
        manifest=read(directory/'native-manifest.json')
        original=read(directory/'original-before-install.json')
        binding=dict(owner['session'],run_id=manifest['run_id'],
                     candidate=manifest.get('candidate',CANDIDATE),
                     capture_generation=owner['capture_generation'])
        native=previous.get('native_cleanup')
        verification=native.get('verification') if isinstance(native,dict) else None
        after=verification.get('after') if isinstance(verification,dict) else None
        checks=verification.get('code_matches') if isinstance(verification,dict) else None
        collector_exit=native.get('collector_exit') if isinstance(native,dict) else None
        valid=(isinstance(native,dict) and isinstance(verification,dict) and
               isinstance(after,dict) and isinstance(checks,list) and isinstance(collector_exit,dict) and
               previous.get('status')=='cleaned' and previous.get('native_cleanup_verified') is True and
               native.get('status')=='verified' and native.get('fully_withdrawn') is True and
               collector_exit.get('exited') is True and verification.get('fully_withdrawn') is True and
               verification.get('issues')==[] and verification.get('IAT_restored') is True and
               verification.get('verification_read_only') is True and
               native.get('binding')==binding and verification.get('binding')==binding and
               binding['pid']==original['process']['pid'] and
               binding['process_creation']==original['process']['creation_time_filetime'] and
               all(after.get(name)==0 for name in ZERO_FIELDS) and
               len(checks)==len(original['code_matches'])+len(original['minimap_ping_abi_checks']) and
               all(isinstance(row,dict) and row.get('matched') is True for row in checks))
    except (KeyError,TypeError,AttributeError,OSError,ValueError):
        raise ValueError(PREVIOUS_CLEANUP_READ_ONLY) from None
    if not valid:raise ValueError(PREVIOUS_CLEANUP_READ_ONLY)
    return binding,original,native


def read_only_cleanup_probe(client,binding,original):
    """Independent read-only re-observation of an already verified cleanup."""
    from copy import deepcopy
    from tools.stage4_event_collector import StreamReader
    from tools.session_native_cleanup import _scope,_inventory_issues,read_current_inventory
    issues=[];state=_scope(client,binding)
    if (state.get('state')!=3 or state.get('operation')!=5 or state.get('result')!=16 or
            state.get('completed_serial')!=state.get('serial')):
        issues.append('native_detach_completion_not_confirmed')
    for name in ZERO_FIELDS:
        if state.get(name)!=0:issues.append('nonzero_'+name)
    if state.get('auto_panel_sequence')!=state.get('auto_panel_ack'):
        issues.append('automatic_panel_not_acked')
    checks=[]
    for row in original['code_matches']+original['minimap_ping_abi_checks']:
        expected=bytes.fromhex(row['expected_hex']);va=int(row['va'],16)
        matched=client.reader.read(va,len(expected))==expected
        checks.append({'va':hex(va),'bytes':len(expected),'matched':matched})
        if not matched:issues.append('original_code_not_restored_'+hex(va))
    iat=struct.unpack('<I',client.reader.read(0x4e5190,4))[0]
    if iat!=original['IAT']:issues.append('iat_not_restored')
    residents=read_current_inventory(client)
    issues.extend(_inventory_issues(residents,client,binding,original,all_inert=True))
    ring=StreamReader(client,binding['capture_generation']).header()
    if (ring['write_seq']!=ring['ack_seq'] or
            any(ring[name] for name in ('flags','lost','invalid_events','last_error'))):
        issues.append('live_event_ring_not_drained_or_fault_free')
    if state.get('building_address'):
        header=struct.unpack('<8I',client.reader.read(state['building_address'],32))
        if (header[0]!=0x314d4253 or header[1]!=1 or header[2]!=binding['epoch'] or
                header[3]!=state.get('building_capacity') or header[6] or header[7] or
                header[5]!=header[4]+1 or state.get('building_ack')!=header[5]):
            issues.append('live_building_ring_not_drained_or_fault_free')
    after=_scope(client,binding)
    if any(after.get(name)!=state.get(name) for name in ZERO_FIELDS+('action_count','serial','completed_serial')):
        issues.append('native_state_changed_during_verification')
    return issues,{'binding':deepcopy(binding),'fully_withdrawn':not issues,'issues':issues,
        'verification_read_only':True,'code_matches':checks,'IAT_restored':iat==original['IAT'],
        'after':after,'resident_candidates':residents,'live_event_status':ring,
        'saved_game':False,'process_terminated':False,'human_accepted':False}


def verify_withdrawal(client,binding,original):
    """Read-only live-process proof of hook, zero-field and code withdrawal."""
    issues,verification=read_only_cleanup_probe(client,binding,original)
    verification['fully_withdrawn']=not issues
    return not issues,verification


def worker_exit_withdrawal(worker_exit,binding):
    """Accept only a complete host worker receipt bound to this exact run."""
    native=worker_exit.get('native_cleanup')
    if (worker_exit.get('native_cleanup_verified') is not True or
        not isinstance(native,dict) or native.get('fully_withdrawn') is not True):
        return None
    if native.get('binding') is not None and native['binding']!=binding:
        return None
    verification=native.get('verification')
    if isinstance(verification,dict):
        if (verification.get('binding') is not None and verification['binding']!=binding) or \
           verification.get('fully_withdrawn',True) is not True or verification.get('issues',[])!=[]:
            return None
        if isinstance(verification.get('after'),dict):
            if any(verification['after'].get(name)!=0 for name in ZERO_FIELDS):return None
        checks=verification.get('code_matches')
        if isinstance(checks,list) and checks and not all(
                isinstance(row,dict) and row.get('matched') is True for row in checks):
            return None
    return native


def publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,*,native=None,verification=None):
    """Confirm already-withdrawn live game state without issuing a request."""
    from copy import deepcopy
    stop=(directory/'episodes/current/collector.stop').resolve()
    cfg=config.get('native_cleanup') if isinstance(config,dict) else None
    configured=cfg.get('collector_stop_file') if isinstance(cfg,dict) else None
    if configured is not None:
        try:configured_stop=Path(configured).resolve()
        except (TypeError,ValueError):configured_stop=None
        if configured_stop!=stop:raise ValueError('collector stop file not current episode')
    if not stop.exists():
        try:write_new(stop,{'binding':binding,'reason':'live_process_already_withdrawn','automatic_retry':False})
        except FileExistsError:pass
    collector_exit=native.get('collector_exit') if isinstance(native,dict) else None
    if not isinstance(collector_exit,dict) or collector_exit.get('exited') is not True:
        try:collector_exit=wait_collector_exit(directory)
        except Exception as error:
            return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,'reason':str(error),
                'error_type':type(error).__name__,'gameplay_allowed':False,'automatic_retry':False,
                'run_root':str(directory),'takeover':True,'collector_exit':None}
    if not isinstance(collector_exit,dict) or collector_exit.get('exited') is not True:
        return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
            'reason':'owned_collector_exit_unconfirmed','gameplay_allowed':False,
            'automatic_retry':False,'run_root':str(directory),'takeover':True,
            'collector_exit':collector_exit}
    if isinstance(native,dict):
        receipt=deepcopy(native)
        receipt.update(collector_exit=deepcopy(collector_exit),process_already_exited=False,
            live_process_read_only_verification=True)
    else:
        receipt={'binding':deepcopy(binding),'fully_withdrawn':True,'status':'verified',
            'process_already_exited':False,'live_process_read_only_verification':True,
            'collector_exit':deepcopy(collector_exit),
            'operations':[{'operation':'read_only_live_withdrawal','confirmed':True}],
            'automatic_retry':False,'verification':deepcopy(verification)}
    marker=directory/'cleanup-takeover-attempt.json';result_path=directory/'cleanup-takeover-result.json'
    if not marker.exists():
        write_new(marker,{'binding':binding,'owner':owner,'worker_exit':worker_exit,
            'worker_exit_proof':str(proof_path),'collector_exit':collector_exit,
            'live_process_already_withdrawn':True,'started_utc':datetime.now(timezone.utc).isoformat(),
            'automatic_retry':False})
    result={'status':'cleaned','reason':None,'native_cleanup_verified':True,'gameplay_allowed':False,
        'automatic_retry':False,'run_root':str(directory),'takeover':True,
        'native_cleanup':receipt,'worker_exit':worker_exit,'owner_record_preserved':True,
        'partial_invocation':str(Path(owner['invocation']))}
    result_path=directory/'cleanup-takeover-result.json'
    if not result_path.exists():write_new(result_path,result)
    else:
        alt=directory/('cleanup-takeover-live-'+secrets.token_hex(8)+'.json');write_new(alt,result)
    return result


def read_only_cleanup_recheck(directory,*,owner,previous):
    """Inspect one prior verified cleanup; never retry or publish a request."""
    from copy import deepcopy
    binding,original,native=previous_cleanup_scope(directory,owner,previous)
    issues=[];verification=None
    try:validate_original_snapshot(binding,original)
    except Exception as error:issues.append('original_snapshot_invalid:'+str(error))
    if not issues:
        cls,_=pinned_client(directory)
        with closing(cls(binding['pid'])) as client:
            try:issues,verification=read_only_cleanup_probe(client,binding,original)
            except Exception as error:issues=[type(error).__name__+':'+str(error)]
    if verification is None:
        verification={'binding':deepcopy(binding),'fully_withdrawn':False,'issues':issues,
            'verification_read_only':True,'code_matches':[],'IAT_restored':False,'after':{},
            'resident_candidates':[],'live_event_status':None,'saved_game':False,
            'process_terminated':False,'human_accepted':False}
    elif issues:verification['fully_withdrawn']=False
    if not issues:
        return {'status':'cleaned','reason':None,'native_cleanup_verified':True,'gameplay_allowed':False,
            'automatic_retry':False,'takeover':False,'read_only_recheck':True,'run_root':str(directory),
            'native_cleanup':{'binding':deepcopy(binding),'fully_withdrawn':True,'status':'verified',
                'operations':list(native.get('operations',[])),'automatic_retry':False,
                'read_only_recheck':True,'collector_exit':deepcopy(native['collector_exit']),
                'verification':verification}}
    return {'status':'cleanup_unconfirmed','reason':'read_only_recheck_failed:'+','.join(issues),
        'native_cleanup_verified':False,'gameplay_allowed':False,'automatic_retry':False,'takeover':False,
        'read_only_recheck':True,'run_root':str(directory),
        'native_cleanup':{'binding':deepcopy(binding),'fully_withdrawn':False,'status':'verification_failed',
            'automatic_retry':False,'read_only_recheck':True,'verification':verification}}


def takeover_after_bound_process_exit(directory,binding,config,owner,worker_exit,proof_path,process_exit):
    """Finish takeover only after exact game exit and owned collector exit."""
    stop=(directory/'episodes/current/collector.stop').resolve()
    cfg=config.get('native_cleanup') if isinstance(config,dict) else None
    configured=cfg.get('collector_stop_file') if isinstance(cfg,dict) else None
    if configured is not None:
        try:configured_stop=Path(configured).resolve()
        except (TypeError,ValueError):configured_stop=None
        if configured_stop!=stop:raise ValueError('collector stop file not current episode')
    if not stop.exists():
        try:write_new(stop,{'binding':binding,'reason':'bound_process_exited','automatic_retry':False})
        except FileExistsError:pass
    try:collector_exit=wait_collector_exit(directory)
    except Exception as error:
        return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,'reason':str(error),
            'error_type':type(error).__name__,'gameplay_allowed':False,'automatic_retry':False,
            'run_root':str(directory),'takeover':True,'process_exit':process_exit,'collector_exit':None}
    if not isinstance(collector_exit,dict) or collector_exit.get('exited') is not True:
        return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
            'reason':'owned_collector_exit_unconfirmed','gameplay_allowed':False,
            'automatic_retry':False,'run_root':str(directory),'takeover':True,
            'process_exit':process_exit,'collector_exit':collector_exit}
    report=process_exited_cleanup_report(directory,binding,process_exit,collector_exit,takeover=True)
    marker=directory/'cleanup-takeover-attempt.json';result_path=directory/'cleanup-takeover-result.json'
    if not marker.exists():
        write_new(marker,{'binding':binding,'owner':owner,'worker_exit':worker_exit,
            'worker_exit_proof':str(proof_path),'process_exit':process_exit,
            'collector_exit':collector_exit,'mode':'bound_process_already_exited',
            'started_utc':datetime.now(timezone.utc).isoformat(),'automatic_retry':False})
    result=dict(report,worker_exit=worker_exit,owner_record_preserved=True,
        partial_invocation=str(Path(owner['invocation'])))
    write_new(result_path,result)
    return result


def confirm_live_process_withdrawal(directory,binding,original):
    """Open only the pinned client and re-observe an already withdrawn game."""
    cls,_=pinned_client(directory)
    with closing(cls(binding['pid'])) as client:
        return verify_withdrawal(client,binding,original)


def cleanup_takeover(run_root,*,worker_exit_proof):
    """One explicit cleanup-only successor after the actual worker has exited.

    Keep original owner/attempt/outbox; never install, arm actions, replay a
    command, restart capture or overwrite an unknown mailbox publication. A
    retained native cleanup receipt is only ever re-observed read-only.
    """
    import io
    from player_session import PlayerSession
    from scapi.player_runtime import ReadyRuntime
    from tools.session_native_cleanup import validate_original_snapshot,_scope,_inventory_issues,read_current_inventory
    directory=run_directory(run_root);owner=read(directory/'worker-owned.json')
    proof_path=Path(worker_exit_proof).resolve();proof_path.relative_to((STATE/'evidence').resolve())
    worker_exit=confirm_dead_worker(owner,read(proof_path))
    previous=read(Path(owner['invocation'])/'native-cleanup.json')
    if previous.get('native_cleanup') is not None:
        return read_only_cleanup_recheck(directory,owner=owner,previous=previous)
    marker=directory/'cleanup-takeover-attempt.json';result_path=directory/'cleanup-takeover-result.json'
    if marker.exists():return {'status':'cleanup_unconfirmed','native_cleanup_verified':False,
        'reason':'takeover_already_attempted_inspect_read_only','automatic_retry':False}
    manifest=read(directory/'native-manifest.json');config=read(directory/'profile-manifest.json')
    binding=dict(owner['session'],run_id=manifest['run_id'],candidate=manifest.get('candidate',CANDIDATE),
                 capture_generation=owner['capture_generation'])
    original=read(directory/'original-before-install.json');validate_original_snapshot(binding,original)
    # A worker exit receipt may already carry the complete native withdrawal.
    # The game is allowed to remain open after detach, so that receipt is final
    # even when the process is still active.
    proven=worker_exit_withdrawal(worker_exit,binding)
    if proven is not None:
        return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
            native=proven)
    # Tonight's failed close retained no native receipt and the game may have
    # exited before this successor starts. Positive exact identity is required.
    process_exit=None
    if previous.get('error_type')=='ProbeError' or process_probe_failed(previous.get('reason') or ''):
        process_exit=bound_process_exited(binding['pid'],binding['process_creation'])
        if process_exit.get('exited') is True:
            return takeover_after_bound_process_exit(directory,binding,config,owner,worker_exit,
                proof_path,process_exit)
        if process_exit.get('reason')=='still_active':
            try:withdrawn,verification=confirm_live_process_withdrawal(directory,binding,original)
            except Exception:withdrawn,verification=False,None
            if withdrawn:
                return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
                    verification=verification)
    # This read-only preflight rejects an outstanding old serial. It is never
    # cleared/resubmitted. Only its natural completion permits takeover.
    disarm_error=None
    try:
        cls,check=pinned_client(directory)
        with closing(cls(binding['pid'])) as client:
            before=_scope(client,binding,allow_inflight=True)
            if _inventory_issues(read_current_inventory(client),client,binding,original,all_inert=False):
                raise ValueError('takeover current resident scope changed')
            if before.get('state')==3 and before.get('hook_installed')==0:
                # The worker may have completed detach just before its process
                # exit. Confirm the live-but-withdrawn game instead of trying to
                # re-arm or restart producers.
                try:withdrawn,verification=verify_withdrawal(client,binding,original)
                except Exception:withdrawn,verification=False,None
                if withdrawn:
                    return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
                        verification=verification)
            pending=before['state'] in (1,2)
            readonly={1,10,15,16,38,41,42,43,45,48}
            if pending and before.get('operation') not in readonly:
                raise ValueError('unknown player/mutating request cannot be driven or replayed by cleanup')
            from game_window_focus import activate_manifest_window
            foreground=activate_manifest_window(directory/'native-manifest.json')
            if (foreground.get('status')!='foreground' or foreground.get('pid')!=binding['pid'] or
                foreground.get('process_creation')!=str(binding['process_creation'])):
                raise ValueError('exact game foreground scheduling unconfirmed')
            if pending:
                deadline=time.monotonic()+2
                while True:
                    current=_scope(client,binding,allow_inflight=True)
                    if any(current.get(name)!=before.get(name) for name in ('serial','operation','action_count','pause','menu_open')):
                        raise ValueError('old read-only request scope changed during natural completion')
                    if current['state']==3 and current['completed_serial']==before['serial']:break
                    if time.monotonic()>=deadline:raise RuntimeError('old_read_only_request_still_in_flight_no_retry')
                    time.sleep(.025)
            before=_scope(client,binding)
            if before.get('building_enabled')!=1 or before.get('events_enabled')!=1:
                raise ValueError('takeover cannot restart disabled capture producers')
            write_new(marker,{'binding':binding,'owner':owner,'worker_exit':worker_exit,
                'worker_exit_proof':str(proof_path),'before':before,'foreground_scheduling':foreground,
                'started_utc':datetime.now(timezone.utc).isoformat(),'automatic_retry':False})
            # Safe withdrawal only, before creating the replacement durable reader.
            try:client.arm(False)
            except Exception as error:disarm_error=error
    except Exception as error:
        # Opening/probing an exited process fails in the image-path query. Only
        # exact process-identity proof may convert that failure to cleaned.
        if process_probe_failed(error):
            if process_exit is None:
                process_exit=bound_process_exited(binding['pid'],binding['process_creation'])
            if process_exit.get('exited') is True:
                return takeover_after_bound_process_exit(directory,binding,config,owner,worker_exit,
                    proof_path,process_exit)
            if process_exit.get('reason')=='still_active':
                try:withdrawn,verification=confirm_live_process_withdrawal(directory,binding,original)
                except Exception:withdrawn,verification=False,None
                if withdrawn:
                    return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
                        verification=verification)
        raise
    session=None;api=events=None
    if disarm_error is not None and process_probe_failed(disarm_error):
        if process_exit is None:
            process_exit=bound_process_exited(binding['pid'],binding['process_creation'])
        if process_exit.get('exited') is True:
            return takeover_after_bound_process_exit(directory,binding,config,owner,worker_exit,
                proof_path,process_exit)
        if process_exit.get('reason')=='still_active':
            try:withdrawn,verification=confirm_live_process_withdrawal(directory,binding,original)
            except Exception:withdrawn,verification=False,None
            if withdrawn:
                return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
                    verification=verification)
    try:
        if disarm_error is not None:raise disarm_error
        # Reuse the existing profile, event journal/run and same-epoch building
        # stream. Native same-epoch building-start cannot erase pending slots.
        session=PlayerSession(directory/'profile-manifest.json',directory/'episodes/current',
            output=io.StringIO(),notices=io.StringIO(),require_handoff=True)
        session.harness={'PinnedClient':cls,'identity':check}
        expected=session._bound()
        if expected!=owner['session']:raise ValueError('takeover lifecycle session changed')
        api,events,capture=session._open_context(session.episode,expected,run_id=owner['run_id'])
        if capture['capture_generation']!=owner['capture_generation']:raise ValueError('takeover capture generation changed')
        session.current_session=expected;session.run_id=capture['run_id'];session._arming_capture=capture
        session.runtime=ReadyRuntime(api,events,session.log,profile_id=config['profile_id'],
            lifecycle=session.lifecycle,run_ref='current:'+str(owner['run_id']),capabilities=(),diagnostics='minimal',
            role_experience_paths=config.get('role_experience_paths'),
            shared_experience_paths=config.get('shared_experience_paths'))
        pending_before=len(session.outbox.pending())
        session.close();result=dict(session._native_cleanup_report,takeover=True,worker_exit=worker_exit,
            partial_invocation=str(session.invocation),
            original_outbox_pending_before=pending_before,owner_record_preserved=True)
    except Exception as error:
        # The bound game can remain open after a successful worker detach. A
        # current read-only withdrawal proof is sufficient for confirmation,
        # but a real disarm/request failure must retain its first error.
        if disarm_error is None:
            try:
                if process_probe_failed(error):
                    if process_exit is None:
                        process_exit=bound_process_exited(binding['pid'],binding['process_creation'])
                    if process_exit.get('exited') is True:
                        return takeover_after_bound_process_exit(directory,binding,config,owner,worker_exit,
                            proof_path,process_exit)
                withdrawn,verification=confirm_live_process_withdrawal(directory,binding,original)
                if withdrawn:
                    return publish_live_withdrawal(directory,binding,config,owner,worker_exit,proof_path,
                        verification=verification)
            except Exception:pass
        result={'status':'cleanup_unconfirmed','native_cleanup_verified':False,'reason':str(error),
                'takeover':True,'worker_exit':worker_exit,'automatic_retry':False}
        if session is not None and not session.closed:
            try:session.close()
            except Exception as close_error:result['secondary_close_error']=str(close_error)
        if session is None or session.runtime is None:
            for resource in (events,api):
                if resource is not None:
                    try:resource.close()
                    except Exception as close_error:result.setdefault('secondary_errors',[]).append(str(close_error))
    finally:
        # Even an early API/arm/flush failure must request the owned collector's
        # ordinary bounded close. This is not proof that it actually stopped.
        stop=directory/'episodes/current/collector.stop'
        if not stop.exists():write_new(stop,{'binding':binding,'reason':'explicit_dead_worker_cleanup_takeover'})
    append_partial_snapshot(directory,result)
    write_new(result_path,result)
    return result


def no_other_cleanup_helper(directory):
    """Fresh bounded OS corroboration for the legacy close-only host record."""
    # The former host did not retain the child's PID/exit code. Do not invent
    # them. Check command lines only for this exact helper/run; never kill it.
    literal=lambda value:"'"+str(value).replace("'","''")+"'"
    script=("$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);"
        "$needle="+literal(key(HOST_ROOT/'player_session_native.py'))+";$run="+literal(key(directory))+";"
        "$rows=@(Get-CimInstance Win32_Process -Filter \"Name='python.exe' OR Name='pythonw.exe'\" -ErrorAction Stop | Where-Object {"
        " $_.ProcessId -ne "+str(os.getpid())+" -and $_.CommandLine -and "
        " $_.CommandLine.Replace('/','\\').ToLowerInvariant().Contains($needle) -and "
        " $_.CommandLine.Replace('/','\\').ToLowerInvariant().Contains($run) } | "
        " Select-Object ProcessId,CommandLine);ConvertTo-Json -InputObject $rows -Compress")
    executable=Path(os.environ['SystemRoot'])/'System32/WindowsPowerShell/v1.0/powershell.exe'
    result=subprocess.run([str(executable),'-NoProfile','-NonInteractive','-Command',script],
        capture_output=True,text=True,encoding='utf-8',timeout=6,
        creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    if result.returncode!=0:raise ValueError('cleanup helper OS inventory unconfirmed')
    rows=json.loads(result.stdout.lstrip('\ufeff'))
    if not isinstance(rows,list) or rows:raise ValueError('another same-run native helper may still be active')
    return {'no_other_same_run_helper':True,'read_only':True,
            'source':'fresh_Win32_Process_command_line_query','own_pid_excluded':os.getpid()}


def completed_helper_proof(directory,invocation,proof):
    """Narrow legacy provenance, explicitly without unavailable child metadata."""
    if proof.get('source')=='actual_child_close':
        return closed_helper_proof(directory,invocation,proof)
    if (proof.get('source')!='actual_host_helper_completion' or
        Path(proof.get('run_root','')).resolve()!=directory or
        Path(proof.get('partial_invocation','')).resolve()!=invocation or
        any(proof.get(name) is not True for name in
            ('helper_pid_unavailable','child_exitcode_unavailable','signal_unavailable'))):
        raise ValueError('exact legacy helper completion provenance required')
    completion=proof.get('completion',{})
    if (type(completion.get('generation')) is not int or completion['generation']<1 or
        completion.get('running') is not False or completion.get('expired') is not False or
        completion.get('phase')!='cleanup_unconfirmed' or
        proof.get('business_result',{}).get('reason')!='QueryFullProcessImageNameW failed'):
        raise ValueError('legacy helper did not complete the exact non-timeout business failure')
    qt_path=Path(proof.get('qt_response_evidence','')).resolve();qt_path.relative_to(STATE/'evidence')
    route_path=Path(proof.get('production_route_evidence','')).resolve();route_path.relative_to(STATE/'evidence')
    qt=read(qt_path);response=qt.get('response',{})
    message='native cleanup recheck unconfirmed: QueryFullProcessImageNameW failed'
    if (response.get('ok') is not False or response.get('id')!='12' or
        response.get('error',{}).get('message')!=message or completion.get('error_message')!=message or
        type(qt.get('source_line')) is not int or qt['source_line']<1):
        raise ValueError('actual Qt response does not contain the exact helper business failure')
    route=route_path.read_text(encoding='utf-8-sig')
    if 'QaRetryNativeGameCleanup(prep,{' not in route or 'runProcess' in route:
        raise ValueError('legacy helper production close route unconfirmed')
    close_path=Path(proof.get('helper_close_source_evidence','')).resolve();close_path.relative_to(STATE/'evidence')
    close_source=close_path.read_text(encoding='utf-8-sig')
    if ("child.on('close',(code,signal)=>{" not in close_source or
        'done({code,signal,value});' not in close_source or
        "reject(new Error('native_game_helper_transport_failed'))" not in close_source):
        raise ValueError('legacy actual helper close-only completion source unconfirmed')
    return dict(proof,os_confirmation=no_other_cleanup_helper(directory))


def closed_helper_proof(directory,invocation,proof):
    """Future host records retain real close metadata; never infer an exit code."""
    exit_value=proof.get('helper_exit',{});argv=proof.get('helper_spawnargs',[])
    if (proof.get('exited') is not True or type(proof.get('helper_pid')) is not int or proof['helper_pid']<=0 or
        proof['helper_pid']==os.getpid() or type(proof.get('exitcode')) is not int or proof.get('signal') is not None or
        exit_value.get('helper_exit_observed') is not True or exit_value.get('code')!=proof['exitcode'] or
        exit_value.get('signal') is not None or Path(proof.get('run_root','')).resolve()!=directory or
        Path(proof.get('partial_invocation','')).resolve()!=invocation or not isinstance(argv,list) or
        key(str(HOST_ROOT/'player_session_native.py')) not in [key(str(v)) for v in argv] or
        argv.count('cleanup-takeover')!=1 or not proof.get('helper_spawnfile')):
        raise ValueError('exact actual native helper close proof required')
    marker=read(directory/'cleanup-takeover-attempt.json')
    for flag,expected in (('--run-root',directory),('--worker-exit-proof',Path(marker['worker_exit_proof']).resolve())):
        if argv.count(flag)!=1 or argv.index(flag)+1>=len(argv) or key(argv[argv.index(flag)+1])!=key(str(expected)):
            raise ValueError('native helper actual close belongs to another command')
    if proof.get('business_result')!=read(directory/'cleanup-takeover-result.json'):
        raise ValueError('native helper actual business result changed')
    os_confirmation=no_other_cleanup_helper(directory)
    from ctypes import wintypes as W
    from tools.stage2_readprobe import WinAPI
    win=WinAPI();handle=win.k.OpenProcess(0x101000,False,proof['helper_pid'])
    if not handle:
        if C.get_last_error()!=87:raise win.failure('OpenProcess(completed helper verification)')
    else:
        try:
            win.k.WaitForSingleObject.argtypes=[W.HANDLE,W.DWORD];win.k.WaitForSingleObject.restype=W.DWORD
            if win.k.WaitForSingleObject(handle,0)!=0:raise ValueError('old helper PID active/reused; no continuation')
        finally:win.k.CloseHandle(handle)
    return dict(proof,os_confirmation=os_confirmation)


def stopped_durable_queues(directory,config,collector,owner):
    """Inspect original stores read-only; never reopen workers or ACK data."""
    paths={}
    for name in ('panel_path','lifecycle_path'):
        path=Path(config[name]).resolve();path.relative_to(directory/'profile')
        if not path.is_file():raise ValueError('original durable store missing: '+name)
        paths[name]=path
    with closing(sqlite3.connect(paths['panel_path'].as_uri()+'?mode=ro',uri=True,timeout=2)) as panel:
        counts={name:panel.execute('SELECT count(*) FROM '+name).fetchone()[0]
                for name in ('pending_panel_observation_v1','pending_public_reference_notice_v1')}
        identity_row=panel.execute('SELECT store_identity FROM ready_runtime_profile_v1 WHERE profile=?',
                                  (config['profile_id'],)).fetchone()
    with closing(sqlite3.connect(paths['lifecycle_path'].as_uri()+'?mode=ro',uri=True,timeout=2)) as life:
        counts['automatic_delivery_v1']=life.execute(
            'SELECT count(*) FROM automatic_delivery_v1 WHERE processed=0 AND profile=?',
            (config['profile_id'],)).fetchone()[0]
        row=life.execute('SELECT config,evidence,store_identity FROM automatic_owner_v1 WHERE profile=?',
                         (config['profile_id'],)).fetchone()
        if (not row or Path(row[0]).resolve()!=directory/'profile-manifest.json' or
            Path(row[1]).resolve()!=directory or not identity_row or row[2]!=identity_row[0]):
            raise ValueError('original profile durable owner/store identity changed')
    if any(counts.values()):raise ValueError('original completed observations or delivery still pending')
    journal=Path(collector['journal']).resolve()
    if journal!=directory/'episodes/current/events.sqlite3' or collector.get('run_id')!=owner['run_id']:
        raise ValueError('original collector journal/run changed')
    with closing(sqlite3.connect(journal.as_uri()+'?mode=ro',uri=True,timeout=2)) as db:
        db.row_factory=sqlite3.Row
        row=db.execute('SELECT * FROM runs WHERE run_id=?',(owner['run_id'],)).fetchone()
        if not row or any(row[name]!=value for name,value in collector['persisted'].items()):
            raise ValueError('closed durable journal no longer matches collector receipt')
    return counts


def partial_cleanup_evidence(directory,invocation,proof):
    """Require the original, definite pre-NativeCleanupAttempt failure only."""
    from tools.session_native_cleanup import validate_quiescence
    invocation=Path(invocation).resolve();invocation.relative_to(directory/'sessions')
    owner=read(directory/'worker-owned.json');manifest=read(directory/'native-manifest.json')
    marker=read(directory/'cleanup-takeover-attempt.json');result=read(directory/'cleanup-takeover-result.json')
    partial=read(invocation/'native-cleanup.json')
    expected=dict(owner['session'],run_id=manifest['run_id'],candidate=manifest.get('candidate',CANDIDATE),
                  capture_generation=owner['capture_generation'])
    if marker.get('owner')!=owner or marker.get('binding')!=expected:
        raise ValueError('original takeover owner/binding changed')
    if ('native_cleanup' in result or 'native_cleanup' in partial or
        partial.get('status')!='cleanup_unconfirmed' or partial.get('native_cleanup_verified') is not False or
        partial.get('reason')!='QueryFullProcessImageNameW failed' or partial.get('error_type')!='ProbeError' or
        partial.get('session')!=owner['session'] or partial.get('run_ref')!='current:'+str(owner['run_id']) or
        partial.get('secondary_errors') or
        any(result.get(name)!=value for name,value in partial.items()) or
        result.get('takeover') is not True or result.get('owner_record_preserved') is not True or
        result.get('original_outbox_pending_before')!=0):
        raise ValueError('previous failure is not the definite pre-detach collector-exit failure')
    diagnostics=invocation/'diagnostics.jsonl'
    if diagnostics.stat().st_size>1024*1024:raise ValueError('partial cleanup diagnostic scope unexpectedly large')
    rows=[json.loads(line) for line in diagnostics.read_text(encoding='utf-8-sig').splitlines() if line.strip()]
    health=[i for i,row in enumerate(rows) if row.get('health',{}).get('verified') is True and
            row['health'].get('session')==owner['session'] and row['health'].get('armed') is False]
    suspended=[i for i,row in enumerate(rows) if row.get('runtime_suspended') is True and row.get('private_close_errors')==[]]
    cleanup_rows=[i for i,row in enumerate(rows) if row.get('native_cleanup_result')==partial]
    if (len(health)!=1 or len(suspended)!=1 or len(cleanup_rows)!=1 or
        not health[0]<suspended[0]<cleanup_rows[0] or
        rows[suspended[0]].get('at_utc','')<marker.get('started_utc','')):
        raise ValueError('exact partial invocation building close/suspend proof missing')
    helper=completed_helper_proof(directory,invocation,proof)
    worker_path=Path(marker['worker_exit_proof']).resolve();worker_path.relative_to(STATE/'evidence')
    worker_exit=confirm_dead_worker(owner,read(worker_path))
    state_path=Path(proof.get('partial_state_proof','')).resolve();state_path.relative_to(STATE/'evidence')
    snapshot=read(state_path);identity(snapshot['process'],manifest['process'])
    if (snapshot.get('read_only') is not True or snapshot.get('native_requests_sent') is not False or
        Path(snapshot.get('run_root','')).resolve()!=directory or
        Path(snapshot.get('partial_cleanup_result','')).resolve()!=directory/'cleanup-takeover-result.json' or
        any(snapshot.get('durable_pending_counts',{}).get(name)!=0 for name in
            ('pending_panel_observation_v1','pending_public_reference_notice_v1','automatic_delivery_v1'))):
        raise ValueError('exact partial state read-only provenance missing')
    collector=read(directory/'episodes/current/collector-status.json')
    quiet={'binding':expected,'actions_frozen':True,'inflight_actions':0,'collector':collector}
    validate_quiescence(expected,quiet)
    if collector.get('finished_utc','')<marker.get('started_utc',''):
        raise ValueError('collector close predates original takeover')
    collector_exit=wait_collector_exit(directory)
    config=read(directory/'profile-manifest.json')
    queues=stopped_durable_queues(directory,config,collector,owner)
    return dict(binding=expected,owner=owner,config=config,quiet=quiet,snapshot=snapshot,
        helper_completion=helper,worker_exit=worker_exit,collector_exit=collector_exit,
        drained={'binding':expected,'building_worker_closed':True,'building_flushed':True,
                 'completed_delivery_pending':0,'durable_pending_counts':queues,
                 'building_close_evidence':str(diagnostics)})


def stopped_live_state(client,context,*,continuing=False):
    from tools.session_native_cleanup import _scope
    from tools.stage4_event_collector import StreamReader
    binding=context['binding'];state=_scope(client,binding);saved=context['snapshot']['state']
    stable=('epoch','events_epoch','events_generation','action_count','pause','menu_open',
            'auto_panel_sequence','auto_panel_ack')
    if any(state.get(name)!=saved.get(name) for name in stable):raise ValueError('partial native state changed')
    if not continuing and (state.get('state')!=3 or state.get('operation')!=40 or
        state.get('result')!=0 or state.get('serial')!=state.get('completed_serial') or
        any(state.get(name)!=saved.get(name) for name in ('state','operation','serial','completed_serial')) or
        state.get('hook_installed')!=1):
        raise ValueError('only the completed original building-stop permits detach continuation')
    if (any(state.get(name)!=0 for name in ZERO_FIELDS if name!='hook_installed') or
        state.get('auto_panel_sequence')!=state.get('auto_panel_ack')):
        raise ValueError('partial native producers/actions/faults are not stopped and drained')
    event=StreamReader(client,binding['capture_generation']).header()
    persisted=context['quiet']['collector']['native_status']
    if (event['write_seq']!=event['ack_seq'] or event['write_seq']!=persisted['write_seq'] or
        any(event[name] for name in ('flags','lost','invalid_events','last_error'))):
        raise ValueError('live stopped event ring is not durable drained/faultfree')
    building=struct.unpack('<8I',client.reader.read(state['building_address'],32))
    if (building[0]!=0x314d4253 or building[1]!=1 or building[2]!=binding['epoch'] or
        building[3]!=state.get('building_capacity') or building[6] or building[7] or
        building[5]!=building[4]+1 or state.get('building_ack')!=building[5]):
        raise ValueError('live stopped building ring is not drained/faultfree')
    stopped_durable_queues(context['directory'],context['config'],context['quiet']['collector'],context['owner'])
    return state


def record_partial_snapshot(directory,result):
    """Read-only evidence after one definite pre-attempt failed normal close."""
    from tools.session_native_cleanup import _scope,validate_quiescence,_inventory_issues,read_current_inventory
    from tools.stage4_event_collector import StreamReader
    owner=read(directory/'worker-owned.json');manifest=read(directory/'native-manifest.json')
    invocation=Path(result['partial_invocation']).resolve();invocation.relative_to(directory/'sessions')
    partial=read(invocation/'native-cleanup.json')
    if (partial.get('reason')!='QueryFullProcessImageNameW failed' or partial.get('error_type')!='ProbeError' or
        'native_cleanup' in partial or partial.get('session')!=owner['session'] or
        any(result.get(name)!=value for name,value in partial.items()) or
        result.get('original_outbox_pending_before')!=0):
        raise ValueError('readonly snapshot requires the definite pre-attempt partial failure')
    diagnostics=invocation/'diagnostics.jsonl'
    if diagnostics.stat().st_size>1024*1024:raise ValueError('partial cleanup diagnostic scope unexpectedly large')
    rows=[json.loads(line) for line in diagnostics.read_text(encoding='utf-8-sig').splitlines() if line.strip()]
    suspended=[row for row in rows if 'runtime_suspended' in row]
    if len(suspended)!=1 or suspended[0].get('runtime_suspended') is not True or suspended[0].get('private_close_errors')!=[]:
        raise ValueError('readonly snapshot requires successful original runtime suspension')
    marker=read(directory/'cleanup-takeover-attempt.json')
    binding=dict(owner['session'],run_id=manifest['run_id'],candidate=manifest.get('candidate',CANDIDATE),
                 capture_generation=owner['capture_generation'])
    if marker.get('owner')!=owner or marker.get('binding')!=binding:
        raise ValueError('readonly snapshot original takeover scope changed')
    original=read(directory/'original-before-install.json');validate_original_snapshot(binding,original)
    collector=read(directory/'episodes/current/collector-status.json')
    quiet={'binding':binding,'actions_frozen':True,'inflight_actions':0,'collector':collector}
    validate_quiescence(binding,quiet);collector_exit=wait_collector_exit(directory)
    config=read(directory/'profile-manifest.json');counts=stopped_durable_queues(directory,config,collector,owner)
    cls,_=pinned_client(directory)
    with closing(cls(binding['pid'])) as client:
        state=_scope(client,binding)
        if any(state.get(name)!=marker['before'].get(name) for name in ('action_count','pause','menu_open')):
            raise ValueError('readonly partial snapshot action/pause scope changed')
        context={'directory':directory,'binding':binding,'owner':owner,'config':config,
                 'quiet':quiet,'snapshot':{'state':state}}
        stopped_live_state(client,context)
        if _inventory_issues(read_current_inventory(client),client,binding,original,all_inert=False):
            raise ValueError('readonly partial snapshot resident scope changed')
        event=StreamReader(client,binding['capture_generation']).header()
        building=struct.unpack('<8I',client.reader.read(state['building_address'],32))
        final=stopped_live_state(client,context)
        if any(final.get(name)!=state.get(name) for name in ('state','operation','serial','completed_serial')):
            raise ValueError('readonly partial snapshot serial changed')
        snapshot={'at_utc':datetime.now(timezone.utc).isoformat(),'read_only':True,'native_requests_sent':False,
            'process':client.process,'state':state,'event_ring':event,'building_ring':list(building),
            'durable_pending_counts':counts,'collector_exit':collector_exit,'run_root':str(directory),
            'partial_invocation':str(invocation),'partial_cleanup_result':str(directory/'cleanup-takeover-result.json'),
            'scope':'definite pre-attempt partial close; hook remains installed until explicit continuation'}
    path=directory/'cleanup-partial-state.json';write_new(path,snapshot)
    return str(path)


def append_partial_snapshot(directory,result):
    """Best effort diagnostics cannot replace the original close failure."""
    if (result.get('status')=='cleanup_unconfirmed' and result.get('native_cleanup_verified') is False and
        result.get('reason')=='QueryFullProcessImageNameW failed' and result.get('error_type')=='ProbeError' and
        'native_cleanup' not in result and result.get('partial_invocation')):
        try:result['partial_state_proof']=record_partial_snapshot(directory,result)
        except Exception as error:
            result.setdefault('secondary_diagnostics',[]).append({'stage':'readonly_partial_snapshot',
                'reason':str(error),'error_type':type(error).__name__})


def cleanup_resume(run_root,*,helper_exit_proof,partial_invocation):
    """Continue only a proven pre-attempt partial close, without Stage5 startup."""
    from tools.session_native_cleanup import NativeCleanupAttempt,verify_native_cleanup,_inventory_issues,read_current_inventory
    directory=run_directory(run_root);proof_path=Path(helper_exit_proof).resolve();proof_path.relative_to(STATE/'evidence')
    context=partial_cleanup_evidence(directory,partial_invocation,read(proof_path));context['directory']=directory
    binding=context['binding'];original=read(directory/'original-before-install.json')
    validate_original_snapshot(binding,original)
    marker=directory/'cleanup-resume-attempt.json';result_path=directory/'cleanup-resume-result.json'
    cls,_=pinned_client(directory)
    with closing(cls(binding['pid'])) as client:
        if marker.exists():
            recorded=read(marker)
            if recorded.get('binding')!=binding or Path(recorded.get('partial_invocation','')).resolve()!=Path(partial_invocation).resolve():
                raise ValueError('continuation marker belongs to another scope')
            # A previous detach may have completed after a host timeout. Only
            # independent inspection is allowed, never another request/arm.
            stopped_live_state(client,context,continuing=True)
            proof=verify_native_cleanup(client,binding=binding,original=original,
                quiescence=context['quiet'],drained=context['drained'],inventory_reader=read_current_inventory)
            native={'status':'verified' if proof['fully_withdrawn'] else 'verification_failed',
                    'fully_withdrawn':proof['fully_withdrawn'],'verification':proof,'read_only_recheck':True}
        else:
            stopped_live_state(client,context)
            if _inventory_issues(read_current_inventory(client),client,binding,original,all_inert=False):
                raise ValueError('continuation resident inventory changed')
            from game_window_focus import activate_manifest_window
            foreground=activate_manifest_window(directory/'native-manifest.json')
            if (foreground.get('status')!='foreground' or foreground.get('pid')!=binding['pid'] or
                foreground.get('process_creation')!=str(binding['process_creation'])):
                raise ValueError('continuation foreground scheduling unconfirmed')
            owns_mutex=False
            try:
                if client.api.k.WaitForSingleObject(client.mutex,0) not in (0,0x80):
                    raise ValueError('continuation mailbox mutex busy; unpublished')
                owns_mutex=True;before=stopped_live_state(client,context)
                write_new(marker,{'binding':binding,'partial_invocation':str(Path(partial_invocation).resolve()),
                    'helper_exit_proof':str(proof_path),'previous_takeover_marker':str(directory/'cleanup-takeover-attempt.json'),
                    'previous_takeover_result':str(directory/'cleanup-takeover-result.json'),
                    'before':before,'quiescence':context['quiet'],'drained':context['drained'],
                    'helper_completion':context['helper_completion'],'worker_exit':context['worker_exit'],
                    'collector_exit':context['collector_exit'],'foreground_scheduling':foreground,
                    'started_utc':datetime.now(timezone.utc).isoformat(),'automatic_retry':False})
                def drained(owned,scope):
                    if owned is not client or scope!=binding:raise ValueError('continuation drain scope changed')
                    stopped_live_state(client,context)
                    return context['drained']
                native=NativeCleanupAttempt(binding=binding,original=original).execute(client,
                    quiescence=context['quiet'],drain_after_stop=drained,inventory_reader=read_current_inventory)
            finally:
                if owns_mutex and not client.api.k.ReleaseMutex(client.mutex):
                    raise ValueError('continuation outer mailbox mutex release failed')
    verified=native.get('fully_withdrawn') is True
    result={'status':'cleaned' if verified else 'cleanup_unconfirmed','native_cleanup_verified':verified,
        'native_cleanup':native,'reason':None if verified else native.get('reason',native.get('status')),
        'run_ref':'current:'+str(context['owner']['run_id']),
        'session':dict(context['owner']['session'],process_creation=str(binding['process_creation'])),
        'continuation':True,'original_takeover_records_preserved':True,'automatic_retry':False,'gameplay_allowed':False}
    if not result_path.exists():write_new(result_path,result)
    else:write_new(directory/('cleanup-resume-inspection-'+secrets.token_hex(8)+'.json'),result)
    return result


def classify_no_install(run_root,fresh):
    """Pure strict classification; never permission for automatic install retry."""
    directory=run_directory(run_root);manifest=read(directory/'native-manifest.json')
    attempt=read(directory/'install-attempt.json');result=read(directory/'install-result.json')
    before=read(directory/'original-before-install.json')
    if (type(result.get('returncode')) is not int or result['returncode']!=2 or result.get('status')=='outcome_unknown'):
        raise ValueError('only completed loader argument rejection (returncode 2) is recoverable')
    forbidden=('installed-probe.json','collector-process.json','worker-owned.json','epoch-binding.json',
               'episodes/current/collector-status.json')
    if any((directory/name).exists() for name in forbidden):raise ValueError('installed/collector/worker evidence forbids no-install recovery')
    identity(attempt['process'],manifest['process'])
    for proof in (before,fresh):
        identity(proof['process'],manifest['process'])
        if (proof.get('run_id')!=manifest['run_id'] or proof.get('protocol')!=27 or proof.get('state_bytes')!=676 or
            key(proof.get('pinned_dll',''))!=key(CANDIDATE) or proof.get('captured_before_install') is not True or
            proof.get('resident_candidates')!=[]):raise ValueError('complete same-run no-resident original proof required')
        code=proof.get('code_matches',[]);abi=proof.get('minimap_ping_abi_checks',[])
        if (len(code)!=len(V49_SPANS) or {(int(row['va'],16),row['bytes']) for row in code}!=set(V49_SPANS) or
            any(row.get('matched') is not True or len(bytes.fromhex(row['expected_hex']))!=row['bytes'] for row in code)):
            raise ValueError(f'all {len(V49_SPANS)} matching original spans required')
        if (len(abi)!=5 or {(int(row['va'],16),row.get('expected_hex')) for row in abi}!=set(PING_ABI) or
            any(row.get('matched') is not True or row.get('bytes')!=len(bytes.fromhex(row['expected_hex'])) for row in abi)):
            raise ValueError('all five matching ping ABI spans required')
    if ({row['va']:row['expected_hex'] for row in before['code_matches']}!=
        {row['va']:row['expected_hex'] for row in fresh['code_matches']}):raise ValueError('original code changed after rejected attempt')
    old_system,new_system=before.get('IAT_system_module',{}),fresh.get('IAT_system_module',{})
    iat=fresh.get('IAT');base,size=new_system.get('base'),new_system.get('size')
    if (type(iat) is not int or type(base) is not int or type(size) is not int or
        not 0<base<=iat<base+size<=2**32 or iat!=before.get('IAT') or
        any(new_system.get(name)!=old_system.get(name) for name in ('base','size')) or
        key(new_system.get('path',''))!=key(old_system.get('path','')) or
        PureWindowsPath(new_system.get('path','')).name.casefold() not in ('kernel32.dll','kernelbase.dll')):
        raise ValueError('same original system IAT required')
    observed=datetime.fromisoformat(fresh['captured_utc']);began=datetime.fromisoformat(attempt['started_utc'])
    if observed.tzinfo is None or began.tzinfo is None or observed<=began:raise ValueError('fresh post-attempt read-only proof required')
    return {'status':'no_install_verified','retry_permitted':True,'process':fresh['process'],
            'old_run_root':str(directory),'automatic_retry':False}


def verify_no_install(run_root):
    directory=run_directory(run_root)
    if (directory/'preparation.stop').exists():raise ValueError('stopped preparation cannot be recovered')
    if not (directory/'install-result.json').exists():return verify_preflight_no_install(directory)
    manifest=read(directory/'native-manifest.json')
    # Reject uncertain/installed outcomes before even the read-only game probe.
    result=read(directory/'install-result.json')
    if type(result.get('returncode')) is not int or result['returncode']!=2:
        raise ValueError('no-install verification requires loader returncode 2')
    fresh=capture_original(process=manifest['process'],run_id=manifest['run_id'])
    receipt=classify_no_install(directory,fresh)
    proof_path=directory/('recovery-no-install-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.json')
    receipt['proof_path']=str(proof_path)
    write_new(proof_path,dict(receipt,fresh_read_only=fresh))
    return receipt


def resident_identities(rows, *, state=False):
    """Exact immutable module identities, excluding old scene/gameplay data."""
    if not isinstance(rows,list) or not rows:raise ValueError('exact inert predecessor resident inventory required')
    result=[]
    for row in rows:
        if (not isinstance(row,dict) or not approved_candidate(row.get('path','')) or
            type(row.get('base')) is not int or not 0<row['base']<2**32 or
            type(row.get('size')) is not int or not 0<row['size']<2**32 or row['base']+row['size']>2**32 or
            any(row.get('state' if state else 'zero_fields',{}).get(name)!=0 for name in ZERO_FIELDS)):
            raise ValueError('exact inert predecessor resident inventory required')
        result.append({'path':key(row['path']),'base':row['base'],'size':row['size']})
    if len({row['path'] for row in result})!=len(result):raise ValueError('duplicate predecessor resident identity')
    return sorted(result,key=lambda row:row['path'])


def preflight_failure_source(directory):
    """Positive completion provenance is required; absent files are not proof."""
    forbidden=('install-attempt.json','install-result.json','native-manifest.json','installed-probe.json',
        'collector-process.json','worker-owned.json','epoch-binding.json','original-before-install.json',
        'episodes/current/collector-status.json','preparation.stop')
    if any((directory/name).exists() for name in forbidden):raise ValueError('installation/worker/stop evidence forbids preflight recovery')
    if list(directory.glob('loader-runtime-started-*.json')):raise ValueError('loader preflight already attempted; inspect only')
    attempt_path=directory/'preparation-attempt.json';failure_path=directory/'preparation-failure.json'
    if attempt_path.exists():
        attempt=read(attempt_path);failure=read(failure_path)
        if (attempt.get('source')!='native_preparation_start_v1' or attempt.get('run_root')!=str(directory) or
            not re.fullmatch('[0-9a-f]{32}',attempt.get('invocation_id','')) or
            attempt.get('resume_from') is not None or not attempt.get('next_from') or not attempt.get('next_cleanup') or
            failure.get('source')!='native_preparation_start_v1' or failure.get('invocation_id')!=attempt.get('invocation_id') or
            failure.get('stage')!='preflight' or failure.get('no_install_performed') is not True or
            failure.get('status')!='failed' or failure.get('run_root')!=str(directory)):
            raise ValueError('complete bound preflight failure required')
        return {'next_from':attempt['next_from'],'next_cleanup':attempt['next_cleanup'],
                'source':'structured_preflight_exit','source_path':str(failure_path)}
    path=directory/'preparation-helper-result.json';result=read(path)
    close=result.get('helper_close') or {};exit=close.get('helper_exit') or {};argv=close.get('helper_spawnargs') or []
    script=str(HOST_ROOT/'player_session_native.py')
    stderr=result.get('stderr','');frames=re.findall(r'  File "([^"]+)", line \d+, in ([^\r\n]+)',stderr)
    # Exact legacy fault: the recorded helper died in predecessor validation,
    # before prepare()/install(). Do not generalize arbitrary tracebacks.
    if (result.get('code')!=1 or result.get('signal') is not None or result.get('business_result') is not None or
        result.get('business_result_raw')!='' or result.get('stderr_truncated') is not False or
        close.get('source')!='actual_child_close' or close.get('exited') is not True or
        type(close.get('helper_pid')) is not int or close['helper_pid']<=0 or
        close.get('exitcode')!=1 or close.get('signal') is not None or
        exit.get('helper_exit_observed') is not True or exit.get('code')!=1 or exit.get('signal') is not None or
        len(argv)!=9 or key(argv[0])!=key(close.get('helper_spawnfile','')) or key(argv[1])!=key(script) or
        argv[2:4]!=['start','--run-root'] or key(argv[4])!=key(str(directory)) or
        argv[5]!='--next-from' or argv[7]!='--next-cleanup' or
        [name for _,name in frames]!=['<module>','main','start','next_predecessor'] or
        any(key(path)!=key(script) for path,_ in frames) or
        "process=next_predecessor(next_from,next_cleanup)['process']" not in stderr or
        not stderr.rstrip().endswith("raise ValueError('complete exact predecessor withdrawal required')\nValueError: complete exact predecessor withdrawal required".replace('\n', '\r\n')) and
        not stderr.rstrip().endswith("raise ValueError('complete exact predecessor withdrawal required')\nValueError: complete exact predecessor withdrawal required")):
        raise ValueError('known completed predecessor preflight failure required')
    return {'next_from':argv[6],'next_cleanup':argv[8],
            'source':'actual_helper_known_preflight_exit','source_path':str(path)}


def verify_preflight_no_install(directory):
    source=preflight_failure_source(directory)
    predecessor=next_predecessor(source['next_from'],source['next_cleanup'])
    fresh=capture_original(process=predecessor['process'],run_id='preflight-inspection-'+secrets.token_hex(12),
                           inspection_only=True)
    identity(fresh['process'],predecessor['process'])
    if resident_identities(fresh['resident_candidates'])!=predecessor['resident_candidates']:
        raise ValueError('exact inert predecessor resident required')
    # capture_original performs all original-code, five ABI, original IAT,
    # exact process and active-scene reads. No loader/client/collector is started.
    receipt={'status':'no_install_verified','retry_permitted':True,'automatic_retry':False,
        'recovery_mode':'next_episode_preflight','process':fresh['process'],'old_run_root':str(directory),
        'next_from':predecessor['old_run_root'],'next_cleanup':predecessor['cleanup_path']}
    proof_path=directory/('recovery-no-install-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.json')
    receipt['proof_path']=str(proof_path)
    write_new(proof_path,dict(receipt,preflight_source=source,fresh_read_only=fresh))
    return receipt


def next_predecessor(run_root,cleanup_path):
    """Read only exact process/withdrawal metadata; never return prior game state."""
    directory=run_directory(run_root);path=Path(cleanup_path).resolve()
    if path.parent.parent!=directory/'sessions' or path.name!='native-cleanup.json':
        raise ValueError('exact predecessor native cleanup required')
    manifest=read(directory/'native-manifest.json');proof=read(path)
    worker_exit=read(directory/'operator-worker-exit.json')
    native=proof.get('native_cleanup',{});verification=native.get('verification',{})
    binding=native.get('binding',{});process=manifest.get('process',{})
    if (proof.get('status')!='cleaned' or proof.get('native_cleanup_verified') is not True or
        native.get('fully_withdrawn') is not True or verification.get('fully_withdrawn') is not True or
        verification.get('issues')!=[] or verification.get('IAT_restored') is not True or
        native.get('collector_exit',{}).get('exited') is not True or
        not approved_candidate(manifest.get('candidate','')) or
        binding.get('run_id')!=manifest.get('run_id') or key(binding.get('candidate',''))!=key(manifest.get('candidate','')) or
        verification.get('binding')!=binding or
        any(verification.get('after',{}).get(name)!=0 for name in ZERO_FIELDS) or
        binding.get('pid')!=process.get('pid') or binding.get('process_creation')!=process.get('creation_time_filetime') or
        worker_exit.get('source')!='actual_child_close' or worker_exit.get('exited') is not True or
        worker_exit.get('exitcode')!=0 or worker_exit.get('signal') is not None or
        worker_exit.get('worker_exit',{}).get('worker_exit_observed') is not True or
        run_directory(worker_exit.get('run_root',''))!=directory):
        raise ValueError('complete exact predecessor withdrawal required')
    identity(process,process)
    residents=resident_identities(verification.get('resident_candidates'),state=True)
    if key(manifest['candidate']) not in {row['path'] for row in residents}:
        raise ValueError('exact inert predecessor resident inventory required')
    return {'process':process,'old_run_root':str(directory),'cleanup_path':str(path),'resident_candidates':residents}


def start(run_root,*,resume_from=None,next_from=None,next_cleanup=None,
          knowledge_mode='official_standard',shared_knowledge_path=None,shared_experience_dir=None,
          inherit_knowledge_from=None,install_only=False):
    """Normal app's lazy on-load entry; exactly one loaded target process."""
    from tools.stage2_readprobe import WinAPI,WinReader
    knowledge_mode, resolved_shared_path = _resolve_knowledge_settings(knowledge_mode, shared_knowledge_path)
    directory=run_directory(run_root)
    if (directory/'preparation.stop').exists():return cleanup(directory)
    try:directory.mkdir(parents=True,exist_ok=False)
    except FileExistsError:
        if set(directory.iterdir())=={directory/'preparation.stop'}:return cleanup(directory)
        raise
    attempt={'source':'native_preparation_start_v1','invocation_id':secrets.token_hex(16),'run_root':str(directory),
        'resume_from':None if resume_from is None else str(run_directory(resume_from)),
        'next_from':None if next_from is None else str(run_directory(next_from)),
        'next_cleanup':None if next_cleanup is None else str(Path(next_cleanup).resolve())}
    write_new(directory/'preparation-attempt.json',attempt)
    stage='preflight'
    try:
        recovery=None
        if next_from is not None:
            if resume_from is not None or next_cleanup is None:raise ValueError('exclusive next predecessor and cleanup required')
            process=next_predecessor(next_from,next_cleanup)['process']
        elif next_cleanup is not None:raise ValueError('next cleanup requires predecessor')
        elif resume_from is not None:
            recovery=verify_no_install(resume_from);process=recovery['process']
        else:
            win=WinAPI();selected=key(game_executable())
            targets=[row for row in win.processes() if key(row.get('path',''))==selected]
            if len(targets)!=1:raise ValueError('exactly one process from the selected StarCraft.exe path is required')
            reader=WinReader(win,targets[0]['pid'])
            try:process=reader.metadata()
            finally:reader.close()
        prepared=prepare(directory,process=process,resume_from=resume_from,
            recovery_receipt=None if recovery is None else recovery['proof_path'],next_from=next_from,next_cleanup=next_cleanup,
            start_invocation_id=attempt['invocation_id'],
            knowledge_mode=knowledge_mode,shared_knowledge_path=resolved_shared_path,
            shared_experience_dir=shared_experience_dir,
            inherit_knowledge_from=inherit_knowledge_from)
        if prepared.get('cancelled'):return cleanup(directory)
        if (directory/'preparation.stop').exists():return cleanup(directory)
        stage='installation'
        install(directory)
        if install_only:
            return dict(prepared,status='installed',run_root=str(directory),installed=True)
        # Once installed always establish the owned drain path, including a
        # cancellation arriving immediately after LoadLibrary/SCAPI_Start.
        owned=ensure_collector(directory);bound=bind(directory)
        if (directory/'preparation.stop').exists():return cleanup(directory)
        return dict(prepared,**bound,status='prepared',collector_pid=owned['pid'],
            collector_process=owned['process'],run_root=str(directory))
    except Exception as error:
        result={'source':'native_preparation_start_v1','invocation_id':attempt['invocation_id'],
                'stage':stage,'no_install_performed':stage=='preflight','error_type':type(error).__name__,
                'status':'failed','reason':str(error),'run_root':str(directory),'automatic_retry':False,
                'cleanup':cleanup(directory)}
        write_new(directory/'preparation-failure.json',result)
        return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=('prepare','install','collect','bind','start','cleanup','verify-no-install','cleanup-takeover','cleanup-resume'))
    parser.add_argument('--run-root',type=Path,required=True)
    parser.add_argument('--pid',type=int);parser.add_argument('--creation-filetime',type=int)
    parser.add_argument('--resume-from',type=Path)
    parser.add_argument('--next-from',type=Path);parser.add_argument('--next-cleanup',type=Path)
    parser.add_argument('--worker-exit-proof',type=Path)
    parser.add_argument('--helper-exit-proof',type=Path);parser.add_argument('--partial-invocation',type=Path)
    parser.add_argument('--knowledge-mode',choices=('official_standard','isolated_scope'),default='official_standard')
    parser.add_argument('--shared-knowledge-path',type=Path)
    parser.add_argument('--shared-experience-dir',type=Path)
    parser.add_argument('--inherit-knowledge-from',type=Path,action='append',default=[])
    parser.add_argument('--install-only',action='store_true')
    parser.add_argument('--collector-pid',type=int)
    args=parser.parse_args()
    try:require_native_game()
    except ValueError as error:
        print(json.dumps({'status':'failed','reason':str(error),'automatic_retry':False}));return 1
    directory=run_directory(args.run_root)
    if args.resume_from is not None and args.mode!='start':parser.error('--resume-from is start-only')
    if (args.next_from is not None or args.next_cleanup is not None) and args.mode!='start':parser.error('--next-from/--next-cleanup are start-only')
    if args.worker_exit_proof is not None and args.mode!='cleanup-takeover':parser.error('--worker-exit-proof is cleanup-takeover-only')
    if (args.helper_exit_proof is not None or args.partial_invocation is not None) and args.mode!='cleanup-resume':
        parser.error('--helper-exit-proof/--partial-invocation are cleanup-resume-only')
    if args.inherit_knowledge_from and args.mode!='start':
        parser.error('--inherit-knowledge-from is start-only')
    if args.install_only and args.mode!='start':parser.error('--install-only is start-only')
    if args.collector_pid is not None and args.mode not in ('bind','cleanup'):
        parser.error('--collector-pid is bind/cleanup-only')
    if args.mode=='start':
        result=start(directory,resume_from=args.resume_from,next_from=args.next_from,next_cleanup=args.next_cleanup,
                     knowledge_mode=args.knowledge_mode,shared_knowledge_path=args.shared_knowledge_path,
                     shared_experience_dir=args.shared_experience_dir,
                     inherit_knowledge_from=args.inherit_knowledge_from,install_only=args.install_only)
    elif args.mode=='verify-no-install':
        try:result=verify_no_install(directory)
        except Exception as error:result={'status':'cleanup_unconfirmed','retry_permitted':False,'reason':str(error),'automatic_retry':False}
    elif args.mode=='cleanup':result=cleanup(directory,collector_pid=args.collector_pid)
    elif args.mode in ('cleanup-takeover','cleanup-resume'):
        if args.mode=='cleanup-takeover' and args.worker_exit_proof is None:parser.error('cleanup-takeover requires actual worker exit proof')
        if args.mode=='cleanup-resume' and (args.helper_exit_proof is None or args.partial_invocation is None):
            parser.error('cleanup-resume requires actual helper completion and exact partial invocation')
        try:
            result=(cleanup_takeover(directory,worker_exit_proof=args.worker_exit_proof) if args.mode=='cleanup-takeover' else
                    cleanup_resume(directory,helper_exit_proof=args.helper_exit_proof,partial_invocation=args.partial_invocation))
        except Exception as error:
            # A foreground/identity/read-only preflight failure must be visible
            # to the Stop UI. Never manufacture a marker or overwrite the
            # retained result of an already published/unknown cleanup attempt.
            result={'status':'cleanup_unconfirmed','native_cleanup_verified':False,
                'reason':str(error),'error_type':type(error).__name__,'automatic_retry':False,
                'run_root':str(directory),'takeover_attempt_recorded':(directory/'cleanup-takeover-attempt.json').exists(),
                'continuation_attempt_recorded':(directory/'cleanup-resume-attempt.json').exists()}
    elif args.mode=='prepare':
        if not args.pid or not args.creation_filetime:parser.error('prepare requires exact PID and creation FILETIME')
        result=prepare(directory,process={'pid':args.pid,'creation_time_filetime':args.creation_filetime,
                       'path':str(PureWindowsPath(game_executable()))},
                       knowledge_mode=args.knowledge_mode,shared_knowledge_path=args.shared_knowledge_path,
                       shared_experience_dir=args.shared_experience_dir)
    elif args.pid is not None or args.creation_filetime is not None:parser.error('identity is pinned by prepare')
    elif args.mode=='install':result=install(directory)
    elif args.mode=='bind':result=bind(directory,collector_pid=args.collector_pid)
    else:
        from tools.stage4_event_collector import main as collect
        manifest=read(directory/'native-manifest.json');cls,_=pinned_client(directory)
        episode=directory/'episodes/current'
        sys.argv=[sys.argv[0],'--pid',str(manifest['process']['pid']),'--capacity','4096','--batch-limit','256',
            '--poll-ms','50','--journal',str(episode/'events.sqlite3'),'--status-file',str(episode/'collector-status.json'),
            '--stop-file',str(episode/'collector.stop')]
        return collect(client_factory=cls,evidence_root=directory)
    print(json.dumps(result,ensure_ascii=False));return 1 if result.get('status') in ('failed','cleanup_unconfirmed') else 0


if __name__=='__main__':raise SystemExit(main())
