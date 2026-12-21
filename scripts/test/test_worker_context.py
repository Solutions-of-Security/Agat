"""The comparison may change representation but never drop a source or instruction."""

import copy
import hashlib
import json
import random
import unittest

from scripts.lib.worker_context import MAX_ITEMS, VERSION, represent, restore
from workers.model_budget import ContextLimitExceeded, MAX_CONTEXT_WINDOW, ModelBudget


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def example():
    value = "Показатель за март 🍎\nстрока с \"кавычками\" и ссылкой K2 " * 15
    return {"version": VERSION, "goal": "Проверить расчёт", "constraints": ["Без отправки", "Не округлять"],
            "evidence": [{"id": "K1", "source": "Таблица 1", "text": value},
                         {"id": "K2", "source": "Сводка 1", "text": value},
                         {"id": "K3", "source": "Сводка 2", "text": value}],
            "openWork": ["Сопоставить", "Проверить ссылки", "Нужно решение человека"]}


class WorkerContextTests(unittest.TestCase):
    def test_full_by_default_no_mutation_or_chain_and_exact_reconstruction(self):
        frame = example()
        before = copy.deepcopy(frame)
        full = represent(frame)
        trial = represent(frame, compact=True)
        self.assertEqual(frame, before)
        self.assertEqual(full.text, encode(frame))
        self.assertEqual(full.references, 0)
        self.assertEqual(full.full_bytes, full.sent_bytes)
        self.assertEqual(trial.full_bytes, len(full.text.encode()))
        self.assertEqual(trial.sent_bytes, len(trial.text.encode()))
        self.assertEqual(full.logical_sha256, hashlib.sha256(encode(frame).encode()).hexdigest())
        self.assertEqual(trial.logical_sha256, full.logical_sha256)
        self.assertEqual(trial.references, 2)
        self.assertLess(trial.sent_bytes, trial.full_bytes)
        self.assertEqual(json.loads(trial.text)["evidence"][1:], [
            {"id": "K2", "source": "Сводка 1", "sameTextAs": "K1"},
            {"id": "K3", "source": "Сводка 2", "sameTextAs": "K1"}])
        for result in (full, trial):
            self.assertEqual(restore(result.text, full.logical_sha256), before)

    def test_exact_bytes_no_normalization_or_unhelpful_reference(self):
        frame = example()
        for value in ["x", "e\u0301", "Текст длиннее ссылки", "{\"sameTextAs\":\"K1\"}"]:
            for suffix in ["", "\n", " ", "\u0301"]:
                with self.subTest(value=value, suffix=suffix):
                    a, b, c = frame["evidence"]
                    a["text"], b["text"], c["text"] = value, value + suffix, value.upper()
                    result = represent(frame, compact=True)
                    self.assertEqual(restore(result.text, result.logical_sha256), frame)
                    self.assertLessEqual(result.sent_bytes, result.full_bytes)
                    if suffix or value in ("x", "e\u0301"):
                        self.assertEqual(result, represent(frame))

    def test_changed_work_sources_order_or_constraints_are_not_equivalent(self):
        frame = example()
        original = represent(frame, compact=True)
        for field in ["version", "goal", "constraints", "openWork", "evidence"]:
            for remove in (False, True):
                changed = copy.deepcopy(frame)
                if remove:
                    del changed[field]
                elif isinstance(changed[field], list):
                    changed[field].reverse()
                else:
                    changed[field] += " "
                with self.subTest(field=field, remove=remove), self.assertRaises(ValueError):
                    restore(encode(changed), original.logical_sha256)
        with self.assertRaises(ValueError):
            restore(original.text.replace("Сводка 2", "Сводка 1"), original.logical_sha256)
        with self.assertRaises(ValueError):
            restore(original.text, "0" * 64)

    def test_rejects_noncanonical_json_ambiguous_ids_and_out_of_order_references(self):
        original = represent(example(), compact=True)
        text = original.text
        for invalid in [
            text + "\n", text.replace('{"version"', '{"goal":"x","version"'),
            text.replace('"id":"K2"', '"id":"K1"'), text.replace('"sameTextAs":"K1"', '"sameTextAs":"K3"', 1),
            text.replace('"sameTextAs":"K1"', '"sameTextAs":"K2"'),
            text.replace('"sameTextAs":"K1"', '"sameTextAs":1'), text.replace('"id":"K3"', '"id":" К3"'),
            text.replace('"sameTextAs"', '"text":"other","sameTextAs"'), text[:-1], "null", "[]",
        ]:
            with self.assertRaises(ValueError):
                restore(invalid, original.logical_sha256)
        chained = json.loads(text)
        chained["evidence"][2]["sameTextAs"] = "K2"
        self.assertEqual(chained["evidence"][1]["sameTextAs"], "K1")
        with self.assertRaisesRegex(ValueError, "Invalid context encoding"):
            restore(encode(chained), original.logical_sha256)
        with self.assertRaises(ValueError):
            represent(json.loads(text), compact=True)

    def test_bounds_the_expansion_and_requires_explicit_work(self):
        for edit in [{"version": "agat.context.v2"}, {"openWork": []}, {"goal": " "}, {"openWork": ["x"] * (MAX_ITEMS + 1)},
                     {"constraints": ["ки\x00но"]}, {"extra": None}, {"evidence": None}, {"goal": "\ud800"}]:
            with self.assertRaises(ValueError):
                represent({**example(), **edit})
        with self.assertRaises(ValueError):
            represent(example(), compact=1)
        frame = json.loads(represent(example(), compact=True).text)
        frame["evidence"][0]["text"] = "Я" * (MAX_CONTEXT_WINDOW // 5)
        self.assertLess(len(encode(frame).encode()), MAX_CONTEXT_WINDOW)
        with self.assertRaisesRegex(ValueError, "Invalid context encoding"):
            restore(encode(frame), "0" * 64)
        with self.assertRaises(ValueError):
            represent({**example(), "goal": "\nX" * (MAX_CONTEXT_WINDOW // 3 + 1)})

    def test_deterministic_round_trips(self):
        generator = random.Random(390)
        for _ in range(100):
            frame = example()
            choices = [generator.choice(["👍", '"', "ж", "\tX", "a\\b"]) * generator.randint(1, 35) for _ in range(6)]
            frame["evidence"] = [{"id": "D" + str(i), "source": "p" + str(i % 3), "text": generator.choice(choices)}
                                 for i in range(generator.randrange(30))]
            trial = represent(frame, compact=True)
            self.assertEqual(restore(trial.text, represent(frame).logical_sha256), frame)
            self.assertEqual(represent(frame, compact=True), trial)

    def test_identical_budget_and_reserve_still_apply_to_the_complete_prompt(self):
        frame = example()
        compact = represent(frame, compact=True)
        full = represent(frame)

        def payload(text):
            return {"messages": [{"role": "system", "content": "Правила"}, {"role": "user", "content": text}],
                    "max_tokens": 512, "tools": [{"type": "function", "function": {"name": "read"}}]}

        boundary = len(json.dumps(payload(compact.text), ensure_ascii=False).encode()) + 512 + 16 * 3 + 512
        budget = ModelBudget(boundary, 512)
        budget.check_input(payload(compact.text))
        for smaller, text in ((budget, full.text), (ModelBudget(boundary - 1, 512), compact.text)):
            with self.assertRaises(ContextLimitExceeded) as error:
                smaller.check_input(payload(text))
            self.assertEqual(error.exception.code, "tool_context")
