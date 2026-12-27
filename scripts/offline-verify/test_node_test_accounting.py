"""Exercise actual node:test output through the portable runner's accounting."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('offline_verify', HERE / 'verify.py')
VERIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFY)


class NodeTestAccounting(unittest.TestCase):
    def collect(self, source):
        with tempfile.TemporaryDirectory(prefix='node-accounting-') as directory:
            root = Path(directory)
            case = root / 'case.test.mjs'
            case.write_text(source)
            result = subprocess.run([
                'node', '--test', '--test-concurrency=1',
                '--test-reporter=' + str(HERE / 'node-test-jsonl-reporter.mjs'), str(case),
            ], capture_output=True, text=True, timeout=15, check=False)
            rows = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
            original_root = VERIFY.ROOT
            VERIFY.ROOT = root
            try:
                return result.returncode, VERIFY.node_test_counts(rows, ['case.test.mjs'])
            finally:
                VERIFY.ROOT = original_root

    def test_empty_file_is_not_a_passing_test(self):
        with self.assertRaisesRegex(VERIFY.Failure, 'NODE_TEST_FILES_OR_TESTS_MISSING'):
            self.collect('// no tests\n')

    def test_empty_suite_is_not_a_passing_test(self):
        with self.assertRaisesRegex(VERIFY.Failure, 'NODE_TEST_FILES_OR_TESTS_MISSING'):
            self.collect("import { describe } from 'node:test'; describe('empty', () => {});\n")

    def test_real_case_is_counted(self):
        status, counts = self.collect("import { test } from 'node:test'; test('positive', () => {});\n")
        self.assertEqual(status, 0)
        self.assertEqual(counts, {'case.test.mjs': 1})

    def test_nested_cases_are_counted_without_the_suite(self):
        status, counts = self.collect("import { describe, test } from 'node:test'; describe('group', () => { test('a', () => {}); test('b', () => {}); });\n")
        self.assertEqual(status, 0)
        self.assertEqual(counts, {'case.test.mjs': 2})

    def test_skipped_case_is_refused(self):
        with self.assertRaisesRegex(VERIFY.Failure, 'NODE_TEST_FAILED_SKIPPED_OR_EMPTY'):
            self.collect("import { test } from 'node:test'; test.skip('skipped', () => {});\n")

    def test_failed_case_is_refused(self):
        with self.assertRaisesRegex(VERIFY.Failure, 'NODE_TEST_FAILED_SKIPPED_OR_EMPTY'):
            self.collect("import { test } from 'node:test'; test('failed', () => { throw Error('failure'); });\n")


if __name__ == '__main__':
    unittest.main()
