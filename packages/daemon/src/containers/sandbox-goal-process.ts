import { createHash } from 'node:crypto';
import type { NativeGoalProcessIdentity } from '@autopod/shared';
import { z } from 'zod';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** Agent environment is delivered to the child, never to the privileged interpreter. */
export const SANDBOX_GOAL_SUPERVISOR_ENV = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/root',
  USER: 'root',
  LOGNAME: 'root',
  LANG: 'C.UTF-8',
  TERM: 'xterm-256color',
  LD_PRELOAD: '',
  LD_LIBRARY_PATH: '',
  LD_AUDIT: '',
  GLIBC_TUNABLES: '',
  GCONV_PATH: '',
  LOCPATH: '',
  PYTHONPATH: '',
  PYTHONHOME: '',
  PYTHONUSERBASE: '',
  PYTHONSTARTUP: '',
  ENV: '',
  BASH_ENV: '',
};

export function sandboxGoalProcess(containerId: string, execId: string): NativeGoalProcessIdentity {
  if (!containerId || !uuid.test(execId)) throw new Error('Invalid sandbox Goal identity');
  return {
    backend: 'sandbox',
    containerId,
    execId,
    pidPath: `/run/autopod-goal-exec-${execId}/state.json`,
  };
}

export function sandboxGoalRoot(identity: NativeGoalProcessIdentity): string {
  const expected = sandboxGoalProcess(identity.containerId, identity.execId);
  if (identity.backend !== 'sandbox' || identity.pidPath !== expected.pidPath)
    throw new Error('Invalid recorded sandbox Goal identity');
  return identity.pidPath.slice(0, -'/state.json'.length);
}

/** The non-TTY Azure stream closes stdin. Use ordered, private, complete input packets. */
export function sandboxGoalInput(
  identity: NativeGoalProcessIdentity,
  sequence: number,
  data: Buffer,
): { path: string; content: Buffer } {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || data.length > 2 * 1024 * 1024)
    throw new Error('Invalid sandbox Goal input packet');
  return {
    path: `${sandboxGoalRoot(identity)}/input-${sequence}.json`,
    content: Buffer.from(
      JSON.stringify({
        sequence,
        data: data.toString('base64'),
        length: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      }),
    ),
  };
}

const receipt = z.object({
  execId: z.string(),
  observedExit: z.boolean(),
  childStarted: z.boolean().optional(),
  exitCode: z.number().int().min(-127).max(255).optional(),
});

export function sandboxGoalExit(identity: NativeGoalProcessIdentity, raw: string): number | null {
  return sandboxProcessExit(identity, JSON.parse(raw));
}

export function sandboxProcessExit(
  identity: NativeGoalProcessIdentity,
  raw: unknown,
  requireStartedChild = false,
): number | null {
  const value = receipt.parse(raw);
  if (value.execId !== identity.execId) throw new Error('Sandbox Goal process ownership changed');
  if (!value.observedExit || (requireStartedChild && value.childStarted !== true)) return null;
  if (value.exitCode === undefined) throw new Error('Sandbox Goal process exit is unconfirmed');
  // Python reports signal termination as -signal; ContainerManager uses shell exit codes.
  return value.exitCode < 0 ? 128 - value.exitCode : value.exitCode;
}

/** Root-owned claim/exit receipts survive a lost WebSocket and cannot be written by the agent. */
export function sandboxGoalSupervisor(
  identity: NativeGoalProcessIdentity,
  command: string[],
  cwd?: string,
  environment?: Record<string, string>,
  stdin = false,
  buffered?: { maxOutputBytes: number; deadlineMs: number },
): string {
  const spec = Buffer.from(
    JSON.stringify({
      root: sandboxGoalRoot(identity),
      execId: identity.execId,
      command,
      cwd,
      environment,
      stdin,
      buffered,
    }),
  ).toString('base64');
  return `#!/usr/bin/python3 -I
import base64,binascii,ctypes,fcntl,hashlib,json,os,pathlib,signal,subprocess,sys,time,threading
spec=json.loads(base64.b64decode('${spec}'))
root=pathlib.Path(spec['root'])
if os.geteuid()!=0 or root.is_symlink() or root.stat().st_uid!=0 or root.stat().st_mode & 0o077:
    raise RuntimeError('private-supervisor-required')
if '--detach' in sys.argv:
    subprocess.Popen([sys.executable,'-I',__file__],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
    sys.exit(0)
# The Azure WebSocket owns this relay, not the supervisor. If the socket or
# its host dies, cleanup can still stop the exact child and read its receipt.
streamed=bool(spec['stdin']) and not spec.get('buffered')
if streamed and '--stream-worker' not in sys.argv and '--cancel' not in sys.argv:
    worker=subprocess.Popen([sys.executable,'-I',__file__,'--stream-worker'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
    positions={'stdout':0,'stderr':0}
    def relay():
        for name,fd in [('stdout',1),('stderr',2)]:
            try:
                with (root/('stream-'+name)).open('rb') as spool:
                    spool.seek(positions[name]);data=spool.read(65536)
            except FileNotFoundError:continue
            while data:
                n=os.write(fd,data);positions[name]+=n;data=data[n:]
    try:
        while worker.poll() is None:
            relay();time.sleep(0.025)
        while True:
            before=tuple(positions.values());relay()
            if before==tuple(positions.values()):break
    except BrokenPipeError:
        # Never turn relay exit into a worker termination receipt.
        sys.exit(125)
    code=worker.returncode
    sys.exit(code if code>=0 else 128-code)
if sys.platform!='linux' or not hasattr(os,'pidfd_open') or not hasattr(signal,'pidfd_send_signal'):
    raise RuntimeError('owned-process-recovery-unavailable')
# Adopt orphaned descendants even when a tool creates its own process group/session.
if ctypes.CDLL(None).prctl(36,1,0,0,0)!=0:raise RuntimeError('subreaper-required')
def publish(value):
    temp=root/'state.tmp'
    with os.fdopen(os.open(temp,os.O_CREAT|os.O_TRUNC|os.O_WRONLY|os.O_NOFOLLOW,0o600),'w') as f:
        json.dump({'execId':spec['execId'],**value},f);f.flush();os.fsync(f.fileno())
    os.replace(temp,root/'state.json')
if '--cancel' in sys.argv:
    (root/'stop').touch(mode=0o600)
lock=(root/'lock').open('a')
try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError:sys.exit(0)
state=root/'state.json'
if state.exists():
    # A claim with no exit receipt is uncertain, never permission to launch again.
    sys.exit(0)
if (root/'stop').exists():
    publish({'observedExit':True,'exitCode':0});sys.exit(0)
publish({'observedExit':False})
def isolate():
    os.setsid()
    if sys.platform=='linux':
        if ctypes.CDLL(None).prctl(38,1,0,0,0)!=0:raise RuntimeError('no-new-privileges')
    os.setgroups([]);os.setgid(1000);os.setuid(1000)
def process_info(pid):
    fields=pathlib.Path('/proc/'+str(pid)+'/stat').read_text().rsplit(') ',1)[1].split()
    return (int(fields[1]),fields[0],fields[19])
def descendants():
    processes={}
    for path in pathlib.Path('/proc').glob('[0-9]*/stat'):
        try:processes[int(path.parent.name)]=process_info(int(path.parent.name))
        except (FileNotFoundError,ProcessLookupError):pass
    owned={os.getpid()}
    while True:
        children={pid for pid,info in processes.items() if info[0] in owned}
        if children<=owned:break
        owned.update(children)
    return {pid:processes[pid] for pid in owned if pid!=os.getpid() and processes[pid][1]!='Z'}
def signal_owned(sig):
    for pid,info in descendants().items():
        fd=None
        try:
            fd=os.pidfd_open(pid)
            # Pin the observed process and refuse a PID reused between /proc and pidfd_open.
            if process_info(pid)[2]==info[2]:signal.pidfd_send_signal(fd,sig)
        except (FileNotFoundError,ProcessLookupError):pass
        finally:
            if fd is not None:os.close(fd)
def reap():
    while True:
        try:
            if os.waitpid(-1,os.WNOHANG)[0]==0:break
        except ChildProcessError:break
def stop(*_):
    (root/'stop').touch(mode=0o600)
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
env={**os.environ,**(spec.get('environment') or {}),'HOME':'/home/autopod','USER':'autopod','LOGNAME':'autopod'}
buffered=spec.get('buffered')
output={};readers=[]
def capture(name,stream):
    limit=buffered['maxOutputBytes']//4
    head=b'';tail=b'';size=0
    while True:
        chunk=stream.read(8192)
        if not chunk:break
        size+=len(chunk)
        head=(head+chunk)[:limit];tail=(tail+chunk)[-limit:]
    data=head if size<=limit else head+tail[-min(limit,size-limit):]
    # Bound decoded UTF-8 too, including replacement of invalid command bytes.
    data=data.decode('utf8',errors='replace').encode('utf8')[:limit*2].decode('utf8',errors='ignore').encode('utf8')
    output[name]=base64.b64encode(data).decode('ascii')
def spool(name,stream):
    # Cap per-process disk usage if a tool floods stdout/stderr. Continue
    # draining after requesting a supervised stop so the child can exit.
    remaining=32*1024*1024
    try:
        with (root/('stream-'+name)).open('xb',buffering=0) as out:
            while True:
                chunk=os.read(stream.fileno(),65536)
                if not chunk:break
                if len(chunk)>remaining:stop()
                if remaining:
                    data=memoryview(chunk)[:remaining]
                    remaining-=len(data)
                    while data:data=data[out.write(data):]
    except OSError:
        stop()
        raise
try:
    child=subprocess.Popen(spec['command'],cwd=spec.get('cwd') or '/',env=env,preexec_fn=isolate,stdin=subprocess.PIPE if spec['stdin'] else None,stdout=subprocess.PIPE if buffered or streamed else None,stderr=subprocess.PIPE if buffered or streamed else None)
except Exception:
    publish({'observedExit':True,'exitCode':127});raise
if buffered or streamed:
    for name,stream in [('stdout',child.stdout),('stderr',child.stderr)]:
        reader=threading.Thread(target=capture if buffered else spool,args=(name,stream),daemon=True);reader.start();readers.append(reader)
deadline=time.monotonic()+max(0,buffered['deadlineMs']/1000-time.time()) if buffered else None
timed_out=False
pending=bytearray();input_index=1;input_open=bool(child.stdin)
if input_open:os.set_blocking(child.stdin.fileno(),False)
def pump_input():
    global input_index,input_open
    if not input_open:return
    path=root/('input-'+str(input_index)+'.json')
    try:
        # The files endpoint may expose an upload before it finishes. Never forward partial input.
        if path.stat().st_size<=3*1024*1024:
            packet=json.loads(path.read_bytes())
            data=base64.b64decode(packet['data'],validate=True)
            if packet['sequence']==input_index and len(data)==packet['length'] and len(data)<=2*1024*1024 and hashlib.sha256(data).hexdigest()==packet['sha256'] and len(pending)+len(data)<=8*1024*1024:
                pending.extend(data);path.unlink();input_index+=1
    except (FileNotFoundError,ValueError,KeyError,TypeError,binascii.Error):pass
    if pending:
        try:
            written=os.write(child.stdin.fileno(),pending)
            del pending[:written]
        except BlockingIOError:pass
        except BrokenPipeError:
            input_open=False;pending.clear();child.stdin.close()
while child.poll() is None:
    if deadline is not None and time.monotonic()>=deadline:
        timed_out=True;stop()
    if (root/'stop').exists():
        signal_owned(signal.SIGTERM)
        try:child.wait(timeout=1)
        except subprocess.TimeoutExpired:signal_owned(signal.SIGKILL);child.wait(timeout=1)
        break
    pump_input()
    time.sleep(0.05)
deadline=time.monotonic()+2
while descendants() and time.monotonic()<deadline:
    signal_owned(signal.SIGKILL);reap();time.sleep(0.05)
reap()
if descendants():raise RuntimeError('termination-unconfirmed')
for reader in readers:reader.join(timeout=1)
if any(reader.is_alive() for reader in readers):raise RuntimeError('output-unconfirmed')
publish({'observedExit':True,'childStarted':True,'exitCode':child.returncode,**({'output':output,'timedOut':timed_out} if buffered else {})})
sys.exit(child.returncode if child.returncode>=0 else 128-child.returncode)
`;
}
