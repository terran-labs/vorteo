#!/usr/bin/env python3
"""Bounded host consumer. Requests are data; all host commands are fixed argv."""
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import stat
import socket
import subprocess
import sys
import time
import uuid
sys.path.insert(0, str(Path(__file__).resolve().parent))
from host_config import load
from channel_identity import broker_lock, file_identity, physical_directory, read_file, verify_channel, verify_fence

MAX_BYTES = 4096
ID = re.compile(r'^[a-f0-9-]{36}$')
WS = re.compile(r'^wks_[a-zA-Z0-9_-]{1,80}$')
SERVICE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$')
# A check that times out proves nothing about the backend (#358). Under load the
# subprocess checks (the Paseo CLI twice per check, lsof, curl, tailscale) can time out
# for minutes while the backend answers in milliseconds. So a verified route stays up
# while a direct probe that spawns nothing passes: the listener is the same process
# (pid and microsecond birth), still in the managed terminal, still holds its loopback
# port, and that port accepts a connection. A timed-out check never withdraws such a
# route, however long the timeouts last: on 2026-12-24 a twelve-core Host sat at a load
# of 38 to 46 for hours, the former ten-minute bound ran out, and a preview answering
# in 2 ms lost its link until the load fell. The probe cannot see the daemon's view of
# the service, its configuration fingerprint or the Tailscale mapping; those are
# rechecked by the first full check that finishes. A route the probe cannot vouch for
# (the container runtime, or an in-process check that disagreed with lsof) is still
# withdrawn with status 'withdrawn' on a timeout and republished by the first full
# check that succeeds. Any change the probe finds withdraws at once.
#
# A check that fails without timing out (a command that exits non-zero or cannot be
# spawned) is weaker evidence than the probe when the two disagree: under the same
# load the CLI gives up on a slow daemon, and curl reports a refusal for a port that
# accepts. Such failures keep the route while the probe passes, for at most this long
# from the first one; only a full verification ends the window. A failure that still
# stands after it withdraws the route as before.
FAILURE_GRACE_SECONDS = 90
# A daemon restart leaves the CLI unable to connect for a few seconds: about 5.5 s for a
# Host replacement on Nov 22, plus up to 3 s of re-linking surviving services before the
# new daemon listens (#587). A Host install that keeps terminals adds the old daemon's
# graceful stop (its worker is force-killed after 10 s) and launchd's 5 s relaunch
# throttle. The same direct probe keeps the route through that gap for at most this
# long from the first check that found the daemon down. Afterwards the full check must
# find the same listener again, so a preview that did not survive is withdrawn on the
# first cycle after the daemon is back.
DAEMON_GAP_SECONDS = 60
# A stop whose daemon call failed, typically because the daemon was restarting, is
# repeated by later cycles for this long, and only against the terminal that was
# running when the owner stopped it, so a later start is never undone.
STOP_RETRY_SECONDS = 600
DAEMON_GAP_MESSAGE = 'Daemon is restarting; route kept while its listener answers'
DAEMON_DOWN_MESSAGE = 'Daemon unreachable; route withdrawn until a check succeeds'
DELAYED_MESSAGE = 'Checks are delayed; route kept while its listener answers'
FAILING_MESSAGE = 'Checks are failing; route kept while its listener answers'
TIMED_OUT_MESSAGE = 'Checks timed out; route withdrawn until a check succeeds'
# Both installers run the broker every BROKER_INTERVAL_SECONDS (launchd StartInterval),
# and each run spends at most RECONCILE_SECONDS rechecking entries.
BROKER_INTERVAL_SECONDS = 10
RECONCILE_SECONDS = 20
# Active routes share the reconcile budget and Tailscale Serve table; settled stopped
# reservations only hold port affinity and are bounded and reclaimed separately.
DEFAULT_MAX_ACTIVE_ROUTES = 32
DEFAULT_MAX_STOPPED_RESERVATIONS = 64
DEFAULT_STOPPED_TTL_SECONDS = 72 * 3600
ARCHIVED_RECLAIM_GRACE_SECONDS = 60
RETIRED_BARRIER_TTL_SECONDS = 24 * 3600
RETIRED_PORT_COOLDOWN_SECONDS = 24 * 3600
MAX_RECONCILE_PER_PASS = 32
# A stopped service is attributed to a daemon restart only when the new daemon worker
# started within one broker cycle of the last verification under the old one. While the
# broker keeps its cadence, an exit earlier than that would have been seen and recorded
# as 'exited' first. A longer gap leaves room for an unrelated exit: no cause is recorded.
RESTART_ATTRIBUTION_SECONDS = BROKER_INTERVAL_SECONDS + RECONCILE_SECONDS
# Owner-readable preview state for the daemon and helper, at the pinned channel root.
STATUS_FILE = 'preview-status.json'
STATUS_FIELDS = ('workspaceId', 'service', 'frontend', 'desired', 'status', 'stopReason',
                 'stoppedAt', 'restartedAt', 'verifiedAt', 'checkedAt', 'needsReview', 'error')
# Older brokers recorded a count in the message; a ledger may still hold one.
UNVERIFIED_MESSAGE = re.compile(r'Checks timed out \(\d+ of \d+\); route kept but unverified')
IDENTIFIER = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,63}')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def safe_read(path, limit=65536):
    # Reject symlinks in every component, not only the leaf.
    path = Path(path).absolute()
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        leaf = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            info = os.fstat(leaf)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
                raise ValueError('Unsafe file or size bound exceeded')
            data = os.read(leaf, limit + 1)
            if len(data) > limit:
                raise ValueError('Size bound exceeded')
            return json.loads(data)
        finally:
            os.close(leaf)
    finally:
        os.close(fd)


def project_config(path):
    """paseo.json with paseo.local.json script entries merged over it, as the daemon runs it."""
    cfg = safe_read(path / 'paseo.json')
    try:
        local = safe_read(path / 'paseo.local.json')
    except FileNotFoundError:
        return cfg
    overrides = local.get('scripts') if isinstance(local, dict) else None
    if not isinstance(overrides, dict):
        return cfg
    scripts = dict(cfg.get('scripts') or {})
    for name, override in overrides.items():
        base = scripts.get(name)
        scripts[name] = {**base, **override} if isinstance(base, dict) and isinstance(override, dict) else override
    return {**cfg, 'scripts': scripts}


def safe_dir(path):
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in Path(path).absolute().parts[1:]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except Exception:
        os.close(fd)
        raise


def private_directory(path):
    """Fail closed unless this is a real directory, owned by this user, closed to others.

    Installers write executable broker files, pins and node state into such directories.
    An existing one is never adopted on trust or silently tightened: another local user
    who can write there could replace what the broker runs.
    """
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f'{path} must be a directory owned by this user with mode 0700')


def atomic(path, value, mode=0o600):
    path = Path(path)
    fd = safe_dir(path.parent)
    name = '.' + str(uuid.uuid4())
    try:
        out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=fd)
        with os.fdopen(out, 'w') as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.rename(name, path.name, src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
    finally:
        try:
            os.unlink(name, dir_fd=fd)
        except FileNotFoundError:
            pass
        os.close(fd)


def is_settled_stopped(entry):
    """True when an entry is completely stopped and safe to count outside active routes."""
    stopped = entry.get('stoppedAt') if isinstance(entry, dict) else None
    return (
        isinstance(entry, dict)
        and 'frontend' in entry
        and entry.get('desired') == 'stopped'
        and entry.get('status') in ('stopped', 'failed')
        and not entry.get('stopPending')
        and not entry.get('removalPending')
        and not entry.get('needsReview')
        and type(stopped) in (int, float)
        and 0 < stopped < float('inf')
    )


def validate(request, now):
    if not isinstance(request, dict) or set(request) - {'id', 'operation', 'workspaceId', 'service', 'preferredPort', 'createdAt'}:
        raise ValueError('Unsupported request fields')
    if not ID.fullmatch(str(request.get('id', ''))) or not WS.fullmatch(str(request.get('workspaceId', ''))) or not SERVICE.fullmatch(str(request.get('service', ''))):
        raise ValueError('Invalid request identity')
    if request.get('operation') not in ('start', 'restart', 'stop', 'status', 'retire'):
        raise ValueError('Unsupported lifecycle operation')
    created = request.get('createdAt')
    if type(created) not in (float, int) or not now - 120 <= created <= now + 5:
        raise ValueError('Request expired or clock differs')
    port = request.get('preferredPort')
    if port is not None and (type(port) is not int or not 32768 <= port <= 60999):
        raise ValueError('Invalid preferred frontend port')
    return request


class RecoveryPending(RuntimeError):
    """Recovery can be retried without discarding the owner's running intent."""


class DaemonUnavailable(subprocess.SubprocessError):
    """The daemon's CLI could not connect, and the daemon's own loopback port refuses or its
    pid file is gone: it is restarting or stopped. Says nothing about the service."""


class ListenerLost(RuntimeError):
    """The recorded listener exited, was replaced or closed its port.

    The route is withdrawn at once, but the owner's running intent is kept, as
    for any other definite check failure, so restore-after-restart and the next
    clean check can still bring the preview back."""


# Failures that stop a preview and say why. Each stays a ValueError, so the
# fail-closed handling and the error text are unchanged; `reason` only labels it.
class ServiceGone(ValueError):
    """The managed service is not running. Broker.service_gone_cause decides why."""


class ConfigChanged(ValueError):
    reason = 'config_changed'


class ProcessChanged(ValueError):
    reason = 'process_changed'


class WorkspaceUnavailable(ValueError):
    reason = 'workspace_unavailable'


def _libproc_socket_types():
    """ctypes mirrors of the <sys/proc_info.h> socket structures, built once.

    Declared field by field from the macOS SDK header, never as raw offsets.
    The layout is ABI-sensitive, so callers also check the size the kernel
    reports, and the broker grants timeout grace only to a route whose
    in-process check agreed with lsof at its last full verification."""
    cached = getattr(_libproc_socket_types, 'cached', None)
    if cached:
        return cached
    import ctypes
    c = ctypes

    class ProcFDInfo(c.Structure):
        _fields_ = [('proc_fd', c.c_int32), ('proc_fdtype', c.c_uint32)]

    class ProcFileInfo(c.Structure):
        _fields_ = [('fi_openflags', c.c_uint32), ('fi_status', c.c_uint32), ('fi_offset', c.c_int64),
                    ('fi_type', c.c_int32), ('fi_guardflags', c.c_uint32)]

    class VInfoStat(c.Structure):
        _fields_ = [('vst_dev', c.c_uint32), ('vst_mode', c.c_uint16), ('vst_nlink', c.c_uint16),
                    ('vst_ino', c.c_uint64), ('vst_uid', c.c_uint32), ('vst_gid', c.c_uint32),
                    ('vst_atime', c.c_int64), ('vst_atimensec', c.c_int64), ('vst_mtime', c.c_int64),
                    ('vst_mtimensec', c.c_int64), ('vst_ctime', c.c_int64), ('vst_ctimensec', c.c_int64),
                    ('vst_birthtime', c.c_int64), ('vst_birthtimensec', c.c_int64), ('vst_size', c.c_int64),
                    ('vst_blocks', c.c_int64), ('vst_blksize', c.c_int32), ('vst_flags', c.c_uint32),
                    ('vst_gen', c.c_uint32), ('vst_rdev', c.c_uint32), ('vst_qspare', c.c_int64 * 2)]

    class SockbufInfo(c.Structure):
        _fields_ = [('sbi_cc', c.c_uint32), ('sbi_hiwat', c.c_uint32), ('sbi_mbcnt', c.c_uint32),
                    ('sbi_mbmax', c.c_uint32), ('sbi_lowat', c.c_uint32), ('sbi_flags', c.c_short),
                    ('sbi_timeo', c.c_short)]

    class In4In6Addr(c.Structure):
        _fields_ = [('i46a_pad32', c.c_uint32 * 3), ('i46a_addr4', c.c_uint8 * 4)]

    class In6Addr(c.Union):  # struct in6_addr: a union of 8-, 16- and 32-bit views
        _fields_ = [('s6_addr', c.c_uint8 * 16), ('s6_addr32', c.c_uint32 * 4)]

    class InAddr46(c.Union):
        _fields_ = [('ina_46', In4In6Addr), ('ina_6', In6Addr)]

    class InV4(c.Structure):
        _fields_ = [('in4_tos', c.c_ubyte)]

    class InV6(c.Structure):
        _fields_ = [('in6_hlim', c.c_uint8), ('in6_cksum', c.c_int), ('in6_ifindex', c.c_ushort),
                    ('in6_hops', c.c_short)]

    class InSockInfo(c.Structure):
        _fields_ = [('insi_fport', c.c_int), ('insi_lport', c.c_int), ('insi_gencnt', c.c_uint64),
                    ('insi_flags', c.c_uint32), ('insi_flow', c.c_uint32), ('insi_vflag', c.c_uint8),
                    ('insi_ip_ttl', c.c_uint8), ('rfu_1', c.c_uint32), ('insi_faddr', InAddr46),
                    ('insi_laddr', InAddr46), ('insi_v4', InV4), ('insi_v6', InV6)]

    class TcpSockInfo(c.Structure):
        _fields_ = [('tcpsi_ini', InSockInfo), ('tcpsi_state', c.c_int), ('tcpsi_timer', c.c_int * 4),
                    ('tcpsi_mss', c.c_int), ('tcpsi_flags', c.c_uint32), ('rfu_1', c.c_uint32),
                    ('tcpsi_tp', c.c_uint64)]

    sock_maxaddrlen = 255  # SOCK_MAXADDRLEN; larger than struct sockaddr_un (106)

    class UnSockInfo(c.Structure):
        _fields_ = [('unsi_conn_so', c.c_uint64), ('unsi_conn_pcb', c.c_uint64),
                    ('unsi_addr', c.c_char * sock_maxaddrlen), ('unsi_caddr', c.c_char * sock_maxaddrlen)]

    class NdrvInfo(c.Structure):
        _fields_ = [('ndrvsi_if_family', c.c_uint32), ('ndrvsi_if_unit', c.c_uint32),
                    ('ndrvsi_if_name', c.c_char * 16)]  # IF_NAMESIZE

    class KernEventInfo(c.Structure):
        _fields_ = [('kesi_vendor_code_filter', c.c_uint32), ('kesi_class_filter', c.c_uint32),
                    ('kesi_subclass_filter', c.c_uint32)]

    class KernCtlInfo(c.Structure):
        _fields_ = [('kcsi_id', c.c_uint32), ('kcsi_reg_unit', c.c_uint32), ('kcsi_flags', c.c_uint32),
                    ('kcsi_recvbufsize', c.c_uint32), ('kcsi_sendbufsize', c.c_uint32),
                    ('kcsi_unit', c.c_uint32), ('kcsi_name', c.c_char * 96)]  # MAX_KCTL_NAME

    class VsockInfo(c.Structure):
        _fields_ = [('local_cid', c.c_uint32), ('local_port', c.c_uint32), ('remote_cid', c.c_uint32),
                    ('remote_port', c.c_uint32)]

    class SockProto(c.Union):
        _fields_ = [('pri_in', InSockInfo), ('pri_tcp', TcpSockInfo), ('pri_un', UnSockInfo),
                    ('pri_ndrv', NdrvInfo), ('pri_kern_event', KernEventInfo), ('pri_kern_ctl', KernCtlInfo),
                    ('pri_vsock', VsockInfo)]

    class SocketInfo(c.Structure):
        _fields_ = [('soi_stat', VInfoStat), ('soi_so', c.c_uint64), ('soi_pcb', c.c_uint64),
                    ('soi_type', c.c_int), ('soi_protocol', c.c_int), ('soi_family', c.c_int),
                    ('soi_options', c.c_short), ('soi_linger', c.c_short), ('soi_state', c.c_short),
                    ('soi_qlen', c.c_short), ('soi_incqlen', c.c_short), ('soi_qlimit', c.c_short),
                    ('soi_timeo', c.c_short), ('soi_error', c.c_ushort), ('soi_oobmark', c.c_uint32),
                    ('soi_rcv', SockbufInfo), ('soi_snd', SockbufInfo), ('soi_kind', c.c_int),
                    ('rfu_1', c.c_uint32), ('soi_proto', SockProto)]

    class SocketFDInfo(c.Structure):
        _fields_ = [('pfi', ProcFileInfo), ('psi', SocketInfo)]

    _libproc_socket_types.cached = (ProcFDInfo, SocketFDInfo)
    return _libproc_socket_types.cached


def loopback_listener_port(info, size):
    """Decide one socket_fdinfo from proc_pidfdinfo, without touching the kernel.

    Returns (port, set SO_REUSEPORT) for a TCP socket in the LISTEN state on
    IPv4 127.0.0.1, and None for anything else, including an accepted or other
    connected socket on the same port. Raises OSError when the kernel's
    structure size differs from the declared layout."""
    import ctypes
    if size != ctypes.sizeof(info):
        raise OSError('Unexpected socket_fdinfo layout')
    socket_info = info.psi
    if socket_info.soi_kind != 2:  # SOCKINFO_TCP
        return None
    tcp = socket_info.soi_proto.pri_tcp
    address = tcp.tcpsi_ini
    if (tcp.tcpsi_state != 1  # TSI_S_LISTEN
            or not address.insi_vflag & 0x1  # INI_IPV4
            or bytes(address.insi_laddr.ina_46.i46a_addr4) != bytes([127, 0, 0, 1])):
        return None
    return socket.ntohs(address.insi_lport & 0xffff), bool(socket_info.soi_options & 0x0200)  # SO_REUSEPORT


def _broker_messages(path=None):
    """Every fixed message this module raises or records. Computed from the source so a
    new message is covered without a list to maintain; f-strings never match.

    A source that cannot be read yields an empty set, so the broker still imports and
    every error publishes as its exception type name, the safe direction."""
    names = 'ValueError|ServiceGone|ConfigChanged|ProcessChanged|WorkspaceUnavailable|RecoveryPending|ListenerLost'
    try:
        source = Path(path or __file__).read_text(encoding='utf-8')
    except (OSError, ValueError):
        return frozenset()
    found = set(re.findall(r"\b(?:" + names + r")\('([^'{}\\]+)'\)", source))
    found.update(re.findall(r"entry\['error'\] = '([^'{}\\]+)'", source))
    found.update((TIMED_OUT_MESSAGE, DELAYED_MESSAGE, FAILING_MESSAGE, DAEMON_GAP_MESSAGE, DAEMON_DOWN_MESSAGE))
    return frozenset(found)


BROKER_MESSAGES = _broker_messages()


def public_error(message):
    """An error fit to publish: a fixed broker message, the timeout count, or a type name.

    Older ledgers may still hold str() of a library error, which can echo its input."""
    if not isinstance(message, str):
        return 'Error'
    if message in BROKER_MESSAGES or UNVERIFIED_MESSAGE.fullmatch(message) or IDENTIFIER.fullmatch(message):
        return message
    return 'Error'


class Runtime:
    def __init__(self, config):
        self.c = config
        self.base = [config['docker'], '--context', config['context']]

    def command(self, args, timeout=12):
        try:
            result = subprocess.run(args, capture_output=True, timeout=timeout, check=True,
                                    # The signed macOS Tailscale binary selects its
                                    # CLI entry point only when TERM is present.
                                    env={'PATH': '/usr/bin:/bin:/usr/local/bin', 'HOME': str(Path.home()), 'TERM': 'dumb'})
        except subprocess.CalledProcessError as error:
            # curl exits 28 when its own --max-time runs out: like a subprocess timeout,
            # that says the check did not finish, not that the backend is gone.
            if args and args[0] == '/usr/bin/curl' and error.returncode == 28:
                raise subprocess.TimeoutExpired(args, timeout) from None
            raise
        if len(result.stdout) > 4 * 1024 * 1024:
            raise ValueError('Runtime response too large')
        return result.stdout.decode()

    def docker(self, args):
        return self.command(self.base + args)

    def cli(self, args):
        # Never run an agent-writable helper as administrator. Only the installed CLI,
        # with privileges removed, talks to the current daemon.
        return json.loads(self.docker(['exec', self.c['container'], '/usr/bin/setpriv', '--reuid=paseo', '--regid=paseo', '--init-groups', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', '/usr/local/bin/paseo', *args, '--json']))

    def ts(self, args):
        return self.docker(['exec', self.c['container'], '/usr/local/bin/tailscale', '--socket=/run/tailscale/tailscaled.sock', *args])

    def daemon_identity(self):
        # A PID alone can be reused, including across a container restart.
        code = r"""
const fs=require('node:fs');const path=require('node:path');const found=[];
const crypto=require('node:crypto');const replaced=new Map();
// A program whose file was replaced keeps running the old inode, shown as "(deleted)". Accept it
// only when the file now at that path is byte-identical; anything else fails closed.
const exe=pid=>{const link=fs.readlinkSync(`/proc/${pid}/exe`);if(!link.endsWith(' (deleted)'))return fs.realpathSync(`/proc/${pid}/exe`);
  const current=fs.realpathSync(link.slice(0,-' (deleted)'.length));const key=`${link}:${fs.statSync(`/proc/${pid}/exe`).ino}`;
  const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if(!replaced.has(key))replaced.set(key,digest(`/proc/${pid}/exe`)===digest(current));
  if(!replaced.get(key))process.exit(1);
  return current;};
const home=process.env.PASEO_HOME||path.join(require('node:os').homedir(),'.paseo');
const ownerFile=path.join(home,'paseo.pid');
const ownerText=fs.readFileSync(ownerFile,'utf8');
const owner=JSON.parse(ownerText).pid;
if(!Number.isSafeInteger(owner)||owner<=0)process.exit(1);
const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const start=pid=>{const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];};
const owned=status=>{const ids=status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m);return ids&&ids.slice(1).every(id=>Number(id)===process.getuid());};
const ownerStart=start(owner);
if(!owned(fs.readFileSync(`/proc/${owner}/status`,'utf8')))process.exit(1);
const markerFile=path.join(home,'managed-supervisor.json');
let markerText,selected,entry,node,marker;
if(fs.existsSync(markerFile)){
  markerText=fs.readFileSync(markerFile,'utf8');marker=JSON.parse(markerText);
  if(marker.version!==1||marker.pid!==owner||!path.isAbsolute(marker.root)||!path.isAbsolute(marker.link)||path.dirname(marker.link)!==marker.root||fs.realpathSync(marker.root)!==marker.root)process.exit(1);
  const env=fs.readFileSync(`/proc/${owner}/environ`,'utf8').split('\0');
  if(!env.includes(`PASEO_MANAGED_RELEASE_LINK=${marker.link}`)||!env.includes(`PASEO_MANAGED_RELEASE_ROOT=${marker.root}`))process.exit(1);
  selected=fs.realpathSync(marker.link);
  if(!selected.startsWith(marker.root+path.sep))process.exit(1);
  entry=path.join(selected,'packages/server/dist/server/server/daemon-worker.js');
  if(fs.realpathSync(entry)!==entry)process.exit(1);
  node=exe(owner);
}
for(const pid of fs.readdirSync('/proc').filter(p=>/^\d+$/.test(p))){
  try{
    const ticks=start(pid);
    if(!/^\d+$/.test(ticks))process.exit(1);
    const status=fs.readFileSync(`/proc/${pid}/status`,'utf8');
    if(!owned(status))continue;
    const parent=Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]);
    if(marker){
      if(parent!==owner)continue;
      const argv=fs.readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0');
      if(argv.pop()!==''||argv.length!==2||argv[1]!==entry||fs.realpathSync(argv[0])!==node||exe(pid)!==node)continue;
    }else if(!/^Name:\s+Paseo Daemon$/m.test(status)||(Number(pid)!==owner&&parent!==owner))continue;
    found.push({pid,ticks,value:`${boot}:${pid}:${ticks}`});
  }catch(e){if(!['ENOENT','EACCES','ESRCH'].includes(e.code))throw e;}
}
if(found.length!==1)process.exit(1);
if(fs.readFileSync(ownerFile,'utf8')!==ownerText||start(owner)!==ownerStart||start(found[0].pid)!==found[0].ticks||fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()!==boot)process.exit(1);
if(marker&&(fs.readFileSync(markerFile,'utf8')!==markerText||fs.realpathSync(marker.link)!==selected))process.exit(1);
process.stdout.write(found[0].value);
"""
        return self.docker(['exec', '--user', 'paseo', self.c['container'], '/usr/local/bin/node', '-e', code]).strip()

    def verify_node(self):
        """The node is still the one this broker was pinned to."""
        status = json.loads(self.ts(['status', '--json']))
        if status['Self']['ID'] != self.c['nodeId'] or status['Self']['DNSName'].rstrip('.') != self.c['hostname']:
            raise ValueError('Tailscale identity changed; administrator review required')

    def preflight(self):
        self.verify_node()
        netmap = json.loads(self.ts(['debug', 'netmap']))
        if digest(netmap.get('PacketFilter')) != self.c['packetFilterHash']:
            raise ValueError('Tailnet access scope changed; administrator review required')
        self.publication()

    def publication(self):
        value = json.loads(self.ts(['serve', 'status', '--json']))
        if any(value.get('AllowFunnel', {}).values()):
            raise ValueError('Unexpected Funnel state; administrator review required')
        return value

    def host_workspace(self, cwd):
        path = Path(cwd)
        if not path.is_absolute() or '..' in path.parts:
            raise ValueError('Invalid container workspace path')
        mappings = dict(self.c.get('hostPathMappings', {}))
        mappings['/home/paseo'] = str(Path(self.c['deployment']) / 'data/home')
        for container_root in sorted(mappings, key=len, reverse=True):
            host_root = Path(mappings[container_root])
            if not host_root.is_absolute() or '..' in host_root.parts:
                raise ValueError('Invalid administrator host mapping')
            if cwd == container_root or cwd.startswith(container_root.rstrip('/') + '/'):
                return host_root / path.relative_to(container_root)
        if 'hostPathMappings' not in self.c:
            return path
        raise ValueError('Workspace has no verified host bind mapping')

    def workspace_path_allowed(self, cwd):
        policy = self.c.get('workspacePolicy', 'approved-roots')
        if policy == 'registered':
            # Registration replaces per-directory grants, never host mount verification.
            if 'hostPathMappings' not in self.c:
                raise ValueError('Registered workspace policy requires verified host bind mappings')
            return True
        if policy != 'approved-roots':
            raise ValueError('Unsupported workspace policy')
        return any(cwd == root or cwd.startswith(root.rstrip('/') + '/') for root in self.c['allowedRoots'])

    def canonical_workspace_cwd(self, cwd):
        # A Host-path alias grants no new access. Prove that Dev resolves it to
        # the same bind destination used for policy, configuration and ledger checks.
        path = Path(cwd)
        if not path.is_absolute() or '..' in path.parts or str(path) != cwd:
            raise ValueError('Invalid container workspace path')
        mappings = self.c.get('hostPathMappings', {})
        if any(cwd == root or cwd.startswith(root.rstrip('/') + '/') for root in (*mappings, '/home/paseo')):
            return cwd
        candidates = []
        for container_root, host_root in mappings.items():
            if cwd != host_root and not cwd.startswith(host_root.rstrip('/') + '/'):
                continue
            for root in (container_root, host_root):
                if not Path(root).is_absolute() or '..' in Path(root).parts or str(Path(root)) != root:
                    raise ValueError('Invalid administrator host mapping')
            canonical = str(Path(container_root) / path.relative_to(host_root))
            candidates.append((container_root, host_root, canonical))
        if not candidates:
            return cwd
        if len(candidates) != 1:
            raise ValueError('Workspace has no unambiguous verified host bind alias')
        container_root, host_root, canonical = candidates[0]
        if self.host_workspace(canonical) != path:
            raise ValueError('Workspace alias conflicts with administrator mapping')
        mounts = json.loads(self.docker(['inspect', '--format', '{{json .Mounts}}', self.c['container']]))
        matching = [m for m in mounts if m.get('Destination') == container_root]
        if len(matching) != 1 or matching[0].get('Type') != 'bind' or matching[0].get('Source') != host_root:
            raise ValueError('Workspace alias bind differs from administrator mapping')
        for mount in mounts:
            destination = mount.get('Destination', '')
            if (destination.startswith(container_root.rstrip('/') + '/') and
                    (canonical == destination or canonical.startswith(destination.rstrip('/') + '/'))):
                raise ValueError('Workspace alias is shadowed by a nested mount')
        resolved = self.docker(['exec', '--user', 'paseo', self.c['container'],
                                '/usr/bin/readlink', '-e', '--', cwd]).rstrip('\n')
        if resolved != canonical:
            raise ValueError('Workspace alias does not resolve to its verified mounted path')
        return canonical

    def current(self, workspace, service, require_unique=False):
        workspaces = self.cli(['workspace', 'ls'])
        if require_unique and sum(w['workspaceId'] == workspace for w in workspaces) != 1:
            raise ValueError('Reservation workspace identity is ambiguous or missing')
        match = next((w for w in workspaces if w['workspaceId'] == workspace), None)
        if not match or match.get('archivedAt') or match.get('isolation') not in ('local', 'worktree'):
            raise WorkspaceUnavailable('Unknown, archived or unsupported workspace')
        registered_cwd = match['cwd']
        cwd = self.canonical_workspace_cwd(registered_cwd)
        if not self.workspace_path_allowed(cwd):
            raise ValueError('Workspace is outside administrator policy')
        approved = self.c.get('approvedWorkspaces', {})
        if workspace in approved and approved[workspace] != cwd:
            raise ValueError('Approved workspace moved')
        if self.c.get('workspacePolicy', 'approved-roots') != 'registered' and match['isolation'] == 'worktree' and approved.get(workspace) != cwd:
            raise ValueError('Worktree requires explicit administrator approval')
        path = self.host_workspace(cwd)
        cfg = project_config(path)
        definition = cfg.get('scripts', {}).get(service)
        scripts = self.cli(['script', 'ls', '--workspace', workspace])
        if require_unique and sum(s['scriptName'] == service for s in scripts) != 1:
            raise ValueError('Reservation service identity is ambiguous or missing')
        entry = next((s for s in scripts if s['scriptName'] == service), None)
        if not entry or entry['type'] != 'service' or not isinstance(definition, dict) or definition.get('type') != 'service':
            raise ValueError('Unknown registered service')
        if registered_cwd != cwd and self.canonical_workspace_cwd(registered_cwd) != cwd:
            raise ValueError('Workspace alias changed during verification')
        return {**entry, 'cwd': cwd, 'fingerprint': digest(definition), 'workspaceId': workspace, 'service': service}

    def stoppable(self, workspace, service):
        """The daemon's service of that name, for a stop only.

        Start policy (an archived, moved or unapproved workspace) does not apply: stopping is
        always safe, and the daemon stops exactly the script it runs under this workspace and
        name. A workspace the daemon no longer knows has no service to name, so that stop says
        why in a fixed message."""
        try:
            scripts = self.cli(['script', 'ls', '--workspace', workspace])
        except (OSError, ValueError, subprocess.SubprocessError):
            scripts = []
        entry = next((s for s in scripts if isinstance(s, dict) and s.get('scriptName') == service
                      and s.get('type') == 'service'), None) if isinstance(scripts, list) else None
        if not entry:
            raise WorkspaceUnavailable('Link withdrawn; its workspace is unavailable, so the service could not be found to stop')
        return {**entry, 'workspaceId': workspace, 'service': service}

    def registered_ports(self):
        ports = set()
        seen = set()
        for workspace in self.cli(['workspace', 'ls'])[:256]:
            cwd = workspace['cwd']
            if cwd in seen:
                continue
            seen.add(cwd)
            # A workspace whose path is missing, symlinked or otherwise unsafe
            # cannot be served (current() rejects it), so it holds no ports.
            # Skip it rather than failing every other workspace's reservation.
            try:
                canonical = self.canonical_workspace_cwd(cwd)
                if not self.workspace_path_allowed(canonical):
                    continue
                cfg = project_config(self.host_workspace(canonical))
            except (OSError, ValueError, subprocess.SubprocessError):
                continue
            for definition in cfg.get('scripts', {}).values():
                if isinstance(definition, dict) and definition.get('type') == 'service' and type(definition.get('port')) is int:
                    ports.add(definition['port'])
        return ports

    def daemon_worker(self):
        # Container identities carry kernel ticks, not wall time, so a stop here is
        # never attributed to a restart. The owner sees the stop time with no cause.
        return None

    def daemon_worker_alive(self, identity):
        """Whether the recorded daemon worker still runs; True when it cannot be told."""
        return True

    def lifecycle(self, operation, entry):
        return self.cli(['script', operation, entry['service'], '--workspace', entry['workspaceId']])

    def listener_identity(self, port, terminal):
        # Prove that the loopback listener belongs to the managed terminal, not
        # merely that some HTTP process has reused a formerly allocated port.
        code = r"""
const fs=require('node:fs');const port=Number(process.argv[1]);const terminal=process.argv[2];
const sockets=fs.readFileSync('/proc/net/tcp','utf8').trim().split('\n').slice(1).map(l=>l.trim().split(/\s+/)).filter(a=>a[3]==='0A'&&parseInt(a[1].split(':')[1],16)===port&&['0100007F','00000000'].includes(a[1].split(':')[0])).map(a=>'socket:['+a[9]+']');
const found=[];const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
for(const pid of fs.readdirSync('/proc').filter(p=>/^\d+$/.test(p)).slice(0,8192))try{
 const fds=fs.readdirSync('/proc/'+pid+'/fd');
 if(!fds.some(fd=>{try{return sockets.includes(fs.readlinkSync('/proc/'+pid+'/fd/'+fd))}catch{return false}}))continue;
 const env=fs.readFileSync('/proc/'+pid+'/environ','utf8').split('\0');
 if(!env.includes('PASEO_TERMINAL_ID='+terminal))throw Error('Listener is not owned by the managed terminal');
 const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');found.push(boot+':'+pid+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]);
}catch(e){if(e.message==='Listener is not owned by the managed terminal')throw e;}
if(found.length!==1)throw Error('Expected exactly one managed loopback listener');console.log(found[0]);
"""
        return self.docker(['exec', '--user', 'paseo', self.c['container'], '/usr/local/bin/node', '-e', code, str(port), terminal]).strip()

    def backend_ready(self, port):
        # Fixed program, numeric argument only. Loopback is the only target.
        code = "fetch('http://127.0.0.1:'+process.argv[1]+'/',{signal:AbortSignal.timeout(2500),redirect:'manual'}).then(r=>{process.exit(r.status>=200&&r.status<400?0:1)}).catch(()=>process.exit(1))"
        self.docker(['exec', '--user', 'paseo', self.c['container'], '/usr/local/bin/node', '-e', code, str(port)])

    def free(self, port, retained=False):
        code = "const s=require('node:net').createServer();s.on('error',()=>process.exit(1));s.listen(Number(process.argv[1]),'0.0.0.0',()=>s.close());"
        self.docker(['exec', '--user', 'paseo', self.c['container'], '/usr/local/bin/node', '-e', code, str(port)])

    def verify_backend_unused(self, port):
        self.free(port)

    def set_mapping(self, port, backend):
        self.ts(['serve', '--bg', f'--https={port}', f'http://127.0.0.1:{backend}'])

    def remove_mapping(self, port):
        self.ts(['serve', f'--https={port}', 'off'])

    def verify(self, url):
        self.command(['/usr/bin/curl', '--fail', '--silent', '--show-error', '--max-time', '8', '--output', '/dev/null', url])

    def listener_unchanged(self, entry):
        """Recheck the recorded listener without a subprocess, for timeout grace.

        Every container identity check needs `docker exec`, the call that times
        out under load, so the container runtime cannot vouch for the listener
        and gives no grace: a timeout withdraws the route as before."""
        return False

    def in_process_check_agrees(self, port, listener):
        """Whether the in-process port check confirms what the full check just proved."""
        return False

    def backend_accepts(self, port):
        """Connect to the backend on loopback, in process, without a subprocess.

        The kernel completes a loopback connection to a listening socket even when the
        server or the machine is busy. A refusal is evidence that nothing listens any
        more; any other failure answers OSError, which grants no grace."""
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=2):
                return True
        except ConnectionRefusedError:
            raise ListenerLost('Backend port refused a direct connection') from None


class NativeRuntime(Runtime):
    """Same broker contract for the logged-in macOS user's native daemon."""

    def __init__(self, config):
        self.c = config

    def cli(self, args):
        try:
            output = self.command([*self.c['cliCommand'], '--home', self.c['daemonHome'], *args, '--json'], timeout=20)
        except subprocess.CalledProcessError:
            if self.daemon_unreachable():
                raise DaemonUnavailable('Daemon unreachable') from None
            raise
        value = json.loads(output)
        if isinstance(value, dict) and 'error' in value:
            raise ValueError('Native daemon CLI refused the preview operation')
        return value

    def ts(self, args):
        # Previews may be published by a dedicated Tailscale node with its own daemon, so
        # preview links never share a hostname with the interface. That daemon is
        # addressed by socket; without one, the default system daemon is used.
        socket = self.c.get('tailscaleSocket')
        return self.command([self.c['tailscale'], *(['--socket=' + socket] if socket else []), *args])

    def canonical_workspace_cwd(self, cwd):
        return cwd

    def host_workspace(self, cwd):
        path = Path(cwd)
        if not path.is_absolute() or '..' in path.parts:
            raise ValueError('Invalid native workspace path')
        descriptor = safe_dir(path)
        os.close(descriptor)
        return path

    def workspace_path_allowed(self, cwd):
        policy = self.c.get('workspacePolicy', 'approved-roots')
        if policy == 'registered':
            return True
        if policy != 'approved-roots':
            raise ValueError('Unsupported workspace policy')
        return any(cwd == root or cwd.startswith(root.rstrip('/') + '/') for root in self.c['allowedRoots'])

    def process_identity(self, pid):
        if type(pid) is not int or pid <= 0:
            raise ValueError('Invalid process identity')
        # macOS exposes microsecond process birth times through libproc. Do not
        # use ps lstart: second precision can confuse a rapidly reused PID.
        import ctypes
        class BSDInfo(ctypes.Structure):
            _fields_ = [('flags', ctypes.c_uint32), ('status', ctypes.c_uint32),
                       ('xstatus', ctypes.c_uint32), ('pid', ctypes.c_uint32),
                       ('ppid', ctypes.c_uint32), ('uid', ctypes.c_uint32),
                       ('gid', ctypes.c_uint32), ('ruid', ctypes.c_uint32),
                       ('rgid', ctypes.c_uint32), ('svuid', ctypes.c_uint32),
                       ('svgid', ctypes.c_uint32), ('rfu', ctypes.c_uint32),
                       ('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32),
                       ('nfiles', ctypes.c_uint32), ('pgid', ctypes.c_uint32),
                       ('pjobc', ctypes.c_uint32), ('tdev', ctypes.c_uint32),
                       ('tpgid', ctypes.c_uint32), ('nice', ctypes.c_int32),
                       ('start_sec', ctypes.c_uint64), ('start_usec', ctypes.c_uint64)]
        info = BSDInfo()
        libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        probe = libproc.proc_pidinfo
        probe.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        probe.restype = ctypes.c_int
        if probe(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info)) != ctypes.sizeof(info):
            raise ValueError('Process identity unavailable')
        if info.pid != pid or any(uid != os.getuid() for uid in (info.uid, info.ruid, info.svuid)):
            raise ValueError('Process is not owned by the native user')
        return {'pid': pid, 'parent': info.ppid, 'birth': f'{info.start_sec}:{info.start_usec}'}

    def listener_pid(self, port):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError('Invalid listener port')
        result = self.command(['/usr/sbin/lsof', '-nP', '-a', f'-iTCP:{port}', '-sTCP:LISTEN', '-Fpn'])
        pids = set()
        addresses = []
        for line in result.splitlines():
            if line.startswith('p') and line[1:].isdigit():
                pids.add(int(line[1:]))
            elif line.startswith('n'):
                addresses.append(line[1:])
        if len(pids) != 1 or not addresses or any(address != f'127.0.0.1:{port}' for address in addresses):
            raise ValueError('Expected exactly one IPv4 loopback listener')
        return next(iter(pids))

    def daemon_identity(self):
        lock_path = Path(self.c['daemonHome']) / 'paseo.pid'
        lock = safe_read(lock_path)
        match = re.fullmatch(r'127\.0\.0\.1:([0-9]+)', lock.get('listen', ''))
        if not match:
            raise ValueError('Native daemon must have a pinned loopback endpoint')
        owner = self.process_identity(lock['pid'])
        worker = self.process_identity(self.listener_pid(int(match[1])))
        if worker['pid'] != owner['pid'] and worker['parent'] != owner['pid']:
            raise ValueError('Native daemon listener is not owned by its supervisor')
        if safe_read(lock_path) != lock or self.process_identity(owner['pid']) != owner:
            raise ValueError('Native daemon changed during identity verification')
        return f"{worker['pid']}:{worker['birth']}"

    def daemon_unreachable(self):
        """Whether the native daemon is down, read in process without a subprocess.

        True only on evidence: its pid file is gone, or its pinned loopback port refuses a
        connection. Anything that cannot be read answers False, the old behavior."""
        try:
            lock = safe_read(Path(self.c['daemonHome']) / 'paseo.pid')
        except FileNotFoundError:
            return True
        except (OSError, ValueError):
            return False
        match = re.fullmatch(r'127\.0\.0\.1:([0-9]+)', lock.get('listen', '') if isinstance(lock, dict) else '')
        if not match:
            return False
        try:
            with socket.create_connection(('127.0.0.1', int(match[1])), timeout=1):
                return False
        except ConnectionRefusedError:
            return True
        except OSError:
            return False

    def daemon_worker_alive(self, identity):
        """Whether the recorded daemon worker still runs, in process: same pid and birth."""
        pid, _, birth = str(identity).partition(':')
        if not pid.isdigit():
            return True  # Cannot tell: keep the recorded worker.
        try:
            return self.process_identity(int(pid))['birth'] == birth
        except ValueError:
            return False

    def daemon_worker(self):
        """The serving daemon worker and its start time, to explain a stop.

        The worker, not the supervisor's pid file, is used: a worker restart inside
        the same supervisor also closes terminals and keeps the pid file's time."""
        identity = self.daemon_identity()
        seconds, microseconds = identity.split(':')[1:3]
        return {'identity': identity, 'startedAt': int(seconds) + int(microseconds) / 1e6}

    def listener_identity(self, port, terminal):
        if not isinstance(terminal, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,160}', terminal):
            raise ValueError('Invalid managed terminal identity')
        pid = self.listener_pid(port)
        before = self.process_identity(pid)
        if self.terminal_environment(pid) != terminal:
            raise ValueError('Listener is not owned by the managed terminal')
        if self.listener_pid(port) != pid or self.process_identity(pid) != before:
            raise ValueError('Listener changed during identity verification')
        return f"{pid}:{before['birth']}"

    def listener_unchanged(self, entry):
        """Recheck the recorded listener in process, without lsof or curl.

        libproc and sysctl answer from the kernel without spawning anything, so
        this still works when subprocess checks time out. It proves the process
        that passed the last full check is alive, is the same process (microsecond
        birth time defeats PID reuse) and still carries the managed terminal ID.
        It cannot prove that process still holds the port; see the PR for #358."""
        recorded = entry.get('listener')
        if not isinstance(recorded, str) or not entry.get('terminal') or type(entry.get('backend')) is not int:
            return False
        pid, _, birth = recorded.partition(':')
        if not pid.isdigit() or not birth:
            return False
        pid = int(pid)
        try:
            alive = self.process_identity(pid)
        except ValueError:
            # Exited, or the PID now belongs to someone else: the old process is gone.
            raise ListenerLost('Backend listener process exited') from None
        if alive['birth'] != birth:
            raise ListenerLost('Backend listener process was replaced')
        try:
            terminal = self.terminal_environment(pid)
        except ValueError:
            raise ListenerLost('Backend listener environment unavailable') from None
        if terminal != entry['terminal']:
            # A live process now claims another terminal: an identity change.
            raise ValueError('Listener is not owned by the managed terminal')
        if not self.loopback_listener_held(pid, entry['backend']):
            raise ListenerLost('Backend listener no longer holds its loopback port')
        return True

    def in_process_check_agrees(self, port, listener):
        """Self-check run at every full verification, right after lsof proved the listener.

        The in-process check must say yes for the proven port and no for a port
        the process does not listen on, so a check that always says yes never
        agrees. Any error, including an unevaluable probe, means no agreement."""
        pid, _, _ = str(listener).partition(':')
        try:
            if not pid.isdigit():
                return False
            pid = int(pid)
            listening = self.loopback_listening_ports(pid)
            # Deterministic: the first port after the proven one that this process
            # does not hold on loopback, wrapping round below it.
            probe = next((candidate for candidate in (*range(port + 1, 65536), *range(1, port))
                          if candidate not in listening), None)
            if probe is None:
                return False
            return self.loopback_listener_held(pid, port) is True and self.loopback_listener_held(pid, probe) is False
        except Exception:
            return False  # An error or an unevaluable layout means no grace later.

    def loopback_listener_held(self, pid, port):
        """Whether pid holds a TCP socket listening on exactly 127.0.0.1:port.

        Returns False when pid holds no such listener; a wildcard or IPv6 bind
        on the port does not count, because the route proxies to 127.0.0.1.
        Raises OSError when it cannot vouch: the kernel returned a structure of
        another size, or the listener set SO_REUSEPORT, which would let another
        process bind the same address and port beside it."""
        listening = self.loopback_listening_ports(pid)
        if listening.get(port):
            raise OSError('Shared-port listener; cannot vouch for the port')
        return port in listening

    def loopback_listening_ports(self, pid):
        """Map each port pid listens on at 127.0.0.1 to whether it set SO_REUSEPORT.

        Reads the process's descriptors through libproc, with no subprocess."""
        import ctypes
        ProcFDInfo, SocketFDInfo = _libproc_socket_types()
        libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        listing = libproc.proc_pidinfo
        listing.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        listing.restype = ctypes.c_int
        detail = libproc.proc_pidfdinfo
        detail.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        detail.restype = ctypes.c_int
        needed = listing(pid, 1, 0, None, 0)  # PROC_PIDLISTFDS
        if needed <= 0:
            raise OSError('Listener descriptors unavailable')
        count = min(needed // ctypes.sizeof(ProcFDInfo) + 16, 65536)
        fds = (ProcFDInfo * count)()
        written = listing(pid, 1, 0, fds, ctypes.sizeof(fds))
        if written <= 0 or written % ctypes.sizeof(ProcFDInfo):
            raise OSError('Listener descriptors unavailable')
        listening = {}
        for fd in fds[:written // ctypes.sizeof(ProcFDInfo)]:
            if fd.proc_fdtype != 2:  # PROX_FDTYPE_SOCKET
                continue
            info = SocketFDInfo()
            size = detail(pid, fd.proc_fd, 3, ctypes.byref(info), ctypes.sizeof(info))  # PROC_PIDFDSOCKETINFO
            if size <= 0:
                continue  # Closed since the listing.
            found = loopback_listener_port(info, size)
            if found is not None:
                port, shared = found
                listening[port] = listening.get(port, False) or shared
        return listening

    def terminal_environment(self, pid):
        # Read KERN_PROCARGS2 directly, separating argv from env. Parsing ps
        # output would let a command-line argument impersonate an env binding.
        import ctypes
        import struct
        libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        mib = (ctypes.c_int * 3)(1, 49, pid)
        argument_limit = os.sysconf('SC_ARG_MAX')
        if not 0 < argument_limit <= 2 * 1024 * 1024:
            raise ValueError('Unsupported native argument limit')
        size = ctypes.c_size_t(argument_limit)
        buffer = ctypes.create_string_buffer(size.value)
        if libc.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) != 0:
            raise ValueError('Listener environment unavailable')
        data = buffer.raw[:size.value]
        argc = struct.unpack_from('i', data)[0]
        if not 0 <= argc <= 65536:
            raise ValueError('Invalid listener argument count')
        offset = data.index(b'\0', 4) + 1
        while offset < len(data) and data[offset] == 0:
            offset += 1
        for _ in range(argc):
            offset = data.index(b'\0', offset) + 1
        # Do not log or persist the buffer: other entries may be credentials.
        matches = [part.split(b'=', 1)[1] for part in data[offset:].split(b'\0')
                   if part.startswith(b'PASEO_TERMINAL_ID=')]
        return matches[0].decode('ascii') if len(matches) == 1 else None

    def backend_ready(self, port):
        self.command(['/usr/bin/curl', '--fail', '--silent', '--show-error', '--max-time', '3',
                      '--output', '/dev/null', f'http://127.0.0.1:{port}/'])

    def free(self, port, retained=False):
        try:
            with socket.socket() as listener:
                listener.bind(('0.0.0.0', port))
        except OSError as error:
            if retained and self.only_retained_tailnet_connections(port):
                return
            raise subprocess.SubprocessError('Port is occupied') from error

    def verify_backend_unused(self, port):
        self.free(port)
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as probe:
            probe.bind(('::', port))

    def only_retained_tailnet_connections(self, port):
        # macOS keeps accepted TLS sockets after Serve removes a route. They
        # prevent wildcard bind, even though no listener remains. Only an owned
        # reservation may take this path; fresh reservations still require bind.
        status = json.loads(self.ts(['status', '--json']))['Self']
        if status['ID'] != self.c['nodeId'] or status['DNSName'].rstrip('.') != self.c['hostname']:
            raise ValueError('Tailscale identity changed during port verification')
        addresses = set(status['TailscaleIPs'])
        states = {'ESTABLISHED', 'FIN_WAIT_1', 'FIN_WAIT_2', 'CLOSE_WAIT', 'CLOSING', 'LAST_ACK', 'TIME_WAIT'}
        connections = []
        for line in self.command(['/usr/sbin/netstat', '-an', '-p', 'tcp']).splitlines():
            fields = line.split()
            if len(fields) < 6 or not fields[0].startswith('tcp'):
                continue
            address, separator, local_port = fields[3].rpartition('.')
            if separator and local_port == str(port):
                connections.append((address, fields[5]))
        return bool(connections) and all(address in addresses and state in states for address, state in connections)


def runtime_for(config):
    kind = config.get('runtime', 'container')
    if kind == 'native':
        return NativeRuntime(config)
    if kind == 'container':
        return Runtime(config)
    raise ValueError('Unsupported preview runtime')


class Broker:
    def __init__(self, config, runtime=None, reload_config=None, runtime_factory=runtime_for):
        self.c = config
        # Per-run memo for serving_worker(); None outside reconcile().
        self.serving_cache = None
        self.root = Path(config['deployment'])
        self.runtime_factory = runtime_factory
        self.runtime = runtime or runtime_factory(config)
        self.reload_config = reload_config
        self.ledger_path = self.root / 'https-broker-ledger.json'
        self.channel = Path(config['channel'])
        self.ledger = safe_read(self.ledger_path, 2 * 1024 * 1024) if self.ledger_path.exists() else {'entries': {}, 'requests': {}}

    def save(self, ledger=None):
        ledger = self.ledger if ledger is None else ledger
        if len(json.dumps(ledger)) > 2 * 1024 * 1024:
            raise ValueError('Broker ledger exceeds its read limit')
        atomic(self.ledger_path, ledger)
        self.ledger = ledger

    def key(self, r):
        return r['workspaceId'] + '.' + r['service']

    def max_active_routes(self):
        value = self.c.get('maxActiveRoutes', DEFAULT_MAX_ACTIVE_ROUTES)
        if type(value) is not int or not 1 <= value <= 128:
            return DEFAULT_MAX_ACTIVE_ROUTES
        return value

    def max_stopped_reservations(self):
        value = self.c.get('maxStoppedReservations', DEFAULT_MAX_STOPPED_RESERVATIONS)
        if type(value) is not int or not 0 <= value <= 256:
            return DEFAULT_MAX_STOPPED_RESERVATIONS
        return value

    def stopped_ttl_seconds(self):
        value = self.c.get('stoppedReservationTtlSeconds', DEFAULT_STOPPED_TTL_SECONDS)
        if type(value) not in (int, float) or value <= 0:
            return DEFAULT_STOPPED_TTL_SECONDS
        return value

    def capacity_summary(self):
        active = 0
        stopped = 0
        for entry in self.ledger['entries'].values():
            if not isinstance(entry, dict) or 'frontend' not in entry:
                continue
            if is_settled_stopped(entry):
                stopped += 1
            else:
                active += 1
        return {
            'active': active,
            'activeLimit': self.max_active_routes(),
            'stopped': stopped,
            'stoppedLimit': self.max_stopped_reservations(),
            'total': active + stopped,
        }

    def port_in_cooldown(self, port, key, now):
        record = self.ledger.get('retiredPorts', {}).get(str(port))
        if not isinstance(record, dict):
            return False
        owner = record.get('key')
        retired_at = record.get('retiredAt')
        if owner == key or type(retired_at) not in (int, float):
            return False
        return 0 <= now - retired_at < RETIRED_PORT_COOLDOWN_SECONDS

    def verify_publication_clear(self, port, publication):
        if (not isinstance(publication, dict) or set(publication) - {'TCP', 'Web', 'AllowFunnel', 'Services', 'Foreground'}
                or any(not isinstance(publication.get(field, {}), dict)
                for field in ('TCP', 'Web', 'AllowFunnel')) or publication.get('Services')
                or publication.get('Foreground') or any(publication.get('AllowFunnel', {}).values())):
            raise ValueError('Ambiguous publication state')
        text = str(port)
        if text in publication.get('TCP', {}) or any(address.endswith(':' + text) for address in publication.get('Web', {})):
            raise ValueError('Preview address remains published')

    def verify_listener_idle(self, entry):
        backend = entry.get('backend')
        if backend is not None:
            if type(backend) is not int or not 1 <= backend <= 65535:
                raise ValueError('Invalid backend port')
            self.runtime.verify_backend_unused(backend)
        listener = entry.get('listener')
        if listener and hasattr(self.runtime, 'process_identity'):
            pid, birth = listener.split(':', 1)
            if not pid.isdecimal() or int(pid) <= 0 or not re.fullmatch(r'[0-9]+:[0-9]+', birth):
                raise ValueError('Invalid backend process identity')
            try:
                os.kill(int(pid), 0)
            except ProcessLookupError:
                pass
            else:
                if self.runtime.process_identity(int(pid))['birth'] == birth:
                    raise ValueError('Backend process is still present')

    def retire_settled_entry(self, key, entry, *, now, publication, record_port_cooldown=True):
        """Safely retire one settled stopped entry after verifying Serve and backend are clear."""
        if not is_settled_stopped(entry):
            return False
        if not isinstance(entry.get('workspaceId'), str) or not isinstance(entry.get('service'), str):
            return False
        self.verify_publication_clear(entry['frontend'], publication)
        if entry.get('backend') is not None or entry.get('listener'):
            self.verify_listener_idle(entry)
        identity = {
            'workspaceId': entry['workspaceId'],
            'service': entry['service'],
            'origin': 'https://' + self.address(entry),
            'stoppedAt': entry['stoppedAt'],
        }
        generation = entry.get('generation', digest(identity))
        self.withdraw_origin(identity)
        updated = dict(self.ledger, entries=self.ledger['entries'].copy())
        barriers = self.ledger.get('retiredStops', {})
        updated['retiredStops'] = {**barriers, key: max(barriers.get(key, 0), entry['stoppedAt'])}
        updated['retiredGenerations'] = {**self.ledger.get('retiredGenerations', {}), key: generation}
        if record_port_cooldown:
            updated['retiredPorts'] = {
                **self.ledger.get('retiredPorts', {}),
                str(entry['frontend']): {'key': key, 'retiredAt': now},
            }
        del updated['entries'][key]
        self.save(updated)
        return True

    def reclaim_stopped_entries(self, *, publication=None, now=None, evict_for_capacity=False):
        """Reclaim expired, confirmed-archived, and overflow settled-stopped reservations."""
        now = time.time() if now is None else now
        ttl = self.stopped_ttl_seconds()
        stopped_limit = self.max_stopped_reservations()
        total_limit = self.max_active_routes() + stopped_limit
        settled = [
            (key, entry)
            for key, entry in list(self.ledger['entries'].items())
            if is_settled_stopped(entry)
        ]
        if not settled:
            return 0
        candidates = []
        remaining = []
        for key, entry in settled:
            expired = (now - entry['stoppedAt']) >= ttl
            archived_ready = (
                entry.get('stopReason') == 'workspace_unavailable'
                and (
                    evict_for_capacity
                    or (
                        type(entry.get('archivedObservedAt')) in (int, float)
                        and (now - entry['archivedObservedAt']) >= ARCHIVED_RECLAIM_GRACE_SECONDS
                    )
                )
            )
            if expired or archived_ready:
                candidates.append((key, entry))
            else:
                remaining.append((key, entry))
        if evict_for_capacity:
            overflow_stopped = max(0, len(remaining) - stopped_limit)
            active_count = sum(
                1 for e in self.ledger['entries'].values() if 'frontend' in e and not is_settled_stopped(e)
            )
            overflow_total = max(0, active_count + len(remaining) - (total_limit - 1))
            need_evict = max(overflow_stopped, overflow_total)
            if need_evict > 0:
                remaining.sort(key=lambda item: item[1]['stoppedAt'])
                candidates.extend(remaining[:need_evict])
        if not candidates:
            return 0
        if publication is None:
            publication = self.runtime.publication()
        reclaimed = 0
        for key, entry in candidates:
            if key not in self.ledger['entries']:
                continue
            try:
                if self.retire_settled_entry(key, entry, now=now, publication=publication, record_port_cooldown=True):
                    reclaimed += 1
            except Exception:
                # Fail closed: keep any entry whose mapping or listener cannot be verified clear.
                continue
        return reclaimed

    def prune_tombstones(self, now=None):
        """Bound replay barriers and retired-port cooldown maps once past their safety window."""
        now = time.time() if now is None else now
        changed = False
        updated = dict(self.ledger)
        for field, ttl in (
            ('retiredStops', RETIRED_BARRIER_TTL_SECONDS),
            ('retiredStopAttempts', RETIRED_BARRIER_TTL_SECONDS),
        ):
            table = self.ledger.get(field)
            if isinstance(table, dict):
                kept = {k: v for k, v in table.items() if type(v) in (int, float) and (now - v) < ttl}
                if len(kept) != len(table):
                    updated[field] = kept
                    changed = True
        retired_ports = self.ledger.get('retiredPorts')
        if isinstance(retired_ports, dict):
            kept_ports = {
                port: rec
                for port, rec in retired_ports.items()
                if isinstance(rec, dict)
                and type(rec.get('retiredAt')) in (int, float)
                and (now - rec['retiredAt']) < RETIRED_PORT_COOLDOWN_SECONDS
            }
            if len(kept_ports) != len(retired_ports):
                updated['retiredPorts'] = kept_ports
                changed = True
        retired_gens = self.ledger.get('retiredGenerations')
        if isinstance(retired_gens, dict):
            live_keys = (
                set(updated.get('entries', {}))
                | set(updated.get('retiredStops', {}))
                | set(updated.get('retiredStopAttempts', {}))
            )
            kept_gens = {k: v for k, v in retired_gens.items() if k in live_keys}
            if len(kept_gens) != len(retired_gens):
                updated['retiredGenerations'] = kept_gens
                changed = True
        if changed:
            self.save(updated)

    def review_reservation(self, operation, binding, owner_home=None):
        if not WS.fullmatch(binding['workspaceId']) or not SERVICE.fullmatch(binding['service']):
            raise ValueError('Invalid reservation identity')
        with broker_lock(self.root, create=False) as check:
            fresh = self.reload_config()
            runtime_kind = fresh.get('runtime', 'container')
            if (runtime_kind not in ('native', 'container') or fresh['deployment'] != str(self.root)
                    or fresh['channel'] != str(self.channel)):
                raise ValueError('Broker topology changed')
            private_directory(self.root)
            verify_fence(fresh)
            verify_channel(fresh)
            self.c = fresh
            self.runtime = self.runtime_factory(fresh)
            self.runtime.preflight()
            worker = self.runtime.daemon_identity()
            self.ledger = json.loads(read_file(self.ledger_path, protected=True)[0])
            key = self.key(binding)
            entry = self.ledger['entries'].get(key)
            if entry is None:
                raise ValueError('No HTTPS reservation')
            port = entry.get('frontend')
            if (type(port) is not int or not self.c['portStart'] <= port <= self.c['portEnd']
                    or any(other.get('frontend') == port for name, other in self.ledger['entries'].items() if name != key)):
                raise ValueError('Reservation address is missing or ambiguous')
            if (entry.get('desired') != 'stopped' or entry.get('status') not in ('stopped', 'failed')
                    or entry.get('stopPending') or entry.get('removalPending')
                    or not 0 < entry.get('stoppedAt', 0) <= time.time()):
                raise ValueError('Reservation needs a settled stop')
            workspace_archived = False
            try:
                current = self.runtime.current(binding['workspaceId'], binding['service'], require_unique=True)
            except WorkspaceUnavailable:
                workspace_archived = True
                try:
                    current = self.runtime.stoppable(binding['workspaceId'], binding['service'])
                except WorkspaceUnavailable:
                    current = {'workspaceId': entry['workspaceId'], 'service': entry['service'],
                               'cwd': entry['cwd'], 'fingerprint': entry['fingerprint'],
                               'lifecycle': 'stopped', 'port': None, 'terminalId': None}
            identity = {name: entry[name] for name in ('workspaceId', 'service', 'cwd', 'fingerprint')}
            if workspace_archived:
                if current.get('lifecycle') != 'stopped':
                    raise ValueError('Stopped workspace service identity differs')
            elif (any(current.get(name) != value for name, value in identity.items())
                    or current.get('lifecycle') != 'stopped'):
                raise ValueError('Stopped workspace service identity differs')
            identity.update(origin='https://' + self.address(entry), stoppedAt=entry['stoppedAt'])
            # A legacy stop has no generation. Future reservations always have a random one.
            identity['generation'] = entry.get('generation', digest(identity))
            if operation == 'inspect':
                return identity
            if binding != identity:
                raise ValueError('Reviewed reservation differs')
            release = {'issuer': 'installation-owner', 'version': 1,
                       'configuration': digest(fresh), 'reservation': identity}
            updated = dict(self.ledger, entries=self.ledger['entries'].copy())
            if operation == 'release':
                expected_home = fresh.get('daemonHome') if runtime_kind == 'native' else fresh.get('deployment')
                if owner_home != expected_home:
                    raise ValueError('Workspace belongs to a different Host daemon')
                updated['entries'][key] = dict(entry, ownerRelease=release)
            elif operation == 'retire':
                if entry.get('ownerRelease') != release:
                    raise ValueError('Authenticated owner release required')
                if not workspace_archived:
                    terminals = self.runtime.cli(['terminal', 'ls', '--workspace', binding['workspaceId']])
                    if (not isinstance(terminals, list) or any(not isinstance(item.get('id'), str)
                            or item['id'] in (entry.get('terminal'), current.get('terminalId')) for item in terminals)):
                        raise ValueError('Managed terminal is still present or unverifiable')
                for backend_port in {entry.get('backend'), current.get('port')} - {None}:
                    if type(backend_port) is not int or not 1 <= backend_port <= 65535:
                        raise ValueError('Invalid backend port')
                    self.runtime.verify_backend_unused(backend_port)
                listener = entry.get('listener')
                if runtime_kind == 'native' and entry.get('backend') is not None and (not listener or not entry.get('terminal')):
                    raise ValueError('Recorded backend process identity is incomplete')
                if listener and hasattr(self.runtime, 'process_identity'):
                    pid, birth = listener.split(':', 1)
                    if not pid.isdecimal() or int(pid) <= 0 or not re.fullmatch(r'[0-9]+:[0-9]+', birth):
                        raise ValueError('Invalid backend process identity')
                    try:
                        os.kill(int(pid), 0)
                    except ProcessLookupError:
                        pass
                    else:
                        if self.runtime.process_identity(int(pid))['birth'] == birth:
                            raise ValueError('Backend process is still present')
                if not workspace_archived:
                    again = self.runtime.current(binding['workspaceId'], binding['service'], require_unique=True)
                    if any(again.get(field) != current.get(field) for field in
                           ('workspaceId', 'service', 'cwd', 'fingerprint', 'port', 'terminalId', 'lifecycle')):
                        raise ValueError('Workspace service changed during retirement')
                publication = self.runtime.publication()
                self.verify_publication_clear(entry['frontend'], publication)
                barriers = self.ledger.get('retiredStops', {})
                updated['retiredStops'] = {**barriers, key: max(barriers.get(key, 0), entry['stoppedAt'])}
                updated['retiredGenerations'] = {**self.ledger.get('retiredGenerations', {}),
                                                 key: identity['generation']}
                del updated['entries'][key]
            else:
                raise ValueError('Unsupported reservation operation')
            if worker != self.runtime.daemon_identity():
                raise ValueError('Daemon changed during review')
            check()
            if operation == 'retire':
                self.withdraw_origin(identity)
            self.save(updated)
            return identity

    def withdraw_origin(self, identity):
        directory = self.channel / 'origins'
        name = self.key(identity) + '.json'
        with physical_directory(directory) as (_, recheck):
            verify_channel(self.c)
            fd = recheck.directory_fd
            try:
                raw, info = read_file(directory / name, MAX_BYTES)
            except FileNotFoundError:
                pass
            else:
                claim = {field: identity[field] for field in ('workspaceId', 'service', 'origin')}
                if json.loads(raw) != claim or file_identity(info) != file_identity(os.stat(name, dir_fd=fd, follow_symlinks=False)):
                    raise ValueError('Origin claim differs from the reviewed reservation')
                os.unlink(name, dir_fd=fd)
            # Sync even on retry. The previous process may have exited just after unlink.
            os.fsync(fd)

    def route(self, entry):
        return {'Handlers': {'/': {'Proxy': f"http://127.0.0.1:{entry['backend']}"}}}

    def address(self, entry):
        return f"{self.c['hostname']}:{entry['frontend']}"

    def remove(self, entry):
        config = self.runtime.publication()
        address = self.address(entry)
        web = config.get('Web', {}).get(address)
        tcp = config.get('TCP', {}).get(str(entry['frontend']))
        if web is None and tcp is None:
            return
        if web != self.route(entry) or tcp != {'HTTPS': True}:
            raise ValueError('Owned mapping changed externally; no mutation performed')
        self.runtime.remove_mapping(entry['frontend'])
        after = self.runtime.publication()
        if address in after.get('Web', {}) or str(entry['frontend']) in after.get('TCP', {}):
            raise ValueError('Mapping removal not confirmed')

    def reserve(self, r, current):
        now = time.time()
        key = self.key(r)
        existing = self.ledger['entries'].get(key)
        config = self.runtime.publication()  # Funnel check BEFORE every mutation/adoption.
        if existing:
            if r.get('preferredPort', existing['frontend']) != existing['frontend']:
                raise ValueError('Stable reservation differs from requested origin')
            if existing['cwd'] != current['cwd']:
                raise ValueError('Workspace moved; administrator review required')
            return existing
        max_active = self.max_active_routes()
        max_total = max_active + self.max_stopped_reservations()
        active_count = sum(
            1 for e in self.ledger['entries'].values() if 'frontend' in e and not is_settled_stopped(e)
        )
        if active_count >= max_active:
            raise ValueError('Reservation limit reached; administrator review required')
        self.reclaim_stopped_entries(publication=config, now=now, evict_for_capacity=True)
        if len(self.ledger['entries']) >= max_total:
            raise ValueError('Reservation limit reached; administrator review required')
        allocated = {e['frontend'] for e in self.ledger['entries'].values() if 'frontend' in e}
        forbidden = set(self.c['reservedPorts']) | allocated | {current.get('port')} | self.runtime.registered_ports()
        port_start, port_end = self.c['portStart'], self.c['portEnd']
        if 'preferredPort' in r:
            ports = [r['preferredPort']]
        else:
            cursor = self.ledger.get('nextPort', port_start)
            if type(cursor) is not int or not port_start <= cursor <= port_end:
                cursor = port_start
            ports = list(range(cursor, port_end + 1)) + list(range(port_start, cursor))
        for port in ports:
            if not port_start <= port <= port_end or port in forbidden or str(port) in config.get('TCP', {}):
                continue
            if self.port_in_cooldown(port, key, now):
                continue
            if any(address.endswith(':' + str(port)) for address in config.get('Web', {})):
                continue
            try:
                self.runtime.free(port)
            except subprocess.SubprocessError:
                continue
            entry = {'workspaceId': r['workspaceId'], 'service': r['service'], 'frontend': port, 'cwd': current['cwd'], 'fingerprint': current['fingerprint'], 'desired': 'stopped', 'stoppedAt': 0}
            entry['generation'] = str(uuid.uuid4())
            entry['reservedAt'] = now
            self.ledger['entries'][key] = entry
            if 'preferredPort' not in r:
                self.ledger['nextPort'] = port + 1 if port < port_end else port_start
            self.save()
            return entry
        raise ValueError('Requested HTTPS port is reserved, occupied or outside policy')

    def activate(self, entry):
        daemon = self.runtime.daemon_identity() if self.c.get('restoreAfterRestart') else None
        # A preview that survived a daemon restart (#607) now runs under the new worker.
        # Read it before this check, so a restart during the check is never taken for
        # the worker the service ran under; it is recorded only if this check succeeds.
        recorded = entry.get('daemonWorker')
        serving = None
        if recorded and not self.runtime.daemon_worker_alive(recorded.get('identity')):
            serving = self.serving_worker()
        current = self.runtime.current(entry['workspaceId'], entry['service'])
        if current['cwd'] != entry['cwd'] or current['fingerprint'] != entry['fingerprint']:
            raise ConfigChanged('Service configuration identity changed')
        port = current.get('port')
        if current.get('lifecycle') != 'running' or not current.get('terminalId'):
            raise ServiceGone('Managed service stopped; explicit start required')
        # Native macOS allocation can use the full ephemeral range. The private
        # HTTPS reservation range constrains frontends, not loopback backends.
        if type(port) is not int or not 32768 <= port <= 65535 or port in self.c['reservedPorts'] or any(e.get('frontend') == port for e in self.ledger['entries'].values()):
            raise ValueError('Backend allocation conflicts with control plane or frontend')
        if entry.get('terminal') and (entry['terminal'] != current['terminalId'] or entry.get('backend') != port):
            raise ProcessChanged('Service process identity changed; explicit start required')
        if entry.get('terminal'):
            # The daemon still reports the recorded service running: evidence for
            # service_gone_cause even if this check then fails.
            entry['aliveAt'] = time.time()
        entry.update(backend=port, terminal=current['terminalId'])
        self.save()
        self.runtime.backend_ready(port)
        listener = self.runtime.listener_identity(port, current['terminalId'])
        if entry.get('listener') and entry['listener'] != listener:
            raise ProcessChanged('Backend listener process changed; explicit start required')
        entry['listener'] = listener
        self.save()
        # Self-check of the ABI-sensitive in-process check: it must confirm what
        # lsof just proved, or this route gets no timeout grace later.
        agreed = self.runtime.in_process_check_agrees(port, listener) is True
        before = self.runtime.publication()
        address = self.address(entry)
        web = before.get('Web', {}).get(address)
        tcp = before.get('TCP', {}).get(str(entry['frontend']))
        if web is not None or tcp is not None:
            if web != self.route(entry) or tcp != {'HTTPS': True}:
                raise ValueError('Publication conflict; unrelated mapping preserved')
        else:
            self.runtime.free(entry['frontend'], retained=bool(entry.get('mappingIntent')))
            # Ownership is persisted before mutation so a crash is recoverable.
            entry['mappingIntent'] = True
            self.save()
            self.runtime.set_mapping(entry['frontend'], port)
        after = self.runtime.publication()
        if after.get('Web', {}).get(address) != self.route(entry) or after.get('TCP', {}).get(str(entry['frontend'])) != {'HTTPS': True}:
            raise ValueError('HTTPS mapping verification failed')
        url = f'https://{address}/'
        self.runtime.verify(url)
        again = self.runtime.current(entry['workspaceId'], entry['service'])
        if again.get('lifecycle') != 'running':
            # Stopped mid-check, as when a daemon restart closes its terminal: a stop whose
            # cause service_gone_cause decides, not a changed process.
            raise ServiceGone('Managed service stopped; explicit start required')
        if (again['fingerprint'], again.get('terminalId'), again.get('port')) != (entry['fingerprint'], entry['terminal'], port):
            raise ProcessChanged('Service changed during verification')
        if daemon is not None:
            if self.runtime.daemon_identity() != daemon:
                self.remove_then_raise(entry, RecoveryPending('Daemon changed during verification'))
            entry['daemon'] = daemon
            entry.pop('recovery', None)
        for stale in ('error', 'misses', 'removalPending', 'needsReview', 'stopReason', 'restartedAt', 'daemonGapSince', 'failingSince'):
            entry.pop(stale, None)
        if 'daemonWorker' not in entry:
            # Recorded at start, and again after a restart the preview survived: the
            # daemon it last ran under, so a later stop reads exited or daemon_restart.
            worker = self.observed_daemon_worker()
            if worker:
                entry['daemonWorker'] = worker
        elif serving:
            entry['daemonWorker'] = serving
        # Only a full verification makes a route eligible to be kept through a
        # check that does not finish; the probe then proves it is the same process.
        now = time.time()
        entry.update(status='ready', url=url, verifiedAt=now, aliveAt=now, inProcessCheckAgreed=agreed)
        self.save()
        return {'status': 'ready', 'url': url, 'frontendPort': entry['frontend'], 'backendPort': port}

    def restore_after_restart(self, entry):
        if not self.c.get('restoreAfterRestart') or not entry.get('daemon'):
            return
        daemon = self.runtime.daemon_identity()
        if daemon == entry['daemon']:
            return
        current = self.runtime.current(entry['workspaceId'], entry['service'])
        if current['cwd'] != entry['cwd'] or current['fingerprint'] != entry['fingerprint']:
            raise ConfigChanged('Service configuration identity changed')
        recovery = entry.get('recovery', {})
        if recovery.get('daemon') != daemon:
            recovery = {'daemon': daemon, 'attempts': 0, 'retryAt': 0}
        if current['lifecycle'] == 'running':
            # A daemon that re-linked a surviving service reports the very terminal and
            # backend this broker last verified; activate() still requires the same
            # listener process before the link counts as ready again.
            survived = bool(entry.get('terminal')) and (current.get('terminalId'), current.get('port')) == (entry['terminal'], entry.get('backend'))
            if survived:
                return
            if not recovery.get('terminal') or current.get('terminalId') != recovery['terminal']:
                raise ProcessChanged('Unrecognized service after daemon restart; explicit start required')
            return
        # Remove the stale route before allowing the daemon to allocate a new backend.
        try:
            self.remove(entry)
        except subprocess.SubprocessError:
            entry['removalPending'] = True
            self.save()
            raise RecoveryPending('Removing the stale route after a daemon restart is pending') from None
        if recovery['attempts'] >= 3:
            raise RecoveryPending('Recovery failed three times; explicit start required')
        if time.time() < recovery['retryAt']:
            raise RecoveryPending('Waiting before retrying preview recovery')
        recovery.update(attempts=recovery['attempts'] + 1, retryAt=time.time() + 30 * (2 ** recovery['attempts']))
        entry.update(recovery=recovery, status='pending')
        entry.pop('url', None)
        self.save()
        atomic(self.channel / 'origins' / (self.key(entry) + '.json'),
               {'origin': f'https://{self.address(entry)}', 'workspaceId': entry['workspaceId'], 'service': entry['service']}, mode=0o644)
        started = self.runtime.lifecycle('start', current)
        if self.runtime.daemon_identity() != daemon:
            raise RecoveryPending('Daemon changed while starting preview')
        terminal = started.get('terminalId')
        if not terminal or started.get('lifecycle') != 'running':
            raise RecoveryPending('Preview start did not return a running terminal')
        # Only the acknowledged managed start may replace the old process identity.
        recovery['terminal'] = terminal
        entry.update(terminal=terminal, backend=started['port'])
        entry.pop('listener', None)
        self.save()

    def handle(self, r):
        now = time.time()
        validate(r, now)
        key = self.key(r)
        entry = self.ledger['entries'].get(key)
        replaces_retired = key in self.ledger.get('retiredGenerations', {})
        if entry and ('frontend' not in entry or (replaces_retired and 'reservedAt' not in entry)):
            # A request can target an older row beyond this pass's migration batch.
            self.migrate_legacy_entries(key)
            entry = self.ledger['entries'].get(key)
        retired_at = self.ledger.get('retiredStops', {}).get(key, 0)
        attempted_at = self.ledger.get('retiredStopAttempts', {}).get(key, 0)
        stopped_at = max(retired_at, attempted_at, (entry or {}).get('stoppedAt', 0))
        if r['operation'] in ('start', 'restart') and r['createdAt'] <= stopped_at:
            raise ValueError('Start predates explicit stop; submit a new request')
        if r['operation'] == 'status':
            if not entry:
                return {'status': 'failed', 'error': 'No HTTPS reservation'}
            if entry['desired'] == 'stopped':
                return {'status': 'stopped', 'frontendPort': entry.get('frontend')}
            try:
                return self.activate(entry)
            except Exception as error:
                if not entry.get('backend'):
                    raise
                # Same rule as reconcile(), so the two paths cannot drift apart.
                outcome = self.settle_failure(entry, error)
                if outcome is None:
                    # Kept but unverified: never report it as ready or hand out the URL.
                    return {'status': 'pending', 'message': entry['error'], 'misses': entry['misses'], 'frontendPort': entry['frontend']}
                if isinstance(outcome, subprocess.TimeoutExpired):
                    return {'status': 'pending', 'message': entry['error'], 'frontendPort': entry['frontend']}
                raise outcome
        if r['operation'] == 'retire':
            if entry and replaces_retired and r['createdAt'] < entry.get('reservedAt', 0):
                raise ValueError('Stop predates the current reservation')
            if retired_at and r['createdAt'] <= retired_at:
                if entry and 'frontend' in entry:
                    raise ValueError('Stop predates the current reservation')
                return {'status': 'retired'}
            stop_time = max(now, r['createdAt'])
            if not entry or 'frontend' not in entry:
                if entry is not None:
                    del self.ledger['entries'][key]
                barriers = self.ledger.setdefault('retiredStops', {})
                barriers[key] = max(barriers.get(key, 0), stopped_at, stop_time)
                self.save()
                return {'status': 'retired'}
            entry.update(desired='stopped', status='stopped', stoppedAt=stop_time, stopReason='stopped', stopPending=True)
            for stale in ('url', 'misses', 'error', 'restartedAt', 'daemonWorker', 'aliveAt', 'archivedObservedAt'):
                entry.pop(stale, None)
            self.save()
            if entry.get('backend') or entry.get('removalPending'):
                self.remove(entry)
                entry.pop('removalPending', None)
            current = None
            try:
                current = self.runtime.current(r['workspaceId'], r['service'])
            except WorkspaceUnavailable:
                try:
                    current = self.runtime.stoppable(r['workspaceId'], r['service'])
                except WorkspaceUnavailable:
                    current = None
            if current and current.get('lifecycle') == 'running':
                self.runtime.lifecycle('stop', current)
            entry.pop('stopPending', None)
            self.save()
            publication = self.runtime.publication()
            self.retire_settled_entry(key, entry, now=now, publication=publication, record_port_cooldown=True)
            return {'status': 'retired'}
        if r['operation'] == 'stop':
            if entry and replaces_retired and r['createdAt'] < entry.get('reservedAt', 0):
                raise ValueError('Stop predates the current reservation')
            if retired_at and r['createdAt'] <= retired_at:
                if entry and 'frontend' in entry:
                    raise ValueError('Stop predates the current reservation')
                return {'status': 'stopped'}
            if not entry or 'frontend' not in entry:
                current = None
                if not stopped_at:
                    # Verify a previously unknown identity before creating durable state.
                    current = self.runtime.current(r['workspaceId'], r['service'], require_unique=True)
                stop_time = max(now, r['createdAt'])
                attempts = self.ledger.setdefault('retiredStopAttempts', {})
                attempts[key] = max(stopped_at, stop_time)
                if entry is not None:
                    del self.ledger['entries'][key]
                self.save()
                if current is None:
                    current = self.runtime.current(r['workspaceId'], r['service'], require_unique=True)
                if current['lifecycle'] == 'running':
                    self.runtime.lifecycle('stop', current)
                    current = self.runtime.current(r['workspaceId'], r['service'], require_unique=True)
                if current['lifecycle'] != 'stopped':
                    raise ValueError('Service stop was not confirmed')
                self.ledger.setdefault('retiredStops', {})[key] = stop_time
                if attempts[key] <= stop_time:
                    del attempts[key]
                self.save()
                return {'status': 'stopped'}
            # stopPending stays until the daemon has stopped the process; reconcile()
            # repeats it if this request cannot reach the daemon.
            entry.update(desired='stopped', status='stopped', stoppedAt=now, stopReason='stopped', stopPending=True)
            for stale in ('url', 'misses', 'error', 'restartedAt', 'daemonWorker', 'aliveAt'):
                entry.pop(stale, None)
            self.save()
            if entry.get('backend'):
                self.remove(entry)
            try:
                current = self.runtime.current(r['workspaceId'], r['service'])
            except WorkspaceUnavailable:
                # An archived workspace can no longer start, but its service must still stop.
                current = self.runtime.stoppable(r['workspaceId'], r['service'])
            if current['lifecycle'] == 'running':
                self.runtime.lifecycle('stop', current)
            entry.pop('stopPending', None)
            self.save()
            return {'status': 'stopped'}
        current = self.runtime.current(r['workspaceId'], r['service'])
        if entry and 'frontend' not in entry:
            self.ledger.setdefault('retiredStopAttempts', {})[key] = stopped_at
            del self.ledger['entries'][key]
            entry = None
        entry = self.reserve(r, current)
        if r['operation'] == 'start' and current['lifecycle'] == 'running' and entry['fingerprint'] != current['fingerprint']:
            changed = ValueError('Running service configuration changed; use explicit restart')
            if entry.get('backend'):
                self.remove_then_raise(entry, changed)
            raise changed
        if entry.get('backend') and (r['operation'] == 'restart' or entry.get('fingerprint') != current['fingerprint'] or entry.get('terminal') != current.get('terminalId')):
            self.remove(entry)
            entry.pop('terminal', None)
            entry.pop('listener', None)
        if r['operation'] == 'restart' and current['lifecycle'] == 'running':
            self.runtime.lifecycle('stop', current)
            current = self.runtime.current(r['workspaceId'], r['service'])
        entry.update(desired='running', status='pending', fingerprint=current['fingerprint'])
        entry.pop('ownerRelease', None)
        for stale in ('recovery', 'misses', 'stopReason', 'restartedAt', 'daemonWorker', 'stopPending', 'aliveAt'):
            entry.pop(stale, None)
        self.save()
        # This is startup configuration, not a verified browser link.
        atomic(self.channel / 'origins' / (key + '.json'), {'origin': f'https://{self.address(entry)}', 'workspaceId': r['workspaceId'], 'service': r['service']}, mode=0o644)
        if current['lifecycle'] != 'running':
            self.runtime.lifecycle('start', current)
            entry.pop('terminal', None)
            entry.pop('listener', None)
        try:
            return self.activate(entry)
        except subprocess.SubprocessError:
            if entry.get('mappingIntent'):
                try:
                    self.remove(entry)
                except subprocess.SubprocessError:
                    entry['removalPending'] = True
            entry.update(status='pending')
            self.save()
            return {'status': 'pending', 'message': 'Backend or HTTPS is not ready; inspect status', 'frontendPort': entry['frontend']}

    def serving_worker(self):
        """The serving daemon worker, read at most once per reconcile run.

        After a restart every surviving entry needs it, and each read runs lsof; under
        load one read per entry could use up the run's budget. A restart later in the
        run leaves this value stale, never wrong in the dangerous direction: an entry
        records it only after its own check succeeds, so a service the later restart
        killed keeps its previous worker and still reads daemon_restart."""
        cache = self.serving_cache
        if cache is None:
            return self.observed_daemon_worker()
        if 'worker' not in cache:
            cache['worker'] = self.observed_daemon_worker()
        return cache['worker']

    def observed_daemon_worker(self):
        try:
            return self.runtime.daemon_worker()
        except Exception:
            return None  # Only explains stops; an unanswered check records no cause.

    def record_stop_cause(self, entry, error):
        for stale in ('stopReason', 'restartedAt'):
            entry.pop(stale, None)
        reason = self.service_gone_cause(entry) if isinstance(error, ServiceGone) else getattr(error, 'reason', None)
        if reason:
            entry['stopReason'] = reason

    def service_gone_cause(self, entry):
        """Why a verified service is gone, or None when that cannot be shown.

        'exited' needs the same daemon worker still serving. 'daemon_restart' needs
        a new worker that started after, and within RESTART_ATTRIBUTION_SECONDS of,
        the last verification under the old one. Anything else records no cause."""
        before = entry.get('daemonWorker')
        verified = entry.get('verifiedAt')
        if not before or type(verified) not in (int, float):
            return None
        # The last time the broker saw this service alive: a full verification, the daemon
        # reporting it running in its recorded terminal, or a passing direct probe.
        alive = entry.get('aliveAt')
        if type(alive) in (int, float) and alive > verified:
            verified = alive
        now = self.observed_daemon_worker()
        if not now:
            return None
        if now['identity'] == before['identity']:
            return 'exited'
        if 0 <= now['startedAt'] - verified <= RESTART_ATTRIBUTION_SECONDS:
            entry['restartedAt'] = now['startedAt']
            return 'daemon_restart'
        return None

    def publish_status(self):
        """Write every reservation's state for the daemon and helper to read.

        Only STATUS_FIELDS leave the ledger: names, ports, states, times and an error
        that is one of this module's fixed messages or an exception type name. No paths,
        terminals, listeners, fingerprints, URLs or command lines."""
        services = []
        for entry in self.ledger['entries'].values():
            if 'frontend' not in entry:
                continue
            item = {field: entry[field] for field in STATUS_FIELDS if field in entry}
            if 'error' in item:
                item['error'] = public_error(item['error'])
            services.append(item)
        # publishedAt says the broker is running; each entry's checkedAt says when that
        # entry was last rechecked, which a run that spends its deadline on requests skips.
        atomic(
            self.channel / STATUS_FILE,
            {
                'version': 1,
                'publishedAt': time.time(),
                'capabilities': {'retire': True},
                'capacity': self.capacity_summary(),
                'services': services,
            },
            mode=0o644,
        )

    def settle_failure(self, entry, error):
        """Apply one rule to a failed check of a route, for reconcile() and status.

        Returns None while the route is kept, otherwise the error that withdrew
        it. A timeout says nothing about who is listening, so a verified route
        survives timeouts for as long as the direct probe passes. A command that
        fails without timing out is kept the same way for FAILURE_GRACE_SECONDS.
        Everything else, and any change the in-process listener recheck finds,
        withdraws at once."""
        try:
            if self.hold_for_timeout(entry, error):
                return None
        except (ValueError, ListenerLost) as changed:
            error = changed
        except Exception:
            pass  # A recheck that cannot answer grants no grace.
        # A stopped entry only retries its removal; it has no route to recover.
        timed_out = isinstance(error, (subprocess.TimeoutExpired, DaemonUnavailable)) and entry.get('desired') == 'running'
        # Fail closed on process/config changes. Never revive a stopped service.
        if isinstance(error, ValueError):
            entry.update(desired='stopped', stoppedAt=time.time())
            self.record_stop_cause(entry, error)
        if timed_out and isinstance(error, DaemonUnavailable):
            message = DAEMON_DOWN_MESSAGE
        elif timed_out:
            message = TIMED_OUT_MESSAGE
        elif isinstance(error, (ValueError, RecoveryPending, ListenerLost)) and str(error) in BROKER_MESSAGES:
            message = str(error)
        else:
            # Library errors can echo their input, such as a path or parsed text.
            message = type(error).__name__
        # Never 'pending' after timeouts: the rebind refuses while any entry is 'pending'.
        # 'withdrawn' tells the owner the route went because checks kept timing out,
        # not because the service stopped or failed to start; it keeps its running intent.
        status = 'pending' if isinstance(error, RecoveryPending) else 'withdrawn' if timed_out else 'failed'
        entry.update(status=status, error=message)
        for stale in ('url', 'misses', 'failingSince'):
            entry.pop(stale, None)
        try:
            self.remove(entry)
            entry.pop('removalPending', None)
        except ValueError:
            entry['error'] = 'Mapping removal requires administrator review'
            entry['needsReview'] = True
            error = ValueError(entry['error'])
        except Exception:
            # Usually another timeout. The route may still be published; the
            # next cycle retries the removal, so no administrator is needed.
            entry['removalPending'] = True
        self.save()
        return error

    def repeat_stop(self, entry):
        """Carry out a recorded stop whose daemon call failed.

        Only within STOP_RETRY_SECONDS of the stop, and only against the terminal the
        broker last verified, which a re-linked survivor keeps: a service started again
        since then runs in another terminal and is left alone. Failures stay inside, so a
        stopped entry never takes the running failure rules."""
        stopped = entry.get('stoppedAt')
        if type(stopped) not in (int, float) or not 0 <= time.time() - stopped < STOP_RETRY_SECONDS:
            entry.pop('stopPending', None)
            self.save()
            return
        try:
            try:
                current = self.runtime.current(entry['workspaceId'], entry['service'])
            except WorkspaceUnavailable:
                current = self.runtime.stoppable(entry['workspaceId'], entry['service'])
            if current.get('lifecycle') == 'running' and entry.get('terminal') and current.get('terminalId') == entry['terminal']:
                self.runtime.lifecycle('stop', current)
        except (subprocess.SubprocessError, OSError):
            return  # The daemon is still unavailable; the next cycle tries again.
        except ValueError:
            pass  # Nothing the broker can act on; give up rather than guess.
        entry.pop('stopPending', None)
        self.save()

    def remove_then_raise(self, entry, definite):
        """Withdraw after a definite failure without letting the removal mask it.

        If the removal itself times out, the route may still be published: record
        the pending removal for the next cycle and raise the definite error, never
        the timeout, so no timeout grace can start from it."""
        try:
            self.remove(entry)
        except subprocess.SubprocessError:
            entry['removalPending'] = True
            self.save()
        raise definite

    def hold_for_timeout(self, entry, error):
        """Keep a verified route through a check that did not finish, when the direct probe passes.

        Only a route that passed a full verification, whose in-process check agreed
        with lsof at that verification, is eligible. The probe raises on positive
        evidence of a change, which settle_failure() withdraws at once. A timeout is
        held for as long as the probe passes. A daemon that cannot be reached is held
        for DAEMON_GAP_SECONDS, and a command that failed without timing out for
        FAILURE_GRACE_SECONDS, each from its first such check. The miss count only
        reports how many checks were delayed; it never withdraws, because a status
        request and the reconcile cycle each count one."""
        gap = isinstance(error, DaemonUnavailable)
        # A non-zero exit, or a subprocess that could not be spawned at all.
        failing = not gap and isinstance(error, (subprocess.CalledProcessError, OSError))
        if not gap and not failing and not isinstance(error, subprocess.TimeoutExpired):
            return False
        if entry.get('desired') != 'running' or entry.get('status') not in ('ready', 'unverified'):
            return False
        now = time.time()
        window = ('daemonGapSince', DAEMON_GAP_SECONDS) if gap else ('failingSince', FAILURE_GRACE_SECONDS) if failing else None
        if window:
            since = entry.get(window[0])
            if type(since) not in (int, float):
                since = now
            if not 0 <= now - since < window[1]:
                return False
        if type(entry.get('verifiedAt')) not in (int, float):
            return False
        if entry.get('inProcessCheckAgreed') is not True:
            return False
        if not self.runtime.listener_unchanged(entry) or self.runtime.backend_accepts(entry['backend']) is not True:
            return False
        # The probe just proved the recorded listener alive.
        entry['aliveAt'] = time.time()
        message = DAEMON_GAP_MESSAGE if gap else FAILING_MESSAGE if failing else DELAYED_MESSAGE
        # Neither window is closed here: only a full verification ends one, so an
        # interleaved timeout cannot restart its seconds.
        entry.update(status='unverified', misses=entry.get('misses', 0) + 1, error=message)
        if window:
            entry[window[0]] = since
        self.save()
        return True

    def reconcile(self, *, migrate_legacy=True):
        self.serving_cache = {}
        try:
            if migrate_legacy:
                self.migrate_legacy_entries()
            self.reconcile_entries()
        finally:
            self.serving_cache = None

    def migrate_legacy_entries(self, selected_key=None):
        # The caller holds the broker lock. Publish the barriers and remove their
        # old placeholder rows in a single durable replacement.
        entries = self.ledger['entries'].copy()
        confirmed = self.ledger.get('retiredStops', {}).copy()
        attempts = self.ledger.get('retiredStopAttempts', {}).copy()
        changed = False
        batch = ([(selected_key, entries[selected_key])] if selected_key is not None
                 else islice(self.ledger['entries'].items(), 32))
        for key, entry in batch:
            if 'frontend' in entry:
                if 'reservedAt' in entry or key not in self.ledger.get('retiredGenerations', {}):
                    continue
                # The creation time of an older replacement is unknown. Fence
                # requests already queued at the first locked observation.
                entries[key] = dict(entry, reservedAt=time.time())
            else:
                stopped = entry.get('stoppedAt')
                if (entry.get('desired') != 'stopped' or entry.get('status') != 'stopped'
                        or type(stopped) not in (int, float) or not 0 < stopped < float('inf')
                        or not isinstance(entry.get('workspaceId'), str) or not WS.fullmatch(entry['workspaceId'])
                        or not isinstance(entry.get('service'), str) or not SERVICE.fullmatch(entry['service'])
                        or self.key(entry) != key or entry.get('backend') or entry.get('removalPending')):
                    continue
                barriers = attempts if entry.get('stopPending') else confirmed
                barriers[key] = max(barriers.get(key, 0), stopped)
                del entries[key]
            changed = True
        if changed:
            self.save(dict(self.ledger, entries=entries, retiredStops=confirmed, retiredStopAttempts=attempts))

    def reconcile_entries(self):
        deadline = time.monotonic() + RECONCILE_SECONDS
        items = list(self.ledger['entries'].items())
        if not items:
            return
        cursor = self.ledger.get('reconcileCursor', 0) % len(items)
        limit = min(len(items), MAX_RECONCILE_PER_PASS)
        # One serve status read per cycle covers every stopped entry; remove()
        # reads again before it changes anything.
        published = None
        for index in range(limit):
            if time.monotonic() > deadline:
                break
            key, entry = items[(cursor + index) % len(items)]
            self.ledger['reconcileCursor'] = (cursor + index + 1) % len(items)
            if key not in self.ledger['entries']:
                continue
            now = time.time()
            entry['checkedAt'] = now
            self.save()
            if entry.get('desired') == 'stopped':
                try:
                    if entry.get('backend') or entry.get('removalPending') or entry.get('stopPending'):
                        if published is None:
                            published = self.runtime.publication()
                        if 'frontend' in entry and (self.address(entry) in published.get('Web', {}) or str(entry['frontend']) in published.get('TCP', {})):
                            self.remove(entry)
                            entry.pop('removalPending', None)
                        if entry.get('stopPending'):
                            self.repeat_stop(entry)
                    if is_settled_stopped(entry):
                        if entry.get('stopReason') == 'workspace_unavailable':
                            observed = entry.get('archivedObservedAt')
                            if type(observed) not in (int, float):
                                entry['archivedObservedAt'] = now
                                self.save()
                            elif now - observed >= ARCHIVED_RECLAIM_GRACE_SECONDS:
                                if published is None:
                                    published = self.runtime.publication()
                                try:
                                    stoppable = self.runtime.stoppable(entry['workspaceId'], entry['service'])
                                except WorkspaceUnavailable:
                                    stoppable = None
                                if not stoppable or stoppable.get('lifecycle') != 'running':
                                    self.retire_settled_entry(key, entry, now=now, publication=published, record_port_cooldown=True)
                        elif now - entry['stoppedAt'] >= self.stopped_ttl_seconds():
                            if published is None:
                                published = self.runtime.publication()
                            self.retire_settled_entry(key, entry, now=now, publication=published, record_port_cooldown=True)
                except Exception as error:
                    if key in self.ledger['entries']:
                        self.settle_failure(entry, error)
                continue
            if not entry.get('backend'):
                continue
            try:
                self.restore_after_restart(entry)
                self.activate(entry)
            except Exception as error:
                self.settle_failure(entry, error)

    def run(self):
        with broker_lock(self.root):
            # A process loaded before a managed migration must not use stale pins.
            if self.reload_config is not None:
                fresh = self.reload_config()
                if fresh['deployment'] != str(self.root) or fresh['channel'] != str(self.channel):
                    raise ValueError('Broker topology changed while acquiring lock')
                self.c = fresh
                self.runtime = self.runtime_factory(fresh)
            verify_fence(self.c)
            verify_channel(self.c)
            self.runtime.preflight()
            # Reload inside the lock to serialize concurrent consumers.
            if self.ledger_path.exists():
                self.ledger = safe_read(self.ledger_path, 2 * 1024 * 1024)
            self.migrate_legacy_entries()
            requests = []
            for path in islice((self.channel / 'inbox').iterdir(), 128):
                if not ID.fullmatch(path.stem) or path.suffix != '.json':
                    continue
                try:
                    r = safe_read(path, MAX_BYTES)
                    validate(r, time.time())
                    if r['id'] != path.stem:
                        raise ValueError('Filename identity mismatch')
                    requests.append((path, r))
                except (ValueError, OSError):
                    atomic(self.channel / 'receipts' / path.name, {'status': 'failed', 'error': 'Invalid, unsafe or expired request'}, mode=0o644)
                    path.unlink(missing_ok=True)
            requests.sort(key=lambda item: (item[1]['operation'] not in ('stop', 'retire'), item[1]['createdAt']))
            deadline = time.monotonic() + 40
            for path, r in requests[:16]:
                if time.monotonic() > deadline:
                    break
                old = self.ledger['requests'].get(r['id'])
                if old:
                    result = {'status': 'failed', 'error': 'Request already consumed; submit status with a new ID'}
                else:
                    # Journal before action. Crash leaves an indeterminate request that must
                    # be inspected, never replayed as a fresh start.
                    self.ledger['requests'][r['id']] = time.time()
                    self.save()
                    try:
                        result = self.handle(r)
                    except Exception as error:
                        result = {'status': 'failed', 'error': str(error) if isinstance(error, ValueError) else type(error).__name__}
                atomic(self.channel / 'receipts' / path.name, {'id': r['id'], **result}, mode=0o644)
                path.unlink(missing_ok=True)
            self.ledger['requests'] = {k: v for k, v in self.ledger['requests'].items() if v > time.time() - 600}
            self.save()
            for receipt in islice((self.channel / 'receipts').iterdir(), 128):
                if ID.fullmatch(receipt.stem) and receipt.suffix == '.json' and receipt.lstat().st_mtime < time.time() - 86400:
                    receipt.unlink(missing_ok=True)
            if time.monotonic() < deadline:
                self.reconcile(migrate_legacy=False)
            self.prune_tombstones()
            self.publish_status()


def main(runtime_factory=runtime_for):
    try:
        if len(sys.argv) == 1:
            Broker(load(protected=True), reload_config=lambda: load(protected=True), runtime_factory=runtime_factory).run()
        elif sys.argv[1:] in (['inspect-reservation'], ['retire-reservation']):
            read_config = lambda: load(Path(__file__).with_name('host-config.json'), protected=True)
            broker = Broker(read_config(), reload_config=read_config, runtime_factory=runtime_factory)
            data = sys.stdin.buffer.read(8193)
            if len(data) > 8192:
                raise ValueError('Reservation review input exceeds size limit')
            print(json.dumps(broker.review_reservation(sys.argv[1].split('-')[0], json.loads(data))))
        else:
            raise ValueError('Unknown broker command')
    except BlockingIOError:
        if len(sys.argv) != 1:
            sys.exit('Broker is busy')
    except Exception as error:
        print('HTTPS broker check failed: ' + (str(error) if isinstance(error, ValueError) else type(error).__name__), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
