"""List role-owned notes from a retired episode without attaching to the game."""

import argparse
from contextlib import ExitStack, closing
import json
from pathlib import Path
import sqlite3
import sys


ROLES = ('interaction', 'tactics', 'operator')
KNOWLEDGE_MODES = ('official_standard', 'isolated_scope')


def failure(reason, *, status='rejected', detail=None):
    result = dict(status=status, reason=reason, automatic_retry=False,
                  command_sent=False)
    if detail is not None:
        result['detail'] = detail
    return result


def absolute_directory(value):
    path = Path(value)
    if not path.is_absolute() or not path.is_dir():
        raise ValueError('existing absolute directory required')
    return path.resolve(strict=True)


def owned_path(path):
    if path.resolve() != path:
        raise ValueError('notebook path redirects outside its owned location')
    return path


def open_note_db(stack, path):
    if path is None or not owned_path(path).exists():
        # The API can initialize its ordinary empty schema in memory.
        return stack.enter_context(closing(sqlite3.connect(':memory:')))
    if not path.is_file():
        raise ValueError('notebook must be a file')
    connection = stack.enter_context(closing(sqlite3.connect(
        path.as_uri() + '?mode=ro', uri=True, timeout=5.0)))
    connection.execute('PRAGMA query_only=ON')
    if connection.execute('SELECT 1 FROM sqlite_schema LIMIT 1').fetchone() is None:
        return stack.enter_context(closing(sqlite3.connect(':memory:')))
    return connection


def list_retired_notes(options, request):
    if not isinstance(request, dict):
        return failure('invalid_role_experience_arguments',
                       detail='stdin must contain one JSON object')
    if request.get('operation') != 'list':
        return failure('invalid_role_experience_operation',
                       detail='retired episode notes support list only')
    if request.get('role', options.role) != options.role:
        return failure('invalid_experience_author_role')

    run = absolute_directory(options.run_root)
    profile = owned_path(run / 'profile')
    if not profile.is_dir():
        raise ValueError('retired episode profile directory is unavailable')
    manifest_path = owned_path(run / 'profile-manifest.json')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8-sig'))
    profile_id = manifest['profile_id']
    if not isinstance(profile_id, str) or not profile_id.strip():
        raise ValueError('retired episode profile identity is unavailable')
    if manifest.get('knowledge_mode', options.knowledge_mode) != options.knowledge_mode:
        raise ValueError('retired episode knowledge mode changed')

    # Import the same API implementation the old episode used. The caller
    # supplies its configured public API root, never a path from a role tool.
    api_root = absolute_directory(options.api_root)
    sys.path.insert(0, str(api_root))
    sys.dont_write_bytecode = True
    from scapi.experience import ExperienceStore, execute_role_experience

    with ExitStack() as stack:
        episode = open_note_db(stack, profile / f'experience-{options.role}.sqlite3')
        shared = None
        if options.knowledge_mode == 'official_standard':
            shared_dir = Path(options.shared_experience_dir or '')
            if not shared_dir.is_absolute():
                raise ValueError('configured shared experience directory must be absolute')
            shared_dir = shared_dir.resolve()
            # An episode-only list still uses the dual-scope cursor band in
            # official mode, even when the shared notebook is absent or unused.
            shared_path = (None if request.get('scope') == 'episode' else
                           shared_dir / f'{options.role}.sqlite3')
            shared = open_note_db(stack, shared_path)
        store = ExperienceStore(episode, profile_id=profile_id,
                                shared_store=shared, shared_profile_id='official_standard')
        return execute_role_experience(store, role=options.role, args=request,
                                       runtime_run_ref=options.run_ref, offline=False)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--api-root', required=True)
    parser.add_argument('--run-root', required=True)
    parser.add_argument('--role', required=True, choices=ROLES)
    parser.add_argument('--knowledge-mode', required=True, choices=KNOWLEDGE_MODES)
    parser.add_argument('--run-ref', default='retired')
    parser.add_argument('--shared-experience-dir')
    options = parser.parse_args(argv)
    try:
        request = json.loads(sys.stdin.buffer.read().decode('utf-8-sig'))
    except (UnicodeError, ValueError):
        result = failure('invalid_role_experience_arguments',
                         detail='stdin must contain one JSON object')
    else:
        try:
            result = list_retired_notes(options, request)
        except Exception:
            # The result crosses the host boundary, so leave database paths
            # and SQL diagnostics local just as the live experience tool does.
            result = failure('role_experience_storage_unavailable', status='unavailable',
                             detail='retired episode notes are unavailable')
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + '\n').encode('utf-8'))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
