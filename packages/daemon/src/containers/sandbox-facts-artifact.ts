import type { ExecResult } from '../interfaces/container-manager.js';

export type SandboxFactsArtifactProof =
  | { kind: 'present'; hash: string }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

export const FACTS_ARTIFACT_TIMEOUT_MS = 10_000;
export const FACTS_ARTIFACT_OUTPUT_BYTES = 512;
export const FACTS_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;

// openat2 resolves the entire relative path beneath a pinned workspace root,
// rejecting symlinks, magic links and mount crossings during kernel lookup.
// Pin the inode with O_PATH before opening it for reading, so special files
// cannot block the probe or trigger device opens.
const probe = `import base64,ctypes,errno,hashlib,os,signal,stat,sys

class OpenHow(ctypes.Structure):
    _fields_=[('flags',ctypes.c_uint64),('mode',ctypes.c_uint64),('resolve',ctypes.c_uint64)]

def main():
    if os.getresuid()!=(1000,)*3 or os.getresgid()!=(1000,)*3:
        return 2
    if sys.platform!='linux' or os.uname().machine not in ('x86_64','aarch64'):
        return 2
    signal.alarm(8)
    path=base64.b64decode(sys.argv[1],validate=True)
    if not path or len(path)>4095 or b'\\x00' in path or any(p in (b'',b'.',b'..') for p in path.split(b'/')):
        return 2
    root=os.open('/workspace',os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW)
    # Linux openat2(437) on the supported architectures:
    # RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV.
    how=OpenHow(os.O_PATH|os.O_CLOEXEC,0,0x0f)
    libc=ctypes.CDLL(None,use_errno=True)
    libc.syscall.restype=ctypes.c_long
    fd=libc.syscall(437,root,ctypes.c_char_p(path),ctypes.byref(how),ctypes.c_size_t(ctypes.sizeof(how)))
    if fd<0:
        if ctypes.get_errno()==errno.ENOENT:
            print('missing')
            return 0
        return 2
    before=os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_size>${FACTS_ARTIFACT_MAX_BYTES}:
        return 2
    # This proc link is generated solely from our pinned descriptor. The
    # worker's read permissions are checked again on the resulting open.
    with open('/proc/self/fd/'+str(fd),'rb') as stream:
        h=hashlib.sha256()
        remaining=${FACTS_ARTIFACT_MAX_BYTES}
        while chunk:=stream.read(min(65536,remaining+1)):
            remaining-=len(chunk)
            if remaining<0:
                return 2
            h.update(chunk)
        after=os.fstat(stream.fileno())
        if (before.st_size,before.st_mtime_ns,before.st_ctime_ns)!=(after.st_size,after.st_mtime_ns,after.st_ctime_ns):
            return 2
    print('sha256:'+h.hexdigest())
    return 0

try:
    sys.exit(main())
except (OSError,ValueError):
    sys.exit(2)
`;

export function sandboxFactsArtifactCommand(path: string): string[] | undefined {
  // Permit the ordinary contract spelling "./file". Reject ambiguous
  // components before normalizing, so the proof cannot refer to another file.
  const relative = path.replace(/^\.\//, '');
  const bytes = Buffer.from(relative);
  if (
    bytes.toString() !== relative ||
    bytes.length > 4095 ||
    relative.includes('\0') ||
    relative.split('/').some((component) => ['', '.', '..'].includes(component))
  )
    return undefined;
  return ['/usr/bin/python3', '-I', '-c', probe, bytes.toString('base64')];
}

export function sandboxFactsArtifactProof(result: ExecResult): SandboxFactsArtifactProof {
  if (result.exitCode === 0 && result.stderr === '') {
    if (result.stdout === 'missing\n') return { kind: 'missing' };
    const hash = /^sha256:([a-f0-9]{64})\n$/.exec(result.stdout)?.[1];
    if (hash && result.stdout === `sha256:${hash}\n`) return { kind: 'present', hash };
  }
  return { kind: 'unavailable' };
}
