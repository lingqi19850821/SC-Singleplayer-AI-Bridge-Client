"""Seed only a caller-created, empty disposable directory, via the actual v63 writer."""
import json
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[1])
from scapi.experience import ExperienceStore, execute_role_experience

root = Path(sys.argv[2]).resolve(strict=True)
benchmark = sys.argv[3:] == ['--benchmark']
shared = root / 'shared'
run = root / 'run'
profile = run / 'profile'
shared.mkdir()
profile.mkdir(parents=True)
roles = ('interaction', 'operator', 'tactics')
unique = {
    'interaction': '保存操作：Game Menu > Save Game. Click Save on the left. Cancel is on the right.',
    'operator': 'Send a mechanic to repair damaged buildings and restore their health.',
    'tactics': 'An airplane carries passengers over a lake.'
}
manifest = dict(profile_id='fixture', knowledge_mode='official_standard', profile_dir=str(profile),
                role_experience_paths={}, shared_experience_paths={})
ids = {}
for role in roles:
    path = profile / ('experience-' + role + '.sqlite3')
    global_path = shared / (role + '.sqlite3')
    manifest['role_experience_paths'][role] = str(path)
    manifest['shared_experience_paths'][role] = str(global_path)
    store = ExperienceStore(path, profile_id='fixture', shared_store=global_path)

    def add(text, tag, scope='global'):
        value = execute_role_experience(store, role=role, runtime_run_ref='current:1',
                                        args=dict(operation='record', scope=scope,
                                                  content=text, tags=[tag]))
        if value['status'] != 'recorded':
            raise RuntimeError(value)
        return value['entry_id']
    try:
        for sample in range(1000 if benchmark else 71):
            add(f'Archive {role} {sample} moving the camera between two valleys.', 'archive')
        add('Load Game opens the recorded session.' if role == 'interaction'
            else 'A book about orchards and fruit.', 'alternative')
        ids[role] = add(unique[role], 'distinct')
        if role == 'interaction':
            add('Tracking the trail. ' * 65 + ' ganymede-tail', 'long')
        if benchmark:
            def case(key, text, tag):
                ids[role + ':' + key] = add(text, tag)
            if role == 'interaction':
                case('load', 'Use Load Game to restore a saved mission.', 'restore')
                case('pause', 'Pause with the menu and leave it open.', 'pause')
            if role == 'operator':
                case('barracks', 'Select a Barracks to inspect its training queue.', 'production')
                case('tail', 'Looking for a safe route. ' * 60 + 'The eastern port is closed during storms.', 'tide')
            if role == 'tactics':
                case('long', 'A note on supplies. ' * 65 + 'The bridge is unsafe after the floods.', 'bridge')
                seed = add('The north crossing is always safe.', 'ford')
                counter = execute_role_experience(store, role=role, runtime_run_ref='current:1',
                    args=dict(operation='refute', entry_id=seed, scope='global',
                              content='Counterexample. The north crossing failed at high tide.'))
                assert counter['status'] == 'recorded', counter
                ids['tactics:counter'] = counter['entry_id']
        local = add('Current local entry for ' + role, 'local', 'episode')
        if role == 'tactics':
            revision = execute_role_experience(store, role=role, runtime_run_ref='current:1',
                args=dict(operation='revise', entry_id=local, scope='episode',
                          content='Current local entry for tactics'))
            assert revision['status'] == 'recorded', revision
            ids['latest_local'] = revision['entry_id']
    finally:
        store.close()

(run / 'profile-manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
print(json.dumps(ids))
