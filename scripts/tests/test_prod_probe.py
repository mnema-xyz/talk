#!/usr/bin/env python3
"""scripts/prod-probe.sh against a local fake server (plain http: no TLS check)."""
import datetime
import http.server
import json
import os
from pathlib import Path
import subprocess
import threading
import unittest

ROOT = Path(os.environ.get('DRILL_TEST_ROOT', Path(__file__).resolve().parents[2]))
PROBE = ROOT / 'scripts' / 'prod-probe.sh'


def iso(hours_ago):
    t = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=hours_ago)
    return t.strftime('%Y-%m-%dT%H:%M:%SZ')


class Server:
    def __init__(self, health=(200, {'status': 'ok', 'version': '3.3.5'}), page=(200, '<html></html>'),
                 release=(200, {'tag_name': 'v3.3.5', 'published_at': iso(100)})):
        routes = {'/api/health': health, '/': page, '/release': release}
        self.hits = {}
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.hits[self.path] = outer.hits.get(self.path, 0) + 1
                code, body = routes[self.path]
                data = body if isinstance(body, str) else json.dumps(body)
                self.send_response(code)
                self.send_header('Content-Type', 'text/html' if isinstance(body, str) else 'application/json')
                self.end_headers()
                self.wfile.write(data.encode())

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def probe(server, **env):
    full = dict(os.environ, PROBE_RETRY_DELAY='0', PROBE_RELEASE_URL=server.url + '/release', **env)
    return subprocess.run([str(PROBE), server.url], capture_output=True, text=True, env=full, timeout=60)


class ProdProbe(unittest.TestCase):
    def serve(self, **kw):
        s = Server(**kw)
        self.addCleanup(s.close)
        return s

    def test_healthy_server_passes(self):
        res = probe(self.serve())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('running 3.3.5', res.stdout)

    def test_health_failure_is_retried_three_times_then_reported(self):
        s = self.serve(health=(502, {'error': 'bad gateway'}))
        res = probe(s)
        self.assertEqual(res.returncode, 1)
        self.assertEqual(s.hits['/api/health'], 3)
        self.assertIn('/api/health', res.stdout)

    def test_status_not_ok_is_a_failure(self):
        res = probe(self.serve(health=(200, {'status': 'degraded', 'version': '3.3.5'})))
        self.assertEqual(res.returncode, 1)

    def test_missing_web_client_is_a_failure(self):
        res = probe(self.serve(page=(200, 'not a page')))
        self.assertEqual(res.returncode, 1)
        self.assertIn('web client', res.stdout)

    def test_old_version_after_the_grace_period_means_stuck_updater(self):
        s = self.serve(release=(200, {'tag_name': 'v3.4.0', 'published_at': iso(10)}))
        res = probe(s)
        self.assertEqual(res.returncode, 1)
        self.assertIn('self-updater is stuck', res.stdout)

    def test_new_release_inside_the_grace_period_is_fine(self):
        s = self.serve(release=(200, {'tag_name': 'v3.4.0', 'published_at': iso(1)}))
        self.assertEqual(probe(s).returncode, 0)

    def test_unreachable_release_api_skips_only_that_check(self):
        s = self.serve(release=(500, {}))
        res = probe(s)
        self.assertEqual(res.returncode, 0)
        self.assertIn('skipped', res.stderr)

    def test_bad_usage(self):
        res = subprocess.run([str(PROBE), 'talk.example'], capture_output=True, text=True, timeout=10)
        self.assertEqual(res.returncode, 2)


class Schedule(unittest.TestCase):
    """prod-probe.yml asks GitHub off the busy minutes and does not promise 15 minutes."""
    WORKFLOW = (ROOT / '.github' / 'workflows' / 'prod-probe.yml').read_text()

    def test_it_runs_off_the_busy_marks(self):
        import re
        cron = re.search(r'cron: "([^"]+)"', self.WORKFLOW).group(1)
        minutes = {int(m) for m in cron.split()[0].split(',')}
        self.assertTrue(minutes, cron)
        self.assertFalse(minutes & {0, 15, 30, 45}, f'{cron}: :00 is busy (GitHub documentation), the other quarters probably')

    def test_only_the_start_of_the_hour_is_said_to_be_documented_as_busy(self):
        header = ' '.join(self.WORKFLOW[:self.WORKFLOW.index('on:')].replace('\n#', ' ').split())
        self.assertIn("GitHub's documentation names one busy time, the start of every hour", header)
        self.assertIn(':15, :30 and :45, because many schedules say */15; that part is our guess', header)
        self.assertNotIn('GitHub documents the most delay', header)

    def test_the_gate_does_not_say_the_probe_runs_every_15_minutes(self):
        gate = (ROOT / 'scripts' / 'nightly-gate.py').read_text()
        reason = gate[gate.index("'prod-probe.yml':"):gate.index("'release-drill.yml':")]
        self.assertNotIn('15 minutes', reason)
        self.assertIn('whenever GitHub starts it', reason)

    def test_the_workflow_does_not_promise_what_github_does_not_keep(self):
        header = self.WORKFLOW[:self.WORKFLOW.index('on:')]
        self.assertNotRegex(header, r'every 15 minutes a GitHub-hosted runner')
        self.assertIn('does\n# not guarantee the time', header)
        self.assertIn('No run is no news', header)

    def test_the_operations_page_says_the_same(self):
        ops = (ROOT / 'doc' / 'operations.md').read_text()
        section = ops[ops.index('### A probe from outside, with GitHub Actions only'):ops.index('### Example alert rules')]
        self.assertIn('does not guarantee the time', section)
        self.assertIn('no run is no news', section)
        self.assertNotIn('runs [`scripts/prod-probe.sh`](../scripts/prod-probe.sh) every 15 minutes', section)


if __name__ == '__main__':
    unittest.main()
