#!/usr/bin/env python3
"""Version selection and the bounded registry retry of the release drills.

Sources scripts/drill-common.sh and runs its functions; docker is a fake on
PATH, so no daemon, registry or network is used.
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(os.environ.get('DRILL_TEST_ROOT', Path(__file__).resolve().parents[2]))
COMMON = ROOT / 'scripts' / 'drill-common.sh'

# Pulls fail the first FAILS times with a transient error (or always with the
# message in MODE), then succeed. The call count lives in a file.
FAKE_DOCKER = r'''#!/usr/bin/env python3
import os, sys
counter = os.environ['PULL_COUNTER']
n = int(open(counter).read() or 0) + 1 if os.path.exists(counter) else 1
open(counter, 'w').write(str(n))
mode = os.environ.get('PULL_MODE', 'ok')
if mode == 'missing':
    print('Error response from daemon: manifest unknown', file=sys.stderr); sys.exit(1)
if mode == 'down' or (mode == 'flaky' and n <= int(os.environ.get('PULL_FAILS', '2'))):
    print('Error response from daemon: Get "https://registry/v2/": 503 Service Unavailable', file=sys.stderr); sys.exit(1)
'''


def run_shell(snippet, env=None, path_extra=None):
    full = dict(os.environ)
    full.update(env or {})
    if path_extra:
        full['PATH'] = f'{path_extra}:{full["PATH"]}'
    return subprocess.run(['bash', '-c', f'set -uo pipefail; source "{COMMON}"; {snippet}'],
                          capture_output=True, text=True, env=full, timeout=60)


class ResolveVersions(unittest.TestCase):
    def resolve(self, value):
        return run_shell(f'drill_resolve_versions "{value}"')

    def test_default_matrix_is_the_supported_sources(self):
        r = self.resolve('')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.split(), ['0.8.16', '0.9.0', '1.0.0', '1.1.0', '2.0.0', '2.9.12', '2.9.19', '3.0.13', '3.2.1', '3.3.5'])

    def test_commas_spaces_prefix_and_duplicates(self):
        r = self.resolve('v0.9.0, 0.8.16 0.9.0')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.split(), ['0.9.0', '0.8.16'])

    def test_malformed_entries_fail_loudly(self):
        for bad in ('latest', '0.9', '0.9.0-rc1', '1.0.x', '0.8.16 oops'):
            with self.subTest(bad=bad):
                r = self.resolve(bad)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn('FROM_VERSIONS', r.stderr)

    def test_versions_older_than_the_seed_supports_are_refused(self):
        r = self.resolve('0.7.25')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('older than 0.8.0', r.stderr)

    def test_version_ge_compares_numerically(self):
        for a, b, want in (('0.9.0', '0.9.0', 0), ('0.10.0', '0.9.0', 0), ('0.8.16', '0.9.0', 1),
                           ('0.8.16', '0.8.2', 0), ('1.0.0', '0.9.0', 0)):
            with self.subTest(a=a, b=b):
                self.assertEqual(run_shell(f'drill_version_ge {a} {b}').returncode, want)


class PullRetry(unittest.TestCase):
    def pull(self, mode, attempts='3', fails='2'):
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / 'docker'
            fake.write_text(FAKE_DOCKER)
            fake.chmod(0o755)
            counter = Path(tmp) / 'count'
            r = run_shell('drill_pull_image ghcr.io/example/app:0.9.0',
                          env={'PULL_MODE': mode, 'PULL_COUNTER': str(counter), 'PULL_FAILS': fails,
                               'DRILL_PULL_ATTEMPTS': attempts, 'DRILL_PULL_DELAY': '0'},
                          path_extra=tmp)
            calls = int(counter.read_text()) if counter.exists() else 0
            return r, calls

    def test_transient_failures_are_retried(self):
        r, calls = self.pull('flaky', attempts='3', fails='2')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(calls, 3)

    def test_outage_fails_after_the_bound_with_a_clear_message(self):
        r, calls = self.pull('down', attempts='3')
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(calls, 3)
        self.assertIn('registry unavailable', r.stderr)
        self.assertIn('not skipped', r.stderr)

    def test_missing_tag_fails_at_once_without_retries(self):
        r, calls = self.pull('missing', attempts='5')
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(calls, 1)
        self.assertIn('does not exist', r.stderr)


# A machine that has the images in PRESENT; the first pull of every other one
# is cut off by the registry. Every call is written down.
FAKE_DOCKER_WITH_IMAGES = r'''#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
calls = os.environ['DOCKER_CALLS']
before = open(calls).read().splitlines() if os.path.exists(calls) else []
open(calls, 'a').write(' '.join(args) + '\n')
if args == ['compose', 'config', '--images']:
    print(os.environ['SERVICES'])
elif args[:2] == ['image', 'inspect']:
    sys.exit(args[2] not in os.environ['PRESENT'].split())
elif args[0] == 'pull' and ' '.join(args) not in before:
    print('failed to authorize: Post "https://auth.docker.io/token": connection reset by peer', file=sys.stderr)
    sys.exit(1)
'''


class NeededImages(unittest.TestCase):
    APP, DB, STORE = 'mnema-talk:ci', 'postgres:18-alpine@sha256:' + 'a' * 64, 'chrislusf/seaweedfs:4.58@sha256:' + 'b' * 64
    CHECK_DB, TOOLS = 'postgres:18-alpine@sha256:' + 'c' * 64, 'alpine:3.24.4@sha256:' + 'd' * 64

    def pulls(self, script, attempts='2'):
        with tempfile.TemporaryDirectory() as tmp:
            fake, calls, helper = Path(tmp) / 'docker', Path(tmp) / 'calls', Path(tmp) / 'restore.sh'
            fake.write_text(FAKE_DOCKER_WITH_IMAGES)
            fake.chmod(0o755)
            helper.write_text(script)
            r = run_shell(f'drill_pull_needed_images "{helper}"', path_extra=tmp,
                          env={'DOCKER_CALLS': str(calls), 'SERVICES': '\n'.join((self.APP, self.DB, self.STORE)), 'PRESENT': self.APP,
                               'DRILL_PULL_ATTEMPTS': attempts, 'DRILL_PULL_DELAY': '0'})
            return r, [c.split()[-1] for c in calls.read_text().splitlines() if c.startswith('pull ')]

    def test_every_missing_image_survives_a_connection_reset(self):
        r, pulled = self.pulls(f'alpine={self.TOOLS}\nx=$(docker run --rm -d -e A=b {self.CHECK_DB})\n')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(pulled), sorted([self.DB, self.STORE, self.CHECK_DB, self.TOOLS] * 2))

    def test_an_outage_still_fails(self):
        r, _ = self.pulls(f'alpine={self.TOOLS}\n', attempts='1')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('registry unavailable', r.stderr)

    def test_a_script_without_a_pinned_image_is_an_error(self):
        r, _ = self.pulls('echo nothing pinned\n')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('no image pinned by digest', r.stderr)


class HealthFeatures(unittest.TestCase):
    def test_reports_ok_when_all_features_present(self):
        json_str = '{"features": ["blocks", "dm", "saved"]}'
        r = run_shell(f'drill_health_features_ok \'{json_str}\' dm blocks')
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_fails_when_feature_missing(self):
        json_str = '{"features": ["blocks"]}'
        r = run_shell(f'drill_health_features_ok \'{json_str}\' dm blocks')
        self.assertNotEqual(r.returncode, 0)

    def test_fails_on_empty_or_missing_features(self):
        for bad in ('{}', '{"features": []}', '', '{"features": null}'):
            with self.subTest(bad=bad):
                r = run_shell(f'drill_health_features_ok \'{bad}\' dm')
                self.assertNotEqual(r.returncode, 0)


class ImageFor(unittest.TestCase):
    def image(self, version, env=None):
        r = run_shell(f'drill_image_for {version}', env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_releases_before_the_move_come_from_the_legacy_path(self):
        for v in ('0.8.16', '2.9.19', '3.0.13'):
            self.assertEqual(self.image(v), 'ghcr.io/msch128/mnema-talk', v)

    def test_releases_since_the_move_come_from_the_org_path(self):
        for v in ('3.2.1', '3.3.5', '4.0.0'):
            self.assertEqual(self.image(v), 'ghcr.io/mnema-xyz/mnema-talk', v)

    def test_registry_override_wins(self):
        self.assertEqual(self.image('3.3.5', {'REGISTRY_IMAGE': 'localhost:5000/talk'}), 'localhost:5000/talk')


if __name__ == '__main__':
    unittest.main()
