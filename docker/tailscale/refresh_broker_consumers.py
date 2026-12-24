#!/usr/bin/env python3
"""Refresh installed native preview broker consumer files in place under broker_lock.

Preserves https-broker-ledger.json, https-broker.lock, tailnet policy pins and channel
identities. host-config.json changes in exactly one way: a cliCommand entry that reaches
the daemon CLI through a Host release path this installation no longer selects is
repointed to the installation's current Host release link (see _repointed_cli_command),
and never on a broker fenced by a channel rebind, whose fence binds that file's bytes;
there the superseded path is reported as cliCommandHeld instead.
Validates all Python source files and verifies the candidate host_config.load() accepts
the installed host-config.json before acquiring the lock. Backs up every target file
before replacing any file, copies the ledger into the same backup folder before a new
https_broker.py can run, handles BaseException and SIGTERM with rollback, and reports
incomplete rollback honestly. A broker whose login job still runs in macOS background
priority is reloaded at normal priority (see _normal_priority_job).
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import stat
import subprocess
import sys
import time

NATIVE_FILES = (
    'https_broker.py',
    'channel_identity.py',
    'host_config.py',
    'launch_agent.py',
    'https-preview.py',
    'uninstall-https-broker.py',
    'paseo-preview.mjs',
    'preview-broker-client.mjs',
)

VERSION_MARKER = '.vorteo-consumer-version.json'
LEDGER = 'https-broker-ledger.json'
# Where every Host release keeps the daemon CLI the native broker runs.
CLI_SUFFIX = os.path.join('packages', 'cli', 'bin', 'paseo')
CALENDAR_VERSION_RE = re.compile(r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')


class _RefreshTerminated(BaseException):
    """Raised on SIGTERM during file replacement so rollback runs before exit."""


def _load_module_from_path(module_name, module_path):
    spec = importlib.util.spec_from_file_location(module_name, module_path)
    if spec is None or spec.loader is None:
        raise ValueError(f'Unable to load {module_name} from {module_path}')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


channel_identity = _load_module_from_path(
    '_vorteo_channel_identity',
    Path(__file__).resolve().parent / 'channel_identity.py',
)
launch_agent = _load_module_from_path(
    '_vorteo_launch_agent',
    Path(__file__).resolve().parent / 'launch_agent.py',
)


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _parse_version_tuple(value):
    if not isinstance(value, str):
        return None
    match = CALENDAR_VERSION_RE.match(value.strip())
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def _is_downgrade(installed_version, candidate_version):
    installed_tuple = _parse_version_tuple(installed_version)
    candidate_tuple = _parse_version_tuple(candidate_version)
    if installed_tuple is None or candidate_tuple is None:
        return False
    return candidate_tuple < installed_tuple


def _read_regular_if_exists(path):
    """Read an existing regular file without following symlinks, or return None if absent."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise ValueError(f'Unsafe non-regular target file: {path}')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_ino != info.st_ino:
            raise ValueError(f'Target file changed during read: {path}')
        chunks = []
        while True:
            part = os.read(fd, 65536)
            if not part:
                break
            chunks.append(part)
        return b''.join(chunks)
    finally:
        os.close(fd)


def _is_safe_dir_chain(base, relative_parts):
    """Return True iff base and each child directory exist as real, non-symlink directories."""
    current = base
    for part in ('', *relative_parts):
        if part:
            current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            return False
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            return False
    return True


def _ensure_safe_backups_dir(root):
    """Ensure <root>/backups is a private non-symlink directory owned by the current user."""
    backups = root / 'backups'
    try:
        info = backups.lstat()
    except FileNotFoundError:
        backups.mkdir(mode=0o700)
        os.chmod(backups, 0o700)
        info = backups.lstat()
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError(f'Unsafe backups directory: {backups}')
    if info.st_uid != os.getuid():
        raise ValueError(f'Unprotected backups directory owned by another user: {backups}')
    if info.st_mode & 0o077:
        os.chmod(backups, 0o700)
    return backups


def _compile_python_sources(source_dir, names):
    loaded = {}
    for name in names:
        path = source_dir / name
        data = _read_regular_if_exists(path)
        if data is None:
            raise ValueError(f'Missing source file: {path}')
        if name.endswith('.py'):
            try:
                compile(data.decode('utf-8'), str(path), 'exec')
            except (UnicodeDecodeError, SyntaxError) as error:
                raise ValueError(f'Source file failed syntax check ({name}): {error}') from None
        loaded[name] = data
    return loaded


def _validate_candidate_host_config(source_dir, config_path):
    """Verify the candidate host_config.load() accepts the installed host-config.json."""
    candidate_ci = _load_module_from_path(
        '_vorteo_candidate_channel_identity',
        source_dir / 'channel_identity.py',
    )
    previous_ci = sys.modules.get('channel_identity')
    sys.modules['channel_identity'] = candidate_ci
    try:
        candidate_hc = _load_module_from_path(
            '_vorteo_candidate_host_config',
            source_dir / 'host_config.py',
        )
        load_fn = getattr(candidate_hc, 'load', None)
        if callable(load_fn):
            load_fn(config_path, protected=True)
    except Exception as error:
        raise ValueError(f'Candidate host_config.load rejected installed host-config.json: {error}') from None
    finally:
        if previous_ci is None:
            sys.modules.pop('channel_identity', None)
        else:
            sys.modules['channel_identity'] = previous_ci


def _inside(path, parent):
    """Whether normalized absolute `path` lies strictly inside `parent`, compared as text."""
    try:
        return path != parent and os.path.commonpath([path, parent]) == parent
    except ValueError:
        return False


def _repointed_cli_command(command, host_release_link, install_root):
    """The cliCommand with a superseded Host release path replaced, or None to keep it.

    The broker runs the daemon CLI through a Host release link so an update reaches it
    (install-native-https-broker.py stable_path). When an installation moves to another
    link, the recorded entry keeps naming the abandoned one and the broker runs whichever
    release that link last selected, forever. Only this exact shape is rewritten: an entry
    `<prefix>/packages/cli/bin/paseo` whose prefix is another path inside this
    installation's own folder becomes the same file under the current link, which must
    also sit inside that folder and hold the CLI. Anything else, including a CLI outside
    the installation, stays as the administrator pinned it.
    """
    if not host_release_link or not install_root or not isinstance(command, list):
        return None
    link = os.path.normpath(host_release_link)
    installation = os.path.normpath(install_root)
    if not os.path.isabs(link) or not os.path.isabs(installation) or not _inside(link, installation):
        return None
    current = os.path.join(link, CLI_SUFFIX)
    tail = os.sep + CLI_SUFFIX
    changed = False
    result = []
    for part in command:
        if not isinstance(part, str):
            return None
        normalized = os.path.normpath(part)
        if os.path.isabs(normalized) and normalized.endswith(tail) and normalized != current:
            if _inside(normalized[:-len(tail)], installation):
                result.append(current)
                changed = True
                continue
        result.append(part)
    if not changed or not os.path.isfile(current):
        return None
    return result


def _existing_mode(path, default):
    try:
        return stat.S_IMODE(path.lstat().st_mode)
    except FileNotFoundError:
        return default


def _verify_broker_startup(config_path):
    """The checks https_broker.py Broker.run makes on its configuration before it serves.

    The migration fence binds host-config.json's exact bytes and the channel pins bind the
    request folders. The tailnet preflight that follows them in the broker is left out: it
    reads live node state, not this file.
    """
    raw, _ = channel_identity.read_file(config_path, 65536, protected=True)
    config = json.loads(raw.decode('utf-8'))
    channel_identity.verify_fence(config)
    channel_identity.verify_channel(config)


def _repoint_refusal(root, config, config_path):
    """Why this broker's host-config.json must not be rewritten, or None."""
    fence = root / channel_identity.FENCE
    if os.path.lexists(fence) or 'channelFilesystemIdentity' in config:
        # verify_fence compares the file's sha256 with the digest the channel rebind
        # committed. Any rewrite, even one that keeps the meaning, stops the broker.
        return 'fenced'
    try:
        _verify_broker_startup(config_path)
    except Exception as error:
        detail = str(error) if isinstance(error, ValueError) else type(error).__name__
        return f'startup-check-fails: {detail}'
    return None


def _planned_cli_repoint(root, home, host_release_link, install_root):
    """Writes that repoint a superseded cliCommand, read fresh.

    Returns (writes, change, held): the [(label, dest, bytes, mode)] to apply with
    {'from': [...], 'to': [...]}, or no writes and the same pair plus 'reason' in `held`
    when the command is superseded but this broker's configuration must stay as it is.
    """
    config_path = root / 'host-config.json'
    raw_config, _ = channel_identity.read_file(config_path, protected=True)
    config = json.loads(raw_config.decode('utf-8'))
    if not isinstance(config, dict) or config.get('runtime') != 'native':
        return [], None, None
    previous = config.get('cliCommand')
    repointed = _repointed_cli_command(previous, host_release_link, install_root)
    if repointed is None:
        return [], None, None
    refusal = _repoint_refusal(root, config, config_path)
    if refusal is not None:
        return [], None, {'from': previous, 'to': repointed, 'reason': refusal}
    planned = [(
        'host-config.json',
        config_path,
        json.dumps(dict(config, cliCommand=repointed)).encode('utf-8'),
        _existing_mode(config_path, 0o600),
    )]
    # The channel marker repeats the command for the preview helper. It follows only when
    # it is this broker's own marker and still repeats the command being replaced.
    channel = config.get('channel')
    marker_path = None
    if isinstance(channel, str) and os.path.isabs(channel):
        marker_path = Path(os.path.normpath(channel)) / 'installed.json'
    elif home is not None:
        marker_path = home / '.local' / 'share' / 'paseo-preview' / 'https' / 'installed.json'
    if marker_path is not None:
        try:
            raw_marker = _read_regular_if_exists(marker_path)
            marker = json.loads(raw_marker.decode('utf-8')) if raw_marker is not None else None
            owned = marker is not None and marker_path.lstat().st_uid == os.getuid()
        except (ValueError, OSError, UnicodeDecodeError):
            marker, owned = None, False
        if (owned and isinstance(marker, dict) and marker.get('deployment') == str(root)
                and marker.get('cliCommand') == previous):
            planned.append((
                'installed.json',
                marker_path,
                json.dumps(dict(marker, cliCommand=repointed)).encode('utf-8'),
                _existing_mode(marker_path, 0o600),
            ))
    return planned, {'from': previous, 'to': repointed}, None


def _planned_native_targets(root, home_dir):
    """Return (targets, skipped_labels) for native broker scripts and optional AGENTS.md."""
    targets = [(name, name, root / name, 0o700) for name in NATIVE_FILES]
    skipped = []
    if home_dir is not None:
        config_dir = home_dir / '.config' / 'paseo-preview'
        if _is_safe_dir_chain(home_dir, ('.config', 'paseo-preview')):
            agents_dest = config_dir / 'AGENTS.md'
            try:
                info = agents_dest.lstat()
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                    skipped.append('AGENTS.md')
                else:
                    targets.append(('AGENTS.md', 'AGENT-INSTRUCTIONS.md', agents_dest, 0o644))
            except FileNotFoundError:
                targets.append(('AGENTS.md', 'AGENT-INSTRUCTIONS.md', agents_dest, 0o644))
        elif (home_dir / '.config').exists() or (home_dir / '.config').is_symlink():
            skipped.append('AGENTS.md')
    return targets, skipped


LAUNCH_AGENT = 'launch agent'
# Every broker installed before this refresh carries both. macOS then runs the broker and each
# daemon CLI call it makes at its lowest priority, so on a busy Mac a call outlasts its limit:
# starts fail and healthy previews are withdrawn.
BACKGROUND_KEYS = ('ProcessType', 'LowPriorityIO')


def _normal_priority_job(root, home):
    """This broker's own login job as (directory, current, wanted), or None to leave it alone.

    None when there is no job, it already runs at normal priority, or it is not this broker's.
    """
    if home is None or not _is_safe_dir_chain(home, ('Library', 'LaunchAgents')):
        return None
    directory = home / 'Library' / 'LaunchAgents'
    label = launch_agent.label_for('https-preview-broker', root)
    try:
        path = launch_agent.owned_plist(label, root / 'https_broker.py', directory)
    except (ValueError, plistlib.InvalidFileException):
        return None
    if path is None:
        return None
    current = plistlib.loads(path.read_bytes())
    if current.get('ProcessType') != 'Background' and not current.get('LowPriorityIO'):
        return None
    wanted = {key: value for key, value in current.items() if key not in BACKGROUND_KEYS}
    return directory, current, wanted


def _reload_job(root, job, run=subprocess.run, pause=time.sleep):
    """Reload the login job. Call under the broker lock, so no broker pass is interrupted.

    launchd can refuse a load while it still clears the old job, so each load is retried. The
    previous job is loaded again if the new one never loads.
    """
    directory, current, wanted = job

    def load(content):
        for attempt in range(5):
            if attempt:
                pause(1)
            try:
                launch_agent.install(content, root / 'https_broker.py', [], directory, run)
                return True
            except (OSError, subprocess.SubprocessError):
                continue
        return False

    try:
        if load(wanted):
            return
    except BaseException:
        # Interrupted between unload and load: never leave the broker without its job.
        load(current)
        raise
    if load(current):
        raise ValueError('the login job would not load at normal priority; the previous one is loaded again')
    raise ValueError('the login job would not load; run the preview broker installer again')


def _acquire_broker_lock(root, timeout_seconds):
    deadline = time.monotonic() + max(0.0, timeout_seconds)
    while True:
        ctx = channel_identity.broker_lock(root, create=True)
        try:
            check = ctx.__enter__()
            return ctx, check
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise ValueError('Preview broker lock busy; timed out waiting to refresh consumers') from None
            time.sleep(0.2)


def _atomic_write(dest, data, mode):
    temp = dest.parent / f'.{dest.name}.upgrade.{os.getpid()}.{time.time_ns()}'
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        view = memoryview(data)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        os.fchmod(fd, mode)
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        temp.unlink(missing_ok=True)
        raise
    os.close(fd)
    try:
        os.replace(temp, dest)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise


def _read_installed_version(root):
    marker = root / VERSION_MARKER
    raw = _read_regular_if_exists(marker)
    if raw is None:
        return None
    try:
        parsed = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return parsed.get('version') if isinstance(parsed, dict) else None


def _rollback_applied(applied):
    errors = []
    for label, dest, backup_file, existed in reversed(applied):
        try:
            if existed and backup_file is not None:
                data = backup_file.read_bytes()
                mode = stat.S_IMODE(backup_file.lstat().st_mode)
                _atomic_write(dest, data, mode)
            elif not existed:
                dest.unlink(missing_ok=True)
        except BaseException as rollback_error:
            errors.append(f'{label}: {rollback_error}')
    return errors


def refresh_broker_consumers(
    source_dir,
    root_dir,
    home_dir=None,
    lock_timeout=25.0,
    release_version=None,
    host_release_link=None,
    install_root=None,
):
    source = Path(source_dir).resolve()
    root = Path(os.path.normpath(str(Path(root_dir).absolute())))
    home = Path(os.path.normpath(str(Path(home_dir).absolute()))) if home_dir else None

    with channel_identity.physical_directory(root):
        config_path = root / 'host-config.json'
        raw_config, _ = channel_identity.read_file(config_path, protected=True)
        config = json.loads(raw_config.decode('utf-8'))
        if not isinstance(config, dict):
            raise ValueError('Broker host-config.json must be a JSON object')
        if config.get('runtime') != 'native':
            return {
                'status': 'skipped-non-native',
                'root': str(root),
                'reason': 'Only native Host preview brokers are refreshed automatically',
                **({'container': config['container']} if isinstance(config.get('container'), str) else {}),
            }

        installed_version = _read_installed_version(root)
        if release_version and installed_version and _is_downgrade(installed_version, release_version):
            return {
                'status': 'skipped-newer-installed',
                'root': str(root),
                'runtime': 'native',
                'installedVersion': installed_version,
                'releaseVersion': release_version,
                'reason': f'Installed broker version {installed_version} is newer than {release_version}',
            }

        targets, skipped = _planned_native_targets(root, home)
        source_names = sorted({source_name for _, source_name, _, _ in targets})
        loaded = _compile_python_sources(source, source_names)
        _validate_candidate_host_config(source, config_path)

        consumers = [(label, dest, loaded[source_name], mode) for label, source_name, dest, mode in targets]
        repoint, _, cli_held = _planned_cli_repoint(root, home, host_release_link, install_root)
        pending = []
        for label, dest, candidate, mode in [*consumers, *repoint]:
            existing = _read_regular_if_exists(dest)
            if existing is None or _sha256(existing) != _sha256(candidate):
                pending.append(label)
        if _normal_priority_job(root, home) is not None:
            pending.append(LAUNCH_AGENT)

        if not pending:
            return {
                'status': 'up-to-date',
                'root': str(root),
                'runtime': 'native',
                'updated': [],
                **({'cliCommandHeld': cli_held} if cli_held is not None else {}),
                **({'skipped': skipped} if skipped else {}),
            }

        ctx, check = _acquire_broker_lock(root, lock_timeout)
        try:
            check()
            installed_version = _read_installed_version(root)
            if release_version and installed_version and _is_downgrade(installed_version, release_version):
                return {
                    'status': 'skipped-newer-installed',
                    'root': str(root),
                    'runtime': 'native',
                    'installedVersion': installed_version,
                    'releaseVersion': release_version,
                    'reason': f'Installed broker version {installed_version} is newer than {release_version}',
                }

            # The configuration is read again under the lock: an install may have changed it.
            repoint, cli_change, cli_held = _planned_cli_repoint(root, home, host_release_link, install_root)
            to_apply = []
            for label, dest, candidate, mode in [*consumers, *repoint]:
                existing = _read_regular_if_exists(dest)
                if existing is None or _sha256(existing) != _sha256(candidate):
                    to_apply.append((label, dest, candidate, mode, existing))
            applied_labels = {label for label, _, _, _, _ in to_apply}
            if 'host-config.json' not in applied_labels:
                cli_change = None

            job = _normal_priority_job(root, home)
            if not to_apply and job is None:
                return {
                    'status': 'up-to-date',
                    'root': str(root),
                    'runtime': 'native',
                    'updated': [],
                    **({'cliCommandHeld': cli_held} if cli_held is not None else {}),
                    **({'skipped': skipped} if skipped else {}),
                }

            backups_root = _ensure_safe_backups_dir(root)
            backup = backups_root / f'upgrade-{time.time_ns()}'
            backup.mkdir(mode=0o700)

            # Phase 1: back up every existing file (including version marker) before replacing any.
            prepared = []
            for index, (label, dest, candidate, mode, existing) in enumerate(to_apply):
                backup_file = None
                if existing is not None:
                    backup_file = backup / f'{index:02d}-{dest.name}'
                    shutil.copy2(dest, backup_file)
                prepared.append((label, dest, candidate, mode, existing is not None, backup_file))

            # A newer broker rewrites older ledger rows on its first run and that cannot be
            # rehearsed. Keep the ledger as the old broker left it, beside the old code.
            ledger_backup = None
            if 'https_broker.py' in applied_labels:
                ledger = _read_regular_if_exists(root / LEDGER)
                if ledger is not None:
                    ledger_backup = backup / LEDGER
                    _atomic_write(ledger_backup, ledger, 0o600)

            marker_entry = None
            if release_version:
                marker_dest = root / VERSION_MARKER
                marker_existing = _read_regular_if_exists(marker_dest)
                marker_backup = None
                if marker_existing is not None:
                    marker_backup = backup / f'{len(prepared):02d}-{VERSION_MARKER}'
                    shutil.copy2(marker_dest, marker_backup)
                marker_payload = json.dumps(
                    {'version': release_version, 'updatedAt': time.time()},
                    sort_keys=True,
                ).encode('utf-8')
                marker_entry = (
                    VERSION_MARKER,
                    marker_dest,
                    marker_payload,
                    0o600,
                    marker_existing is not None,
                    marker_backup,
                )

            # Phase 2: replace all files under SIGTERM/BaseException rollback protection.
            # Append to `applied` BEFORE each write so a SIGTERM between os.replace and
            # the next statement never leaves a replaced file out of rollback.
            applied = []
            previous_sigterm = None
            can_handle_sigterm = hasattr(signal, 'SIGTERM')
            if can_handle_sigterm:
                def _on_sigterm(_signum, _frame):
                    raise _RefreshTerminated('Received SIGTERM during preview broker refresh')
                try:
                    previous_sigterm = signal.signal(signal.SIGTERM, _on_sigterm)
                except ValueError:
                    can_handle_sigterm = False

            try:
                for label, dest, candidate, mode, existed, backup_file in prepared:
                    applied.append((label, dest, backup_file, existed))
                    _atomic_write(dest, candidate, mode)
                if marker_entry is not None:
                    label, dest, payload, mode, existed, backup_file = marker_entry
                    applied.append((label, dest, backup_file, existed))
                    _atomic_write(dest, payload, mode)
                if cli_change is not None:
                    # Whatever the broker would refuse at its next run is refused here,
                    # while every replaced file can still be put back.
                    _validate_candidate_host_config(source, config_path)
                    try:
                        _verify_broker_startup(config_path)
                    except Exception as error:
                        detail = str(error) if isinstance(error, ValueError) else type(error).__name__
                        raise ValueError(f'the broker would refuse its repointed configuration: {detail}') from None
                check()
                if job is not None:
                    # Last, so a file that could not be replaced never leaves a reloaded job.
                    _reload_job(root, job)
            except BaseException as error:
                rollback_errors = _rollback_applied(applied)
                if isinstance(error, (KeyboardInterrupt, SystemExit, _RefreshTerminated)):
                    if rollback_errors:
                        sys.stderr.write(
                            f'Preview broker refresh interrupted; rollback incomplete, backup at {backup}: '
                            + '; '.join(rollback_errors)
                            + '\n',
                        )
                    raise
                if rollback_errors:
                    raise ValueError(
                        f'Failed to replace preview broker consumers (rollback incomplete, backup at {backup}): '
                        f'{error}; rollback errors: {"; ".join(rollback_errors)}',
                    ) from None
                raise ValueError(
                    f'Failed to replace preview broker consumers (rolled back, backup at {backup}): {error}',
                ) from None
            finally:
                if can_handle_sigterm and previous_sigterm is not None:
                    signal.signal(signal.SIGTERM, previous_sigterm)

            return {
                'status': 'updated',
                'root': str(root),
                'runtime': 'native',
                'updated': [
                    *(label for label, _, _, _, _, _ in prepared),
                    *([LAUNCH_AGENT] if job is not None else []),
                ],
                'backup': str(backup),
                **({'ledgerBackup': str(ledger_backup)} if ledger_backup is not None else {}),
                **({'cliCommand': cli_change} if cli_change is not None else {}),
                **({'cliCommandHeld': cli_held} if cli_held is not None else {}),
                **({'skipped': skipped} if skipped else {}),
            }
        finally:
            ctx.__exit__(None, None, None)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Refresh installed native preview broker consumers under broker_lock.')
    parser.add_argument('--source', required=True, help='Path to release docker/tailscale directory')
    parser.add_argument('--root', required=True, help='Path to installed native preview broker deployment directory')
    parser.add_argument('--home', default=None, help='Host user home directory (for native AGENTS.md refresh)')
    parser.add_argument('--lock-timeout', type=float, default=25.0, help='Seconds to wait for broker_lock')
    parser.add_argument('--release-version', default=None, help='Calendar version of the release supplying these consumers')
    parser.add_argument('--host-release-link', default=None, help="The installation's current Host release link")
    parser.add_argument('--install-root', default=None, help='The installation folder that holds its Host release links')
    args = parser.parse_args(argv)
    try:
        result = refresh_broker_consumers(
            source_dir=args.source,
            root_dir=args.root,
            home_dir=args.home,
            lock_timeout=args.lock_timeout,
            release_version=args.release_version,
            host_release_link=args.host_release_link,
            install_root=args.install_root,
        )
    except (ValueError, OSError, json.JSONDecodeError, _RefreshTerminated) as error:
        print(json.dumps({'status': 'failed', 'root': args.root, 'error': str(error)}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
