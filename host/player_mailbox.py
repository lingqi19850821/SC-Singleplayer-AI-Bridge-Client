"""Root-owned serialized file transport for PlayerSession; no GUI/collector input.

Run in the parent's process/session, independently of any playing CLI lifetime.
Public files contain only the already projected PlayerSession JSONL surface.
"""
from pathlib import Path
import argparse
import json
import os
import re
import secrets
import sys
import time
import traceback

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from player_session import PlayerSession, absolute, read_json, require


ID = re.compile(r'^[0-9a-f]{32}$')


def atomic_json(path, value):
    path = Path(path)
    temporary = path.with_name('.' + path.name + '.' + secrets.token_hex(6) + '.tmp')
    with temporary.open('x', encoding='utf-8', newline='\n') as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.write('\n');stream.flush();os.fsync(stream.fileno())
    if path.exists():
        temporary.unlink()
        raise FileExistsError(path)
    os.rename(temporary, path)


class DurableOutput:
    def __init__(self, stream):self.stream=stream
    def write(self, value):return self.stream.write(value)
    def flush(self):self.stream.flush();os.fsync(self.stream.fileno())


class MailboxServer:
    def __init__(self, config, episode, directory, *, session_factory=PlayerSession,
                 notices=None, poll_seconds=.05):
        if session_factory is PlayerSession:
            raise RuntimeError('legacy_file_mailbox_cannot_deliver_automatic_model_input; '
                               'use the host role driver before opening the game API')
        self.config_path=absolute(config,'config');self.config=read_json(self.config_path)
        self.directory=absolute(directory,'directory')
        profile=absolute(self.config['profile_dir'],'profile_dir')
        configured=absolute(self.config.get('public_dir',profile/'public-io'),'public_dir')
        require(configured != profile and configured.is_relative_to(profile)
                and self.directory == configured,
                'transport directory must match exact config.public_dir within this profile')
        self.episode=absolute(episode,'episode')
        self.directory.mkdir(exist_ok=False)
        for name in ('requests','responses','processing','client-errors'):
            (self.directory/name).mkdir()
        self.server_id=secrets.token_hex(16)
        self.factory=session_factory
        self.notices=sys.stderr if notices is None else notices
        self.poll_seconds=poll_seconds
        self.session=None;self.closed=False
        atomic_json(self.directory/'server.json',{'server_id':self.server_id,'schema':'scapi.public-mailbox.v1'})

    def _notice(self,value):
        self.notices.write(json.dumps(value,ensure_ascii=False)+'\n');self.notices.flush()

    def start(self):
        # Visibility precedes each delivery callback. .ready gates complete reads.
        public=self.directory/'startup.jsonl'
        with public.open('x',encoding='utf-8',newline='\n') as stream:
            self.session=self.factory(self.config_path,self.episode,
                output=DurableOutput(stream),notices=self.notices)
            self.session.start()
            stream.flush();os.fsync(stream.fileno())
        atomic_json(self.directory/'.ready',{'server_id':self.server_id,'startup_complete':True,
            'commands_require_startup_ack':True})
        self._notice({'type':'mailbox_ready','directory':str(self.directory),'commands_require_startup_ack':True})

    def _acknowledged(self):
        try:
            ack=read_json(self.directory/'startup.ack.json')
            return ack.get('server_id') == self.server_id and ack.get('delivered') is True
        except (OSError,ValueError,TypeError):
            return False

    def _process(self,path):
        # The transport ID comes only from a fixed-width client-created filename.
        transport_id=path.name.removesuffix('.request.json')
        require(ID.fullmatch(transport_id) is not None,'invalid transport filename')
        processing=self.directory/'processing'/path.name
        os.rename(path,processing)  # Durable one-time claim; never auto-reprocess.
        final=self.directory/'responses'/(transport_id+'.jsonl')
        fatal=None
        # Each flush is an fsynced PUBLIC buffer before Runtime learns/acks.
        # The separate done marker prevents clients reading a partial JSONL file.
        with final.open('x',encoding='utf-8',newline='\n') as stream:
            output=DurableOutput(stream)
            self.session.output=output
            try:
                request=read_json(processing)
            except (ValueError,UnicodeError):
                self.session._private({'bad_transport_json':str(processing),'traceback':traceback.format_exc()})
                output.write(json.dumps({'type':'response','id':None,'result':{
                    'status':'rejected','reason':'invalid_json','automatic_retry':False}})+'\n')
                output.flush()
            else:
                if not self._acknowledged():
                    output.write(json.dumps({'type':'response','id':request.get('id') if isinstance(request,dict) else None,
                        'result':{'status':'unavailable','reason':'read_startup_first','automatic_retry':False}})+'\n')
                    output.flush()
                else:
                    try:
                        self.session.request(request)
                    except BaseException:
                        fatal=traceback.format_exc()
                        # Stop/disarm before making the failure result visible.
                        self.session.close()
                        output.write(json.dumps({'type':'error','result':{'status':'outcome_unknown',
                            'reason':'mailbox_operation_failed','automatic_retry':False}})+'\n')
                        output.flush()
            output.flush()
        atomic_json(self.directory/'responses'/(transport_id+'.done'),
                    {'server_id':self.server_id,'request_id':transport_id,'complete':True})
        if fatal is not None:
            self._notice({'type':'mailbox_failed','request_id':transport_id})
            raise RuntimeError('mailbox request failed; inspect parent private evidence')

    def serve(self, *, max_requests=None):
        """Host stop file or public finish closes in finally; no process kill."""
        processed=0
        try:
            self.start()
            while not (self.directory/'host.stop').exists():
                if self.session.runtime.finished:
                    break
                files=sorted((self.directory/'requests').glob('*.request.json'),
                    key=lambda path:(path.stat().st_mtime_ns,path.name))
                if files:
                    self._process(files[0]);processed+=1
                    if max_requests is not None and processed>=max_requests:
                        break
                else:
                    time.sleep(self.poll_seconds)
        finally:
            self.close()

    def close(self):
        if self.closed:return
        try:
            if self.session is not None:self.session.close()
        finally:
            self.closed=True
            atomic_json(self.directory/'.stopped',{'server_id':self.server_id,'stopped':True})
            self._notice({'type':'mailbox_stopped','directory':str(self.directory)})


def main(argv=None):
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',required=True);parser.add_argument('--episode',required=True)
    parser.add_argument('--directory',required=True)
    args=parser.parse_args(argv)
    try:
        MailboxServer(args.config,args.episode,args.directory).serve()
        return 0
    except BaseException:
        # No native/private trace is emitted to the public IO directory.
        print(json.dumps({'type':'mailbox_server_failed','automatic_retry':False}),file=sys.stderr,flush=True)
        return 1


if __name__=='__main__':raise SystemExit(main())
