"""Public single-request client; never reads host config/receipts or the game."""
from pathlib import Path
import argparse
import json
import os
import re
import secrets
import sys
import time

ID=re.compile(r'^[0-9a-f]{32}$')


def write_atomic(path,value):
    path=Path(path);temporary=path.with_name('.'+path.name+'.'+secrets.token_hex(6)+'.tmp')
    with temporary.open('x',encoding='utf-8',newline='\n') as stream:
        json.dump(value,stream,ensure_ascii=False);stream.write('\n');stream.flush();os.fsync(stream.fileno())
    if path.exists():temporary.unlink();raise FileExistsError(path)
    os.rename(temporary,path)


def wait_for(path,directory,timeout,*,clock=time.monotonic,sleep=time.sleep):
    deadline=clock()+timeout
    while True:
        if path.is_file():return True
        if (directory/'.stopped').exists() or clock()>=deadline:return False
        sleep(min(.05,max(0,deadline-clock())))


def print_file(path,output):
    text=path.read_text(encoding='utf-8')
    output.write(text);output.flush()


def client(directory,*,startup=False,request_text=None,result_id=None,timeout=45,
           output=None,clock=time.monotonic,sleep=time.sleep):
    directory=Path(directory)
    if not directory.is_absolute():raise ValueError('absolute public directory required')
    directory=directory.resolve();output=sys.stdout if output is None else output
    if type(timeout) not in (int,float) or not 0<timeout<=45:raise ValueError('timeout must be >0 and <=45 seconds')
    if sum((startup,request_text is not None,result_id is not None))!=1:
        raise ValueError('choose one startup, request or existing result read')
    def emit(value):output.write(json.dumps(value,ensure_ascii=False)+'\n');output.flush()
    if startup:
        if not wait_for(directory/'.ready',directory,timeout,clock=clock,sleep=sleep):
            emit({'type':'error','result':{'status':'unavailable','reason':'startup_not_ready','automatic_retry':False}});return 1
        metadata=json.loads((directory/'server.json').read_text(encoding='utf-8'))
        print_file(directory/'startup.jsonl',output)  # Flush BEFORE acknowledging delivery.
        ack=directory/'startup.ack.json'
        if not ack.exists():write_atomic(ack,{'server_id':metadata['server_id'],'delivered':True})
        return 0
    if result_id is not None:
        if not isinstance(result_id,str) or ID.fullmatch(result_id) is None:raise ValueError('valid existing request_id required')
        transport_id=result_id
    else:
        if not (directory/'startup.ack.json').is_file():
            emit({'type':'response','id':None,'result':{'status':'unavailable','reason':'read_startup_first','automatic_retry':False}});return 1
        if (directory/'.stopped').exists():
            emit({'type':'response','id':None,'result':{'status':'unavailable','reason':'mailbox_stopped','automatic_retry':False}});return 1
        try:
            request=json.loads(request_text.lstrip('\ufeff'))
            if not isinstance(request,dict):raise ValueError('request object required')
        except (ValueError,TypeError) as exc:
            evidence=directory/'client-errors'/(secrets.token_hex(16)+'.json')
            write_atomic(evidence,{'raw_request':request_text,'error':str(exc),'submitted':False})
            emit({'type':'response','id':None,'result':{'status':'rejected','reason':'invalid_json','automatic_retry':False},
                  'input_evidence':str(evidence)});return 1
        transport_id=secrets.token_hex(16)
        # Only one immutable request is ever submitted. Timeout never resubmits.
        write_atomic(directory/'requests'/(transport_id+'.request.json'),request)
    response=directory/'responses'/(transport_id+'.jsonl')
    complete=directory/'responses'/(transport_id+'.done')
    if not wait_for(complete,directory,timeout,clock=clock,sleep=sleep):
        emit({'type':'error','request_id':transport_id,'result':{'status':'outcome_unknown',
            'reason':'response_not_observed_do_not_resend','automatic_retry':False}});return 2
    print_file(response,output)
    return 0


def main(argv=None):
    if hasattr(sys.stdout,'reconfigure'):sys.stdout.reconfigure(encoding='utf-8')
    parser=argparse.ArgumentParser()
    parser.add_argument('--directory',required=True)
    modes=parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--startup',action='store_true');modes.add_argument('--request-stdin',action='store_true')
    modes.add_argument('--result-id')
    parser.add_argument('--timeout-seconds',type=float,default=45)
    args=parser.parse_args(argv)
    try:
        text=None
        if args.request_stdin:
            text=(sys.stdin.buffer.read().decode('utf-8-sig') if hasattr(sys.stdin,'buffer') else sys.stdin.read())
        return client(args.directory,startup=args.startup,request_text=text,result_id=args.result_id,timeout=args.timeout_seconds)
    except (OSError,ValueError,TypeError):
        print(json.dumps({'type':'error','result':{'status':'unavailable','reason':'public_transport_unavailable',
              'automatic_retry':False}}),flush=True);return 1


if __name__=='__main__':raise SystemExit(main())
