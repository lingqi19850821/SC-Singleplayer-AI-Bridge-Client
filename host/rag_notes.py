"""Host-only JSONL reader for role-owned v63 notebooks.

The Host supplies identity and directories. Only the local ranker receives
search candidates. It must discard provisional chunks on any terminal error.
The worker opens fresh read-only connections without initializing the schema.
"""

from contextlib import closing, contextmanager
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from threading import Event, Lock
import unicodedata


OFFICIAL = 'official_standard'
EPISODE_BASE = 1_000_000_000
MAX_SAFE = 2**53 - 1
TABLE = 'experience_entry_v1'
CHUNK_ROWS = 32
CHUNK_TARGET = 65536
WARM_ROWS = 8


class Rejected(Exception):
    pass


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def validate(request):
    if request.get('role') not in ('operator', 'interaction', 'tactics'):
        raise Rejected('invalid_experience_author_role')
    if request.get('knowledge_mode') not in (OFFICIAL, 'isolated_scope'):
        raise Rejected('invalid_knowledge_mode')
    args = request.get('args')
    if not isinstance(args, dict) or args.get('operation') not in ('search', 'get'):
        raise Rejected('invalid_role_experience_operation')
    search = args['operation'] == 'search'
    allowed = {'operation', 'scope', 'cursor', 'limit', 'text_budget_bytes'}
    allowed.update(('query', 'tags') if search else ('entry_id', 'history'))
    if args.keys() - allowed:
        raise Rejected('invalid_role_experience_arguments')
    opts = {k: v for k, v in args.items() if v is not None}
    if opts.setdefault('scope', 'all') not in ('all', 'episode', 'global'):
        raise Rejected('invalid_experience_scope')
    if 'warm_after' in request:
        after = request['warm_after']
        if (not search or opts['scope'] == 'all' or request.get('stream')
                or type(after) is not int or not 0 <= after <= MAX_SAFE
                or set(opts) - {'operation', 'scope'}):
            raise Rejected('invalid_warm_page')
    elif search:
        tags = opts.get('tags', [])
        if (not isinstance(tags, list) or not all(map(nonempty, tags))
                or not (tags or nonempty(opts.get('query')))
                or not isinstance(opts.get('query', ''), str)):
            raise Rejected('invalid_search_selector')
    elif not nonempty(opts.get('entry_id')) or type(opts.get('history', False)) is not bool:
        raise Rejected('invalid_get_selector')
    for key, default, low, high in (('cursor', 0, 0, MAX_SAFE), ('limit', 32, 1, 64),
                                    ('text_budget_bytes', 65536, 1, MAX_SAFE)):
        val = opts.setdefault(key, default)
        if type(val) is not int or not low <= val <= high:
            raise Rejected('invalid_' + key)
    return opts


def absolute(value):
    if not nonempty(value) or not Path(value).is_absolute():
        raise Rejected('invalid_notebook_directory')
    return Path(value).resolve()


def owned(path):
    if path.resolve() != path or path.is_symlink():
        raise Rejected('notebook_path_mismatch')
    return path


def sources(request, scope):
    role = request['role']
    official = request['knowledge_mode'] == OFFICIAL
    run = request.get('run_root')
    manifest = {}
    if run is not None:
        run = absolute(run)
        profile = owned(run / 'profile')
        manifest = json.loads(owned(run / 'profile-manifest.json').read_text(encoding='utf-8-sig'))
        if (not profile.is_dir() or not nonempty(manifest.get('profile_id'))
                or manifest.get('knowledge_mode') != request['knowledge_mode']
                or Path(manifest.get('profile_dir', profile)) != profile):
            raise Rejected('notebook_profile_mismatch')
    if official and scope != 'episode':
        shared = absolute(request.get('shared_experience_dir'))
        path = owned(shared / (role + '.sqlite3'))
        if ('shared_experience_paths' in manifest
                and Path(manifest['shared_experience_paths'][role]) != path):
            raise Rejected('notebook_path_mismatch')
        yield path, OFFICIAL, 'global', 0
    if run is not None and scope != 'global':
        path = owned(profile / f'experience-{role}.sqlite3')
        if ('role_experience_paths' in manifest
                and Path(manifest['role_experience_paths'][role]) != path):
            raise Rejected('notebook_path_mismatch')
        yield path, manifest['profile_id'], 'episode', EPISODE_BASE if official else 0


def json_size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(',', ':'),
                          allow_nan=False).encode('utf-8'))


def decode(row, scope):
    # v63 checks both indexed identity and serialized bytes before adding scope.
    raw = row['payload']
    item = json.loads(raw)
    if (not isinstance(raw, str) or type(row['payload_bytes']) is not int
            or len(raw.encode('utf-8')) != row['payload_bytes']
            or json_size(item) != row['payload_bytes']
            or item.get('scope', scope) != scope
            or any(item.get(k) != row[k] for k in (
                'entry_id', 'root_id', 'parent_id', 'kind', 'relation', 'content', 'author_role'))
            or item['kind'] not in ('observation', 'inference')
            or item['relation'] not in ('initial', 'revision', 'counterexample')
            or item['status'] != ('refuted' if item['relation'] == 'counterexample' else 'recorded')
            or item['epistemic_status'] != 'player_authored_not_api_verified'
            or type(item['confidence']) not in (float, int) or not 0 <= item['confidence'] <= 1
            or not isinstance(item['tags'], list)
            or not isinstance(item['provenance'], list) or not item['provenance']
            or not all(map(nonempty, item['tags'] + item['provenance']))
            or not all(nonempty(item[k]) for k in ('entry_id', 'root_id', 'content',
                        'applicability', 'run_ref', 'recorded_at_utc'))):
        raise ValueError('inconsistent experience payload')
    item['scope'] = scope
    return item


@contextmanager
def database(path):
    """Reuse one verified handle per search. No open cursor between pages."""
    # Do not use immutable=1. Active API writers may commit in WAL mode.
    try:
        owned(path).stat()
    except FileNotFoundError:
        yield None
        return
    for suffix in ('-wal', '-shm', '-journal'):
        owned(path.with_name(path.name + suffix))
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True,
                                 isolation_level=None, timeout=0.05)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA trusted_schema=OFF')
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                          (TABLE,)).fetchone():
            raise ValueError('unexpected schema')
        columns = {r[1] for r in db.execute('PRAGMA table_info(experience_entry_v1)')}
        if 'author_role' not in columns:
            # Legacy schema: v63 assigns these rows to legacy_unassigned during
            # migration. A read-only helper cannot migrate or infer an owner.
            if {'seq', 'profile', 'entry_id', 'root_id', 'parent_id', 'payload', 'payload_bytes',
                    'kind', 'relation', 'content'} <= columns:
                yield None
                return
            raise ValueError('unexpected schema')
        yield db


def rows(db, profile, scope, role, opts, after, count):
    if db is None:
        return
    where = ['e.profile=?', 'e.author_role=?', 'e.seq>?']
    params = [profile, role, after]
    if 'entry_id' in opts:
        where.append('''e.root_id=(SELECT root_id FROM experience_entry_v1
                        WHERE profile=? AND author_role=? AND entry_id=?)''')
        params.extend((profile, role, opts['entry_id']))
    if not opts.get('history'):
        where.append('''NOT EXISTS (SELECT 1 FROM experience_entry_v1 n
            WHERE n.profile=e.profile AND n.root_id=e.root_id AND n.seq>e.seq)''')
    # Unary + leaves the TEXT role equality intact, but keeps SQLite from
    # scanning the role's entire preceding history for every row. Seek the
    # (profile, root_id, seq) index and check ownership within that root.
    statement = '''SELECT e.seq,e.payload_bytes,e.payload,e.entry_id,e.root_id,e.parent_id,
                   e.kind,e.relation,e.content,e.author_role,
                   EXISTS(SELECT 1 FROM experience_entry_v1 h
                     WHERE h.profile=e.profile AND +h.author_role=e.author_role
                     AND h.root_id=e.root_id AND h.seq<e.seq) AS has_history
                   FROM experience_entry_v1 e
                   WHERE ''' + ' AND '.join(where) + ' ORDER BY e.seq LIMIT ?'
    with closing(db.execute(statement, params + [count])) as cursor:
        for row in cursor:
            item = decode(row, scope)
            if opts['operation'] == 'search':
                item['has_history'] = bool(row['has_history'])
                item['_profile'] = profile
            yield row['seq'], item


# Expand only equivalent vocabulary, never facts or strategies. Keep save/load
# distinct even for English menu phrases with the common word "Game".
COMMANDS = (
    ('攻城模式', '架炮', 'siege mode'),
    ('坦克模式', '收炮', '机动形态', 'tank mode'),
    ('原地坚守', '坚守', 'hold position'),
    ('雷达扫描', '扫描', 'scanner sweep'),
    ('升空', '起飞', 'liftoff', 'lift off'),
)
ALIASES = (
    ('保存', '存档', '存盘', 'save', 'saving'),
    ('读档', '读取存档', '载入存档', '载入', '加载游戏', 'load', 'loading', 'reload'),
    ('暂停', 'pause', 'paused'), ('继续游戏', 'resume', 'unpause'),
    ('检查点', 'checkpoint'), ('快捷键', '热键', 'hotkey', 'hotkeys'),
    ('小地图', 'minimap'), ('编队', 'control group'),
    ('补给站', '补给仓', 'supply depot'), ('兵营', 'barracks'),
    ('指挥中心', 'command center'), ('精炼厂', '炼气厂', 'refinery'),
    ('星际港', '星港', 'starport'), ('科学球', '科技球', 'science vessel'),
    ('医疗兵', 'medic'), ('运输机', 'dropship'), ('碉堡', '地堡', 'bunker'),
    ('陆战队员', '机枪兵', 'marine', 'marines'), ('攻城坦克', 'siege tank'),
    ('采矿', '挖矿', 'mining'), ('防御矩阵', 'defensive matrix'),
    ('辐射', 'irradiate', 'irradiation'),
    ('探测器', '探测', '反隐', 'detector', 'detectors', 'detection'),
    ('维修', '修理', 'repair', 'repairing', 'repairs', 'repaired'),
    *COMMANDS,
)
GROUP = {name: i for i, names in enumerate(ALIASES) for name in names}
COMMAND_GROUPS = {GROUP[names[0]] for names in COMMANDS}
OPPOSITES = ({GROUP['save'], GROUP['load']}, {GROUP['pause'], GROUP['resume']},
             {GROUP['siege mode'], GROUP['tank mode']})
WORD_CHAR = r'[^\W_\u3400-\u9fff]'
WORD_RUN = re.compile(WORD_CHAR + '+')
TOKEN = re.compile(r'[\u3400-\u9fff]+|' + WORD_RUN.pattern)
# English commands can abut Chinese text. Use the same word boundaries as
# TOKEN, compiling only fixed vocabulary, never the user's query.
COMMAND_PHRASES = {
    word: re.compile(f'(?<!{WORD_CHAR})' + '[ -]'.join(map(re.escape, word.split())) +
                     f'(?!{WORD_CHAR})')
    for group in COMMANDS for word in group if ' ' in word
}
COMMON = set('the a an are for is of on in that it from to you can do i we how what when where '
             'with my and or this at will should game please 如何 怎样 什么 怎么 是否 可以 哪些 时候'.split())


def normalize(value):
    value = unicodedata.normalize('NFKC', value).casefold().replace('_', ' ')
    return re.sub(r'(读取|载入|加载)存档', '读档', ' '.join(value.split()))


def terms(text):
    result = set()
    for token in TOKEN.findall(text):
        if len(token) > 1 and '\u3400' <= token[0] <= '\u9fff':
            result.update(token[i:i+2] for i in range(len(token)-1))
        else:
            result.add(token)
    return result


def contains(word, text, tokens):
    if word in COMMAND_PHRASES:
        return word.partition(' ')[0] in tokens and COMMAND_PHRASES[word].search(text) is not None
    return word in tokens if word.isascii() and ' ' not in word else word in text


def concepts(text, tokens, candidates=range(len(ALIASES))):
    return {i for i in candidates if any(contains(word, text, tokens) for word in ALIASES[i])}


def scorer(query):
    phrase = normalize(query)
    keywords = terms(phrase)
    if len(keywords) > 1:
        keywords -= COMMON
    groups = concepts(phrase, keywords)
    opposites = [pair for pair in OPPOSITES if groups & pair]
    candidates = groups.union(*opposites)
    command_parts = {
        group: {part for name in ALIASES[group] if contains(name, phrase, keywords)
                for part in terms(name)}
        for group in groups & COMMAND_GROUPS
    }

    def inspect(field):
        text = normalize(field)
        tokens = terms(text)
        direct = phrase in text if not phrase.isascii() or ' ' in phrase else phrase in tokens
        known = concepts(text, tokens, candidates) if candidates else set()
        hits = keywords & tokens
        # Do not let "tank model", disconnected words or Chinese bigrams
        # re-enter through substring or keyword scoring after a phrase miss.
        for group, parts in command_parts.items():
            if group not in known:
                direct = False
                hits -= parts
        return direct, hits, known

    # Tags and applicability often repeat. Keep this bounded scratch cache
    # strictly inside one request, with no long text or cross-role retention.
    small = lru_cache(maxsize=128)(inspect)

    def score(item):
        if not phrase:
            return 1.0
        total = 0.0
        matches, aliases, all_groups = set(), set(), set()
        exact = False
        # A pair of independent tags is not a compound command.
        tags = (' / ' if command_parts else ' ').join(item['tags'])
        for field, weight in ((item['content'], 1), (tags, 1.3),
                              (item['applicability'], 0.6)):
            direct, hits, known = small(field) if len(field) <= 128 else inspect(field)
            senses = groups & known
            total += weight * (3 * direct + len(hits) + 2 * len(senses))
            matches.update(hits)
            aliases.update(senses)
            all_groups.update(known)
            exact |= direct
        # A shared menu term cannot make Load a result for Save or vice versa.
        # Also separate Pause/Resume and Siege/Tank Mode. A comparison stays eligible.
        for pair in opposites:
            if all_groups & pair and not aliases & pair:
                item['_conflict'] = True
                return 0.0
        # Keep precise names and aliases. Do not surface a shared filler word
        # or a single bigram from a longer question as a lexical result.
        if not (exact or aliases or (matches and (len(keywords) == 1 or
                                                 len(matches) >= max(2, len(keywords) * .4)))):
            return 0.0
        if len(item['content']) > 300:
            item['_anchor'] = anchor(item['content'], phrase, matches, aliases)
        return round(total, 4)
    return score


def anchor(content, phrase, matches, groups):
    """Choose the densest matching region in original Unicode code points."""
    words = matches | {word for group in groups for word in ALIASES[group]}
    commands = {word for group in groups & COMMAND_GROUPS for word in ALIASES[group]}
    best, position = None, None
    # Normalize in overlapping windows so compatibility forms and collapsed
    # whitespace cannot shift positions in the original text.
    for start in range(0, len(content), 100):
        # A window ending midway through "repairable" must not invent "repair".
        left, right = start, min(start+200, len(content))
        if left and (cut := WORD_RUN.match(content, left-1, right)):
            left = cut.end()
        if WORD_RUN.match(content, right, right+1):
            while right > left and WORD_RUN.match(content, right-1, right):
                right -= 1
        text = normalize(content[left:right])
        tokens = terms(text)
        found = {word for word in words if contains(word, text, tokens)}
        if found:
            command = bool(found & commands)
            exact = phrase in text and (not commands or command)
            rank = (exact, command, len(found))
            if best is None or rank > best:
                best, position = rank, min(start+100, len(content))
    return position


def search_pages(db, profile, scope, role, opts, score, tags, cancel):
    """Keyset pages. Release all read locks before any potentially blocked pipe write."""
    after = 0
    while True:
        if cancel and cancel.is_set():
            raise Rejected('retrieval_cancelled')
        chunk = []
        size = 0
        more = False
        with closing(rows(db, profile, scope, role, opts, after, CHUNK_ROWS)) as stream:
            for index, (seq, item) in enumerate(stream, 1):
                more = index == CHUNK_ROWS
                if not tags or tags.issubset(t.casefold() for t in item['tags']):
                    cost = json_size(item) + 1
                    if chunk and size + cost > CHUNK_TARGET:
                        more = True
                        break  # The next query starts at this unconsumed row.
                    chunk.append(item)
                    size += cost
                after = seq
        if chunk:
            # Tokenize and rank after releasing the reader lock.
            for item in chunk:
                item['lexical_score'] = score(item)
            yield chunk
        if not more:
            return


def retrieve(request, emit, cancel=None):
    opts = validate(request)
    if request.get('run_root') is None and opts['scope'] == 'episode':
        return dict(status='unavailable', reason='game_not_connected')
    search = opts['operation'] == 'search'
    tags = {t.casefold() for t in opts.get('tags', [])}
    score = scorer(opts.get('query', ''))
    entries = []
    cursor = next_cursor = opts['cursor']
    more = False
    notebooks = list(sources(request, opts['scope']))
    for source in notebooks:
        path, profile, scope, base = source
        if 'warm_after' in request:
            with database(path) as db, closing(rows(db, profile, scope, request['role'], opts,
                                                   request['warm_after'], WARM_ROWS + 1)) as stream:
                for seq, item in stream:
                    if len(entries) == WARM_ROWS:
                        more = True
                        break
                    next_cursor = seq
                    entries.append(item)
            break
        if search:
            with database(path) as db:
                for chunk in search_pages(db, profile, scope, request['role'], opts, score, tags, cancel):
                    if request.get('stream') is True:
                        emit(dict(id=request['id'], chunk=chunk))
                    else:
                        entries.extend(chunk)
            continue
        if scope == 'global' and cursor >= EPISODE_BASE:
            continue
        after = max(cursor - base, 0)
        count = opts['limit'] + 1 - len(entries)
        with database(path) as db, closing(rows(db, profile, scope, request['role'], opts,
                                               after, count)) as stream:
            for seq, item in stream:
                if len(entries) == opts['limit']:
                    more = True
                    break
                next_cursor = seq + base
                entries.append(item)
        if more:
            break
    if notebooks != list(sources(request, opts['scope'])):
        raise Rejected('notebook_profile_mismatch')
    if 'warm_after' in request:
        return dict(status='ok', entries=entries, warm_next=next_cursor if more else None)
    if search:
        return dict(status='ok', entries=entries)
    size = json_size(entries)
    if size > opts['text_budget_bytes']:
        return dict(status='rejected', reason='budget_required', entries=[], next_cursor=cursor,
                    has_more=bool(entries), required_text_budget_bytes=size,
                    text_budget_bytes=opts['text_budget_bytes'])
    return dict(status='ok', entries=entries, next_cursor=next_cursor, has_more=more, text_bytes=size)


output_lock = Lock()


def emit_json(data):
    reply = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    with output_lock:
        sys.stdout.buffer.write(reply.encode('utf-8', errors='backslashreplace') + b'\n')
        sys.stdout.buffer.flush()


def respond(line, cancel=None):
    identity = None
    try:
        request = json.loads(line.decode('utf-8-sig'))
        if not isinstance(request, dict) or not nonempty(request.get('id')):
            raise Rejected('invalid_request')
        identity = request['id']
        result = retrieve(request, emit_json, cancel)
    except Rejected as exc:
        result = dict(status='rejected', reason=str(exc))
    except sqlite3.Error as exc:
        locked = (getattr(exc, 'sqlite_errorcode', 0) or 0) & 255 in (5, 6)
        result = dict(status='unavailable', reason='experience_storage_busy' if locked
                      else 'role_experience_storage_unavailable')
    except Exception:
        result = dict(status='unavailable', reason='role_experience_storage_unavailable')
    return dict(id=identity, **result)


def serve_owner():
    # The JS worker schedules one read per role plus one warm page. Separate
    # SQLite connections keep a locked notebook from stalling all readers.
    pool = ThreadPoolExecutor(max_workers=4)
    running = {}

    def process(line, identifier, cancel):
        try:
            emit_json(respond(line, cancel))
        finally:
            running.pop(identifier, None)

    try:
        for line in sys.stdin.buffer:
            message = json.loads(line)
            if 'cancel' in message:
                event = running.get(message['cancel'])
                if event:
                    event.set()
                continue
            identifier = message['id']
            running[identifier] = event = Event()
            pool.submit(process, line, identifier, event)
    finally:
        # All stores were opened read-only. Do not wait for a paused reader
        # after the owning worker or the entire Host disappeared.
        os._exit(0)


if __name__ == '__main__':
    if '--owned' in sys.argv:
        serve_owner()
    else:
        for raw in sys.stdin.buffer:
            emit_json(respond(raw))
