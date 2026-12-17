import copy
import unittest
from unittest.mock import Mock

from agat_worker import CoordinatorClient, LocalModelClient
from model_budget import ContextLimitExceeded


def table_hits(profile="csv-values.v1", count=3):
    return [{"marker": f"K{i}", "content": f"Строка {i} — 📐\n  конец {i}  ", "provenance": {
        "projectId": "p", "collectionId": "c", "documentId": "item", "documentName": "requests.csv",
        "documentSha256": "b" * 64, "originalSha256": "c" * 64, "sourceUri": "local://input",
        "chunkId": str(i), "chunkOrdinal": i - 1,
        "extraction": {"profile": profile, "extractionRevision": "revision", "reportSha256": "d" * 64,
                       "decision": None, "reviewSha256": None, "emptyPageCount": None, "omittedPartsCount": 2,
                       "features": [], "fidelity": "not_assessed"},
    }} for i in range(1, count + 1)]


def retrieve(hits, **options):
    coordinator = Mock(spec=CoordinatorClient)
    coordinator.knowledge_search.return_value = {"hits": hits}
    client = LocalModelClient("http://unused.invalid/v1", "", coordinator_client=coordinator)
    return client.retrieve_knowledge({"leaseId": "fixture", "run": {"input": "Question"}, "stage": {},
        "knowledge": {"groups": [{"embeddingModel": "fixture", "collectionIds": ["c"], "topK": len(hits)}]},
        **options}, dry_run=True)


class ExtractionCoverageTests(unittest.TestCase):
    def test_extraction_limits_reach_the_model_context_without_operator_reason(self):
        coordinator = Mock(spec=CoordinatorClient)
        coordinator.knowledge_search.return_value = {"hits": [{"marker": "K1", "content": "Known facts only", "provenance": {
            "documentName": "Source.pdf", "extraction": {"emptyPageCount": 2, "omittedPartsCount": None, "fidelity": "not_assessed"}}}]}
        client = LocalModelClient("http://unused.invalid/v1", "", coordinator_client=coordinator)
        result = client.retrieve_knowledge({"leaseId": "fixture", "run": {"input": "Question"}, "stage": {}, "knowledge": {
            "groups": [{"embeddingModel": "fixture", "collectionIds": ["collection"], "topK": 1}], "memory": []}}, dry_run=True)
        self.assertIn("[K1]", result)
        self.assertIn("Known facts only", result)
        self.assertIn("Страниц без текста: 2", result)
        self.assertIn("не оценивалось", result)
        self.assertIn("визуальная полнота не подтверждена", result)

    def test_table_notice_preserves_all_headings_text_and_order(self):
        for profile in ("csv-values.v1", "xlsx-values.v1"):
            with self.subTest(profile=profile):
                hits = table_hits(profile)
                original = copy.deepcopy(hits)
                result = retrieve(hits)
                self.assertEqual(hits, original)
                self.assertIn("Все фрагменты взяты из одного файла.", result)
                self.assertEqual(result.count("Ограничения источника:"), 1)
                self.assertIn("визуальная полнота не подтверждена", result)
                self.assertIn("Страниц без текста: не оценивалось", result)
                self.assertIn("дополнительных текстовых частей вне извлечения: 2.", result)
                self.assertIn("Не делай выводов о пропущенных страницах", result)
                expected = "\n\n".join(f"[{hit['marker']}] requests.csv · local://input\n{hit['content']}" for hit in hits)
                self.assertTrue(result.endswith("\n\n" + expected))

    def test_notices_stay_separate_without_one_known_table_revision(self):
        for field in ("projectId", "collectionId", "documentId", "documentName", "documentSha256",
                      "originalSha256", "sourceUri", "extractionRevision", "reportSha256", "features",
                      "profile", "emptyPageCount", "omittedPartsCount", "reviewSha256", "decision"):
            with self.subTest(field=field):
                hits = table_hits()
                last = hits[-1]["provenance"]
                target = last if field in last else last["extraction"]
                target[field] = "different"
                self.assertEqual(retrieve(hits).count("Ограничения источника:"), 3)
        for field in ("originalSha256", "documentId", "extractionRevision", "reportSha256"):
            with self.subTest(missing=field):
                hits = table_hits()
                for hit in hits:
                    p = hit["provenance"]
                    del (p if field in p else p["extraction"])[field]
                self.assertEqual(retrieve(hits).count("Ограничения источника:"), 3)
        self.assertEqual(retrieve(table_hits("pdf-text-layer.v1")).count("Ограничения источника:"), 3)
        self.assertEqual(retrieve(table_hits(), dataPolicy={"profile": "sensitive-v1"}).count("Ограничения источника:"), 3)
        self.assertNotIn("Все фрагменты", retrieve(table_hits(count=1)))

    def test_grouping_cannot_bypass_the_exact_original_evidence_limit(self):
        protected = {"dataPolicy": {"profile": "sensitive-v1"}}
        prefix = "Локальная база знаний:\n\n"
        for profile in ("csv-values.v1", "xlsx-values.v1"):
            with self.subTest(profile=profile):
                hits = table_hits(profile, count=7)
                for hit in hits:
                    hit["content"] = "x" * 6800
                remaining = 50_000 - len(retrieve(hits, **protected).removeprefix(prefix))
                self.assertTrue(0 < remaining <= 1200)
                hits[-1]["content"] += "я" * remaining
                original = retrieve(hits, **protected).removeprefix(prefix)
                self.assertEqual(len(original), 50_000)
                self.assertEqual(original.count("Ограничения источника:"), 7)
                self.assertEqual(retrieve(hits).count("Ограничения источника:"), 1)
                hits[-1]["content"] += "x"
                for options in ({}, protected):
                    with self.assertRaisesRegex(ContextLimitExceeded, "retrieval_hits"):
                        retrieve(hits, **options)

    def test_grouping_cannot_bypass_hit_or_marker_validation(self):
        for malformed in (None, 1, {"marker": "K2", "content": "text"}, {"provenance": []}):
            with self.assertRaisesRegex(RuntimeError, "malformed knowledge hit|invalid knowledge evidence"):
                retrieve([table_hits()[0], malformed])
        hits = table_hits()
        hits[1]["marker"] = hits[0]["marker"]
        with self.assertRaisesRegex(RuntimeError, "invalid knowledge evidence"):
            retrieve(hits)


if __name__ == "__main__":
    unittest.main()
