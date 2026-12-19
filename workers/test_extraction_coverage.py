import copy
import json
import unittest
from unittest.mock import Mock, patch

from agat_worker import CoordinatorClient, LocalModelClient
from model_budget import ContextLimitExceeded, ModelBudget
from test_primary_http_cancellation import lease


def table_hits(profile="csv-values.v1", count=3):
    return [{"marker": f"K{i}", "content": f"Строка {i} — 📐\n  конец {i}  ", "provenance": {
        "projectId": "p", "collectionId": "c", "documentId": "item", "documentName": "requests.csv",
        "documentSha256": "b" * 64, "originalSha256": "c" * 64, "sourceUri": "local://input",
        "chunkId": str(i), "chunkOrdinal": i - 1,
        "extraction": {"profile": profile, "extractionRevision": "revision", "reportSha256": "d" * 64,
                       "decision": None, "reviewSha256": None, "emptyPageCount": None, "omittedPartsCount": 2,
                       "features": [], "fidelity": "not_assessed"},
    }} for i in range(1, count + 1)]


def retrieve(hits, *, metadata=None, raw=False, knowledge=None, **options):
    coordinator = Mock(spec=CoordinatorClient)
    coordinator.knowledge_search.return_value = {"hits": hits, **(metadata or {})}
    client = LocalModelClient("http://unused.invalid/v1", "", coordinator_client=coordinator)
    text = client.retrieve_knowledge({"leaseId": "fixture", "run": {"input": "Question"}, "stage": {},
        "knowledge": {"groups": [{"embeddingModel": "fixture", "collectionIds": ["c"], "topK": len(hits)}],
                      **(knowledge or {})},
        **options}, dry_run=True)
    return text if raw else getattr(text, "with_citations", text)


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

    def test_citation_hint_lists_only_returned_markers_and_keeps_exact_evidence(self):
        for profile in ("csv-values.v1", "xlsx-values.v1"):
            hits = table_hits(profile)
            hint = {"calculation": ["K3", "K2", "K1"], "values": ["K3", "K1"]}
            original = retrieve(hits)
            current = retrieve(hits, metadata={"tableCitations": hint})
            self.assertIn('calculations[0].sourceRefs: ["K3","K2","K1"]', current)
            self.assertIn('claims[].sourceRefs — только из ["K3","K1"]', current)
            self.assertTrue(current.endswith(original))
            self.assertEqual(current.count("Ограничения источника:"), 1)
            protected = {"dataPolicy": {"profile": "sensitive-v1"}}
            self.assertEqual(retrieve(hits, metadata={"tableCitations": hint}, **protected),
                             retrieve(hits, **protected))
            protected_query = {"embeddingProtection": {"models": []}}
            self.assertEqual(retrieve(hits, metadata={"tableCitations": hint}, knowledge=protected_query), original)
            hits[-1]["provenance"]["extraction"]["extractionRevision"] = "other"
            self.assertEqual(retrieve(hits, metadata={"tableCitations": hint}), retrieve(hits))

    def test_only_add_citation_markers_if_the_full_utf8_payload_still_fits(self):
        hits = table_hits()
        hint = {"calculation": ["K1", "K2", "K3"], "values": ["K2", "K3"]}
        context = retrieve(hits, raw=True, metadata={"tableCitations": hint})
        original = retrieve(hits)
        self.assertEqual(str(context), original)
        client = LocalModelClient("http://unused.invalid/v1", "")
        answer = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]}).encode()
        task = lease(text="Проверь 📐")
        output = 100

        def call(window, evidence):
            client.model_budgets["local"] = ModelBudget(window, output)
            with patch("agat_worker.request_model_response", return_value=answer) as send:
                self.assertEqual(client.complete(task, "local", knowledge_context=evidence), "ok")
                send.assert_called_once()
                return send.call_args.args[1]

        def needed(payload):
            return output + 512 + 16 * len(payload["messages"]) + len(json.dumps(payload, ensure_ascii=False).encode())

        plain, full = call(16_384, original), call(16_384, context)
        self.assertNotIn("sourceRefs", plain["messages"][-1]["content"])
        self.assertIn('calculations[0].sourceRefs: ["K1","K2","K3"]', full["messages"][-1]["content"])
        self.assertEqual(call(needed(full), context), full)
        self.assertEqual(call(needed(full) - 1, context), plain)
        self.assertEqual(call(needed(plain), context), plain)
        client.model_budgets["local"] = ModelBudget(needed(plain) - 1, output)
        with patch("agat_worker.request_model_response") as send:
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                client.complete(task, "local", knowledge_context=context)
            send.assert_not_called()

    def test_a_malformed_or_stale_citation_hint_is_ignored_in_full(self):
        hits = table_hits()
        original = retrieve(hits)
        valid = {"calculation": ["K2", "K1"], "values": ["K1"]}
        for malformed in (None, 0, "K1", {}, [], {"calculation": ["K1", "K2"]}, {**valid, "extra": "text"},
                          {**valid, "values": ["K3"]}, {**valid, "calculation": ["K1"]}):
            self.assertEqual(retrieve(hits, metadata={"tableCitations": malformed}), original)
        for key in valid:
            for bad in (None, "K1", [], ["K1", "K1"], ["K1", "K9"], ["K1", "K2\ntext"],
                        [1, 2], ["K1", {}], ["K1", ["K2"]]):
                with self.subTest(key=key, value=bad):
                    self.assertEqual(retrieve(hits, metadata={"tableCitations": {**valid, key: bad}}), original)
        hits[0]["marker"] = "K123456789"
        hint = {"calculation": ["K2", "K123456789"], "values": ["K2"]}
        self.assertEqual(retrieve(hits, metadata={"tableCitations": hint}), retrieve(hits))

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
