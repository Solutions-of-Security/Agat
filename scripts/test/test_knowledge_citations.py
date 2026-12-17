import unittest

from scripts.lib.knowledge_citations import citation_markers


class CitationTest(unittest.TestCase):
    def test_frozen_and_new_syntax(self):
        text = "[K3] [K2, K1] [K4 / K1] [K5] [K2 / K4] [K6 K7]"
        self.assertEqual(citation_markers(text, {}, {}), ["K3", "K5"])
        files = {"apps/coordinator/src/knowledge-attempts.ts": "a" * 64}
        grouped = {"citationSyntax": "grouped.v1"}
        self.assertEqual(citation_markers(text, grouped, files), ["K3", "K2", "K1", "K4", "K5"])
        for record, inputs in [({}, files), (grouped, {}), ({"citationSyntax": "other"}, files)]:
            with self.assertRaises(ValueError):
                citation_markers(text, record, inputs)
