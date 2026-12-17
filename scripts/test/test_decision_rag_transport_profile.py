"""Reject ambiguous transport labels in independently verified RAG evidence."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('rag_transport_verifier', ROOT / 'scripts/verify-decision-rag-workflow.py')
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


class RagTransportProfileTests(unittest.TestCase):
    def profile(self, mode='isolated'):
        return {'embeddingTransport': mode, 'files': {
            'workers/embedding_http.py': 'a' * 64, 'workers/embedding_transport.py': 'b' * 64}}

    def test_verified_recorder_adapter_and_worker_must_agree_on_reserve(self):
        current = {name: (ROOT / name).read_bytes() for name in verifier.BUDGET_MARKERS}
        legacy = {name: b'legacy' for name in current}
        self.assertFalse(verifier.worker_budget_profile(legacy, legacy, {}))
        files = {**current, 'workers/model_budget.py': b'present'}
        self.assertTrue(verifier.worker_budget_profile(files, current, current))
        with self.assertRaisesRegex(ValueError, 'Launcher missing'):
            verifier.worker_budget_profile(files, current, {})
        with self.assertRaisesRegex(ValueError, 'disagree'):
            verifier.worker_budget_profile(files, current, legacy)
        for name in current:
            for files, values in ((legacy, {**legacy, name: current[name]}),
                                  ({'workers/model_budget.py': b'present'}, {**current, name: legacy[name]}),
                                  (legacy, {key: value for key, value in legacy.items() if key != name})):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    verifier.worker_budget_profile(files, values, {'scripts/benchmark-decision-workflow.ts': files.get('scripts/benchmark-decision-workflow.ts')})

    def test_rag_budget_and_primary_usage_are_exact_at_each_boundary(self):
        from scripts.lib.rag_primary_limits import GENERATION
        call = {'inputTokens': 7808, 'outputTokens': 384}
        verifier.verify_usage(call, GENERATION, budgeted=False)
        with self.assertRaises(ValueError):
            verifier.verify_usage(call, GENERATION, budgeted=True)
        current = {**call, 'maxTokens': 384}
        verifier.verify_usage(current, GENERATION, budgeted=True)
        with self.assertRaises(ValueError):
            verifier.verify_usage(current, GENERATION, budgeted=False)
        for key in ('inputTokens', 'outputTokens', 'maxTokens'):
            for value in (0, True, float(current[key]), current[key]+1, None):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    verifier.verify_usage({**current, key: value}, GENERATION, budgeted=True)
        with self.assertRaises(ValueError):
            verifier.verify_usage(current, {**GENERATION, 'options': {**GENERATION['options'], 'num_ctx': 9000}}, budgeted=True)

    def test_snapshot_uses_one_verified_utf8_payload(self):
        digest = verifier.sha('Проба')
        for name in ('source', 'content'):
            self.assertEqual(verifier.snapshot_bytes({name: 'Проба'}, digest), 'Проба'.encode())
        for record in ({}, {'source': 'Проба', 'content': 'Проба'}, {'content': 3}, {'source': 'Подмена'}):
            with self.assertRaises(ValueError):
                verifier.snapshot_bytes(record, digest)

    def test_old_evidence_remains_explicitly_unspecified(self):
        self.assertEqual(verifier.transport_profile({}, {}), 'legacy_unspecified')

    def test_matching_isolated_and_session_profiles(self):
        for mode in ('isolated', 'session'):
            self.assertEqual(verifier.transport_profile(self.profile(mode), {'embeddingTransport': mode}), mode)

    def test_one_sided_or_different_transport_is_rejected(self):
        for plan, launcher in ((self.profile(), {}), ({}, {'embeddingTransport': 'isolated'}),
                               (self.profile(), {'embeddingTransport': 'session'})):
            with self.subTest(plan=plan, launcher=launcher), self.assertRaisesRegex(ValueError, 'profile mismatch'):
                verifier.transport_profile(plan, launcher)

    def test_invalid_matching_values_are_not_a_valid_profile(self):
        for mode in (None, '', 'default', 'ISOLATED', 0, True, [], {}):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, 'profile mismatch'):
                verifier.transport_profile(self.profile(mode), {'embeddingTransport': mode})

    def test_both_http_helpers_must_be_frozen(self):
        for name in self.profile()['files']:
            for value in (None, '', 'b' * 63, 'Z' * 64, 42):
                plan = self.profile()
                if value is None:
                    del plan['files'][name]
                else:
                    plan['files'][name] = value
                with self.subTest(name=name, value=value), self.assertRaisesRegex(ValueError, 'source digest'):
                    verifier.transport_profile(plan, {'embeddingTransport': 'isolated'})


if __name__ == '__main__':
    unittest.main()
