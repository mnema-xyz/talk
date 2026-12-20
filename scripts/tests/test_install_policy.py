#!/usr/bin/env python3
"""CI and e2e installs of npm dependencies run no lifecycle scripts (R11-16)."""
import os
from pathlib import Path
import re
import unittest

ROOT = Path(os.environ.get('DRILL_TEST_ROOT', Path(__file__).resolve().parents[2]))
FILES = [*sorted((ROOT / '.github' / 'workflows').glob('*.yml')), ROOT / 'Makefile',
         *sorted((ROOT / 'e2e').glob('*.sh')), *sorted((ROOT / 'scripts').glob('**/*.sh'))]


class InstallPolicy(unittest.TestCase):
    def test_every_npm_ci_ignores_scripts(self):
        bad = []
        for f in FILES:
            for n, line in enumerate(f.read_text().splitlines(), 1):
                code = line.split('#', 1)[0]
                if re.search(r'\bnpm ci\b', code) and '--ignore-scripts' not in code:
                    bad.append(f'{f.relative_to(ROOT)}:{n}: {line.strip()}')
        self.assertEqual(bad, [], 'npm ci without --ignore-scripts')


if __name__ == '__main__':
    unittest.main()
