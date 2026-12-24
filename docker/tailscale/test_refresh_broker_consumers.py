import fcntl
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import refresh_broker_consumers as refresh

REAL_TAILSCALE_DIR = Path(__file__).resolve().parent


def _write(path, content, mode=0o700):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding='utf-8')
    path.chmod(mode)


def _populate_source(source_dir, version='v2'):
    shutil.copy2(REAL_TAILSCALE_DIR / 'channel_identity.py', source_dir / 'channel_identity.py')
    shutil.copy2(REAL_TAILSCALE_DIR / 'host_config.py', source_dir / 'host_config.py')
    (source_dir / 'channel_identity.py').chmod(0o700)
    (source_dir / 'host_config.py').chmod(0o700)
    for name in (
        'https_broker.py',
        'launch_agent.py',
        'https-preview.py',
        'uninstall-https-broker.py',
    ):
        _write(source_dir / name, f'# {name} {version}\nVALUE = "{version}"\n', 0o700)
    for name in ('paseo-preview.mjs', 'preview-broker-client.mjs'):
        _write(source_dir / name, f'// {name} {version}\nexport const version = "{version}";\n', 0o700)
    _write(source_dir / 'AGENT-INSTRUCTIONS.md', f'# Instructions {version}\n', 0o644)


class RefreshBrokerConsumersTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.source = self.base / 'release' / 'docker' / 'tailscale'
        self.source.mkdir(parents=True)
        _populate_source(self.source, 'v2')

    def tearDown(self):
        self.tmp.cleanup()

    def _make_native_broker(self):
        root = self.base / 'host' / 'preview-broker'
        root.mkdir(parents=True, mode=0o700)
        home = self.base / 'home'
        home.mkdir(parents=True, mode=0o700)
        _write(
            root / 'host-config.json',
            json.dumps({
                'runtime': 'native',
                'deployment': str(root),
                'daemonHome': str(self.base / 'host' / 'state' / 'paseo'),
                'cliCommand': ['/usr/local/bin/node', '/usr/local/bin/paseo'],
                'tailscale': '/usr/local/bin/tailscale',
            }),
            0o600,
        )
        _write(root / 'https-broker-ledger.json', json.dumps({'version': 1, 'entries': {'a': 1}}), 0o600)
        for name in refresh.NATIVE_FILES:
            _write(root / name, f'# old {name}\n', 0o700)
        _write(home / '.config' / 'paseo-preview' / 'AGENTS.md', '# old instructions\n', 0o644)
        return root, home

    def test_refreshes_native_broker_preserves_config_and_is_idempotent(self):
        root, home = self._make_native_broker()
        config_before = (root / 'host-config.json').read_text()
        ledger_before = (root / 'https-broker-ledger.json').read_text()

        first = refresh.refresh_broker_consumers(
            self.source, root, home_dir=home, release_version='26.12.1402'
        )
        self.assertEqual(first['status'], 'updated')
        self.assertEqual(first['runtime'], 'native')
        self.assertIn('https_broker.py', first['updated'])
        self.assertIn('AGENTS.md', first['updated'])
        self.assertTrue(Path(first['backup']).is_dir())
        marker = json.loads((root / refresh.VERSION_MARKER).read_text())
        self.assertEqual(marker['version'], '26.12.1402')

        self.assertEqual((root / 'https_broker.py').read_text(), (self.source / 'https_broker.py').read_text())
        self.assertEqual(stat.S_IMODE((root / 'https_broker.py').lstat().st_mode), 0o700)
        self.assertEqual(
            (home / '.config' / 'paseo-preview' / 'AGENTS.md').read_text(),
            (self.source / 'AGENT-INSTRUCTIONS.md').read_text(),
        )
        self.assertEqual((root / 'host-config.json').read_text(), config_before)
        self.assertEqual((root / 'https-broker-ledger.json').read_text(), ledger_before)

        backups_before = sorted((root / 'backups').iterdir())
        second = refresh.refresh_broker_consumers(
            self.source, root, home_dir=home, release_version='26.12.1402'
        )
        self.assertEqual(second['status'], 'up-to-date')
        self.assertEqual(second['updated'], [])
        self.assertEqual(sorted((root / 'backups').iterdir()), backups_before)

    def _background_job(self, root, home, script=None):
        jobs = home / 'Library' / 'LaunchAgents'
        jobs.mkdir(parents=True)
        label = refresh.launch_agent.label_for('https-preview-broker', root)
        path = jobs / f'{label}.plist'
        path.write_bytes(plistlib.dumps({
            'Label': label,
            'ProgramArguments': ['/usr/bin/python3', '-I', str(script or root / 'https_broker.py')],
            'StartInterval': 10,
            'ProcessType': 'Background',
            'LowPriorityIO': True,
        }))
        return path

    def test_reloads_the_brokers_own_background_job_at_normal_priority(self):
        for name, refused_loads, script, outcome in (
            ('loads', 0, None, 'normal'),
            ('launchd is still clearing the old job', 2, None, 'normal'),
            ('never loads', 5, None, 'restored'),
            ('another installation owns the job', 0, '/elsewhere/https_broker.py', 'untouched'),
        ):
            with self.subTest(name):
                shutil.rmtree(self.base / 'host', ignore_errors=True)
                shutil.rmtree(self.base / 'home', ignore_errors=True)
                root, home = self._make_native_broker()
                path = self._background_job(root, home, script)
                before = plistlib.loads(path.read_bytes())
                loads = []

                def launchctl(args, **_options):
                    if args[1] == 'bootstrap':
                        loads.append(plistlib.loads(Path(args[-1]).read_bytes()))
                        if len(loads) <= refused_loads:
                            raise subprocess.CalledProcessError(5, args)
                    return subprocess.CompletedProcess(args, 0)

                with mock.patch.object(refresh._reload_job, '__defaults__', (launchctl, lambda _seconds: None)):
                    if outcome == 'restored':
                        with self.assertRaisesRegex(ValueError, 'previous one is loaded again'):
                            refresh.refresh_broker_consumers(self.source, root, home_dir=home)
                        self.assertEqual((root / 'https_broker.py').read_text(), '# old https_broker.py\n')
                    else:
                        result = refresh.refresh_broker_consumers(self.source, root, home_dir=home)
                        self.assertEqual(result['status'], 'updated')
                        self.assertEqual('launch agent' in result['updated'], outcome == 'normal')
                        again = refresh.refresh_broker_consumers(self.source, root, home_dir=home)
                        self.assertEqual(again['status'], 'up-to-date')
                after = plistlib.loads(path.read_bytes())
                if outcome == 'normal':
                    self.assertEqual(after, {
                        key: value for key, value in before.items()
                        if key not in ('ProcessType', 'LowPriorityIO')
                    })
                else:
                    self.assertEqual(after, before)

    def test_refuses_downgrade_when_installed_broker_is_from_newer_release(self):
        root, home = self._make_native_broker()
        _write(root / refresh.VERSION_MARKER, json.dumps({'version': '26.12.1405'}), 0o600)
        original = (root / 'https_broker.py').read_text()

        result = refresh.refresh_broker_consumers(
            self.source, root, home_dir=home, release_version='26.12.1401'
        )
        self.assertEqual(result['status'], 'skipped-newer-installed')
        self.assertEqual((root / 'https_broker.py').read_text(), original)

    def test_skips_non_native_broker_without_modifying_files(self):
        root = self.base / 'legacy-container-broker'
        root.mkdir(parents=True, mode=0o700)
        _write(root / 'host-config.json', json.dumps({'container': 'paseo', 'deployment': str(root)}), 0o600)
        _write(root / 'https_broker.py', '# old container broker\n', 0o700)

        result = refresh.refresh_broker_consumers(self.source, root)
        self.assertEqual(result['status'], 'skipped-non-native')
        self.assertEqual((root / 'https_broker.py').read_text(), '# old container broker\n')

    def test_skips_only_agents_md_when_dot_config_is_symlinked(self):
        root, home = self._make_native_broker()
        real_dotfiles = self.base / 'dotfiles-config'
        _write(real_dotfiles / 'paseo-preview' / 'AGENTS.md', '# managed by dotfiles\n', 0o644)
        shutil.rmtree(home / '.config')
        (home / '.config').symlink_to(real_dotfiles)

        result = refresh.refresh_broker_consumers(self.source, root, home_dir=home)
        self.assertEqual(result['status'], 'updated')
        self.assertIn('https_broker.py', result['updated'])
        self.assertNotIn('AGENTS.md', result['updated'])
        self.assertEqual(result.get('skipped'), ['AGENTS.md'])
        self.assertEqual(
            (real_dotfiles / 'paseo-preview' / 'AGENTS.md').read_text(),
            '# managed by dotfiles\n',
        )

    def test_rejects_broken_python_source_before_touching_disk(self):
        root, home = self._make_native_broker()
        original = (root / 'https_broker.py').read_text()
        _write(self.source / 'https_broker.py', 'def broken(:\n', 0o700)

        with self.assertRaisesRegex(ValueError, 'syntax check'):
            refresh.refresh_broker_consumers(self.source, root, home_dir=home)
        self.assertEqual((root / 'https_broker.py').read_text(), original)

    def test_rejects_when_candidate_host_config_load_rejects_installed_config(self):
        root, home = self._make_native_broker()
        original = (root / 'https_broker.py').read_text()
        _write(
            self.source / 'host_config.py',
            'def load(path=None, protected=False):\n    raise ValueError("incompatible schema")\n',
            0o700,
        )

        with self.assertRaisesRegex(ValueError, 'Candidate host_config.load rejected'):
            refresh.refresh_broker_consumers(self.source, root, home_dir=home)
        self.assertEqual((root / 'https_broker.py').read_text(), original)

    def test_refuses_symlinked_backups_directory(self):
        root, home = self._make_native_broker()
        outside = self.base / 'outside-backups'
        outside.mkdir(mode=0o700)
        (root / 'backups').symlink_to(outside)

        with self.assertRaisesRegex(ValueError, 'Unsafe backups directory'):
            refresh.refresh_broker_consumers(self.source, root, home_dir=home)

    def test_tightens_group_writable_backups_directory_owned_by_user(self):
        root, home = self._make_native_broker()
        backups = root / 'backups'
        backups.mkdir(mode=0o775)
        os.chmod(backups, 0o775)

        result = refresh.refresh_broker_consumers(self.source, root, home_dir=home)
        self.assertEqual(result['status'], 'updated')
        self.assertEqual(stat.S_IMODE(backups.lstat().st_mode), 0o700)

    def test_rolls_back_version_marker_when_post_check_fails(self):
        root, home = self._make_native_broker()
        _write(root / refresh.VERSION_MARKER, json.dumps({'version': '26.12.1400'}), 0o600)
        originals = {name: (root / name).read_text() for name in refresh.NATIVE_FILES}

        real_acquire = refresh._acquire_broker_lock
        check_calls = {'count': 0}

        def failing_post_check_acquire(r, t):
            ctx, check = real_acquire(r, t)

            def wrapped_check():
                check_calls['count'] += 1
                if check_calls['count'] >= 2:
                    raise ValueError('simulated post-check failure')
                return check()

            return ctx, wrapped_check

        with mock.patch.object(refresh, '_acquire_broker_lock', side_effect=failing_post_check_acquire):
            with self.assertRaisesRegex(ValueError, 'rolled back, backup at'):
                refresh.refresh_broker_consumers(
                    self.source, root, home_dir=home, release_version='26.12.1405'
                )

        for name, expected in originals.items():
            self.assertEqual((root / name).read_text(), expected)
        restored_marker = json.loads((root / refresh.VERSION_MARKER).read_text())
        self.assertEqual(restored_marker['version'], '26.12.1400')

    def _make_broker_on_abandoned_link(self):
        """A broker whose daemon CLI still runs through a Host link the installation left."""
        root, home = self._make_native_broker()
        install = self.base / 'host'
        cli = Path('packages') / 'cli' / 'bin' / 'paseo'
        _write(self.base / 'release' / cli, '#!/bin/sh\n')
        link = install / 'releases' / 'host-current'
        link.parent.mkdir(parents=True)
        link.symlink_to(self.base / 'release')
        (install / 'current').symlink_to(self.base / 'release')
        channel = home / 'channel'
        for name in refresh.channel_identity.NAMES:
            (channel / name).mkdir(parents=True, exist_ok=True, mode=0o700)
        previous = ['/usr/local/bin/node', str(install / 'current' / cli)]
        config = dict(
            json.loads((root / 'host-config.json').read_text()),
            cliCommand=previous,
            channel=str(channel),
            channelIdentities={name: [os.stat(channel / name).st_dev, os.stat(channel / name).st_ino]
                               for name in refresh.channel_identity.NAMES},
        )
        _write(root / 'host-config.json', json.dumps(config), 0o600)
        _write(channel / 'installed.json',
               json.dumps({'version': 1, 'deployment': str(root), 'cliCommand': previous}), 0o600)
        current = ['/usr/local/bin/node', str(link / cli)]
        return root, home, {'host_release_link': str(link), 'install_root': str(install)}, config, current

    def test_repoints_abandoned_cli_link_and_copies_the_ledger_first(self):
        root, home, links, config, current = self._make_broker_on_abandoned_link()
        ledger = (root / 'https-broker-ledger.json').read_text()

        result = refresh.refresh_broker_consumers(self.source, root, home_dir=home, **links)

        self.assertEqual(result['status'], 'updated')
        self.assertEqual(result['cliCommand'], {'from': config['cliCommand'], 'to': current})
        written = json.loads((root / 'host-config.json').read_text())
        self.assertEqual(written, dict(config, cliCommand=current))
        self.assertEqual(json.loads((home / 'channel' / 'installed.json').read_text())['cliCommand'], current)
        # The broker's own startup checks accept what was written.
        refresh.channel_identity.verify_fence(written)
        refresh.channel_identity.verify_channel(written)
        self.assertEqual((root / 'https-broker-ledger.json').read_text(), ledger)
        self.assertEqual(Path(result['ledgerBackup']).parent, Path(result['backup']))
        self.assertEqual(Path(result['ledgerBackup']).read_text(), ledger)

    def test_fenced_broker_keeps_its_configuration_and_still_passes_its_fence(self):
        root, home, links, config, current = self._make_broker_on_abandoned_link()
        # As broker_rebind.py leaves it: a commit and a fence that bind this file's bytes.
        raw = (root / 'host-config.json').read_bytes()
        config_path = str(root / 'host-config.json')
        commit = json.dumps({'version': 1, 'configs': {config_path: refresh._sha256(raw)}}).encode()
        _write(self.base / 'job' / 'commit.json', commit.decode(), 0o600)
        _write(root / refresh.channel_identity.FENCE, json.dumps({
            'version': 1, 'commitPath': str(self.base / 'job' / 'commit.json'),
            'commitSha256': refresh._sha256(commit), 'configPath': config_path,
            'configSha256': refresh._sha256(raw),
        }), 0o600)
        refresh.channel_identity.verify_fence(config)

        result = refresh.refresh_broker_consumers(self.source, root, home_dir=home, **links)

        self.assertEqual(result['status'], 'updated')
        self.assertNotIn('cliCommand', result)
        self.assertEqual(result['cliCommandHeld'],
                         {'from': config['cliCommand'], 'to': current, 'reason': 'fenced'})
        self.assertEqual((root / 'host-config.json').read_bytes(), raw)
        self.assertEqual(json.loads((home / 'channel' / 'installed.json').read_text())['cliCommand'],
                         config['cliCommand'])
        refresh.channel_identity.verify_fence(json.loads(raw))

    def test_rolls_back_a_repoint_the_broker_would_refuse(self):
        root, home, links, config, _ = self._make_broker_on_abandoned_link()
        before = {path: path.read_bytes() for path in
                  [root / 'host-config.json', home / 'channel' / 'installed.json', root / 'https_broker.py']}
        # Passes on the installed configuration, refuses the rewritten one.
        verdicts = iter([None, None, ValueError('Broker committed selection changed')])

        def startup(_path):
            verdict = next(verdicts)
            if verdict is not None:
                raise verdict

        with mock.patch.object(refresh, '_verify_broker_startup', side_effect=startup):
            with self.assertRaisesRegex(ValueError, 'rolled back, backup at .*would refuse its repointed'):
                refresh.refresh_broker_consumers(self.source, root, home_dir=home, **links)

        for path, content in before.items():
            self.assertEqual(path.read_bytes(), content)

    def test_respects_broker_lock_contention(self):
        root, home = self._make_native_broker()
        lock_file = root / 'https-broker.lock'
        lock_file.touch(mode=0o600)
        fd = os.open(lock_file, os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(ValueError, 'lock busy'):
                refresh.refresh_broker_consumers(self.source, root, home_dir=home, lock_timeout=0.3)
        finally:
            os.close(fd)

    def test_rolls_back_all_files_when_midway_write_fails(self):
        root, home = self._make_native_broker()
        originals = {name: (root / name).read_text() for name in refresh.NATIVE_FILES}
        real_atomic_write = refresh._atomic_write
        calls = {'count': 0}

        def flaky_write(dest, data, mode):
            calls['count'] += 1
            if calls['count'] == 4:
                raise OSError('simulated disk full')
            return real_atomic_write(dest, data, mode)

        with mock.patch.object(refresh, '_atomic_write', side_effect=flaky_write):
            with self.assertRaisesRegex(ValueError, 'rolled back, backup at'):
                refresh.refresh_broker_consumers(self.source, root, home_dir=home)

        for name, expected in originals.items():
            self.assertEqual((root / name).read_text(), expected)

    def test_reports_rollback_incomplete_when_persistent_enospc_breaks_rollback(self):
        root, home = self._make_native_broker()
        real_atomic_write = refresh._atomic_write
        calls = {'count': 0}

        def persistent_enospc(dest, data, mode):
            calls['count'] += 1
            if calls['count'] >= 4:
                raise OSError('No space left on device')
            return real_atomic_write(dest, data, mode)

        with mock.patch.object(refresh, '_atomic_write', side_effect=persistent_enospc):
            with self.assertRaisesRegex(ValueError, 'rollback incomplete, backup at'):
                refresh.refresh_broker_consumers(self.source, root, home_dir=home)

        # All target files were backed up in phase 1 before any replacement ran.
        backup_dirs = list((root / 'backups').iterdir())
        self.assertEqual(len(backup_dirs), 1)
        self.assertGreaterEqual(len(list(backup_dirs[0].iterdir())), len(refresh.NATIVE_FILES))

    def test_rolls_back_all_files_on_base_exception_interrupt(self):
        root, home = self._make_native_broker()
        originals = {name: (root / name).read_text() for name in refresh.NATIVE_FILES}
        real_atomic_write = refresh._atomic_write
        calls = {'count': 0}

        def interrupted_write(dest, data, mode):
            calls['count'] += 1
            if calls['count'] == 4:
                raise KeyboardInterrupt()
            return real_atomic_write(dest, data, mode)

        with mock.patch.object(refresh, '_atomic_write', side_effect=interrupted_write):
            with self.assertRaises(KeyboardInterrupt):
                refresh.refresh_broker_consumers(self.source, root, home_dir=home)

        for name, expected in originals.items():
            self.assertEqual((root / name).read_text(), expected)

    def test_refuses_symlink_target_file(self):
        root, home = self._make_native_broker()
        decoy = self.base / 'decoy.py'
        _write(decoy, '# decoy\n', 0o600)
        (root / 'https_broker.py').unlink()
        (root / 'https_broker.py').symlink_to(decoy)

        with self.assertRaisesRegex(ValueError, 'non-regular'):
            refresh.refresh_broker_consumers(self.source, root, home_dir=home)
        self.assertEqual(decoy.read_text(), '# decoy\n')

    def test_isolated_cli_invocation_works(self):
        root, home = self._make_native_broker()
        script = Path(__file__).resolve().parent / 'refresh_broker_consumers.py'
        completed = subprocess.run(
            [
                sys.executable,
                '-I',
                '-B',
                str(script),
                '--source',
                str(self.source),
                '--root',
                str(root),
                '--home',
                str(home),
                '--release-version',
                '26.12.1402',
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        payload = json.loads(completed.stdout)
        self.assertEqual(payload['status'], 'updated')


if __name__ == '__main__':
    unittest.main()
