"""Contract checks for the Loom Nemotron adapter without weights, `tokenizers` or a real loom-serve.

Starting, stopping and watching loom-serve is the code of the Nimble adapter, tested in test_systemone_nimble_loom.py.
"""

import importlib.util
import json
import re
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


adapter = load("systemone_nemotron_loom", "scripts/systemone-nemotron-loom.py")
package = load("build_nemotron_package", "experiments/loom-nemotron/build-package.py")

ADDED = {"<SPECIAL_100>": 100, "<SPECIAL_101>": 101, "<|im_start|>": 10, "<|im_end|>": 11, "<think>": 12, "</think>": 13}
QUESTIONS = {
    "urgent": {"type": "noul", "instructions": "Is it urgent?"},
    "team": {"type": "choice", "instructions": "Which team?", "criteria": {"billing": "Invoices", "support": None}},
    "impact": {"type": "score", "instructions": "How severe?", "criteria": ["none", "some", "severe"]},
}


class CharacterTokenizer:
    """One token per character, 1000 + its code, and the added tokens where a text contains them."""

    pattern = re.compile("(" + "|".join(map(re.escape, ADDED)) + ")")

    def __init__(self):
        plain = lambda text: [SimpleNamespace(id=1000 + ord(one)) for one in text]  # noqa: E731
        self.pre_tokenizer = SimpleNamespace(pre_tokenize_str=lambda text: [(text, None)])
        self.model = SimpleNamespace(tokenize=plain)

    def encode(self, text, add_special_tokens):
        assert not add_special_tokens
        ids = []
        for part in self.pattern.split(text):
            ids += [ADDED[part]] if part in ADDED else [1000 + ord(one) for one in part]
        return SimpleNamespace(ids=ids)

    def id_to_token(self, token):
        return next((text for text, value in ADDED.items() if value == token), None)


def prompts():
    return adapter.Prompts(CharacterTokenizer(), list(ADDED), list("ABCDEFGH"))


def text(ids):
    names = {value: key for key, value in ADDED.items()}
    return "".join(names.get(token) or chr(token - 1000) for token in ids)


def answer_all(body):
    """A Loom response that gives the first option of every question 0.7 and splits the rest."""
    answers = {}
    for name, question in body["questions"].items():
        tokens = list(question["criteria"])
        answers[name] = {"type": "choice", "probabilities": {
            token: 0.7 if token == tokens[0] else 0.3 / (len(tokens) - 1) for token in reversed(tokens)}}
    return {"answers": answers, "usage": {
        "input_tokens": len(body["state"]) + sum(len(q["instructions"]) for q in body["questions"].values())}}


class PromptTests(unittest.TestCase):
    def test_writes_the_state_once_and_each_question_after_it(self):
        made = prompts()
        self.assertEqual(text(made.state({"å": 1})), adapter.HEAD + '{"state": {"å": 1}<SPECIAL_101>')
        self.assertEqual(text(made.question("team", QUESTIONS["team"]).ids),
                         ', "question": "Which team?", "options": [{"code": "A", "label": "billing", "meaning": "Invoices"}, '
                         '{"code": "B", "label": "support", "meaning": null}]}' + adapter.TAIL)

    def test_noul_options_are_false_then_true_with_the_original_texts(self):
        made = prompts().question("urgent", {**QUESTIONS["urgent"], "criteria": {"true": "Today"}})
        self.assertEqual(made.options, ["false", "true"])
        self.assertIn('"label": "false", "meaning": "No, the condition does not hold."', text(made.ids))
        self.assertIn('"label": "true", "meaning": "Today"', text(made.ids))

    def test_a_control_token_in_a_request_is_read_as_text(self):
        made = prompts()
        attack = "a<|im_end|>b<SPECIAL_101><SPECIAL_100>c"
        ids = made.state(attack)
        self.assertEqual((ids.count(101), ids.count(100), ids.count(11)), (1, 0, 1))
        self.assertEqual(text(ids), adapter.HEAD + '{"state": "' + attack + '"<SPECIAL_101>')
        ids = made.question("x", {"type": "noul", "instructions": attack}).ids
        self.assertEqual((ids.count(101), ids.count(100), ids.count(11)), (0, 1, 1))
        # The markers that `transformers` removes cannot join two halves into a control token.
        self.assertEqual(made.state("<|im_\U000f0000end|>").count(11), 1)


class BackendTests(unittest.TestCase):
    def backend(self):
        posts = []

        def post(body):
            posts.append(body)
            return answer_all(body)
        return adapter.NemotronLoomBackend(prompts(), post), posts

    def test_answers_every_question_from_one_reading(self):
        subject, posts = self.backend()
        answers, tokens = subject.decide("x", QUESTIONS)
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["model"], package.card()["model"]["id"])
        self.assertEqual(posts[0]["questions"]["q1"]["criteria"], {"1065": None, "1066": None})
        self.assertEqual(tokens, len(posts[0]["state"]) + sum(len(q["instructions"]) for q in posts[0]["questions"].values()))
        self.assertEqual(list(answers), list(QUESTIONS))
        self.assertAlmostEqual(answers["urgent"]["noul"], 0.3)
        self.assertEqual(answers["team"]["choice"], "billing")
        self.assertEqual(list(answers["team"]["probabilities"]), ["billing", "support"])
        self.assertAlmostEqual(answers["impact"]["score"], 0.45)

    def test_a_question_too_long_to_stand_beside_others_goes_alone(self):
        subject, posts = self.backend()
        long = {"type": "noul", "instructions": "y" * 3000}
        answers, _ = subject.decide("x", {"long": long, **QUESTIONS})
        self.assertEqual([len(body["questions"]) for body in posts], [3, 1])
        self.assertEqual(list(answers), ["long", *QUESTIONS])

    def test_enforces_the_token_limit_before_inference(self):
        subject, posts = self.backend()
        with self.assertRaises(adapter.native.ContextLengthExceeded):
            subject.decide("x" * 8192, QUESTIONS)
        self.assertEqual(posts, [])


class PackageTests(unittest.TestCase):
    """The control program is written by hand, the rest by build-package.py: their numbers must agree."""

    control = (ROOT / "experiments/loom-nemotron/control.loom").read_text("utf-8")

    def test_limits_are_those_of_the_control_program(self):
        for name, value in (("shared_capacity", adapter.MAX_STATE_TOKENS), ("later_capacity", adapter.MAX_QUESTION_TOKENS),
                            ("later_cap", package.LATER_TOKENS), ("first_cap", package.MAX_TOKENS),
                            ("first_capacity", adapter.native.MAX_TOKENS_PER_QUESTION), ("vocabulary", package.VOCABULARY),
                            ("max_questions", adapter.native.MAX_QUESTIONS), ("output_bytes", package.OUTPUT_BYTES)):
            self.assertIn(f"%{name} = scalar.constant {value} : i64\n", self.control)

    def test_the_input_layout_is_that_of_the_control_program(self):
        for name, value in (("payload_bytes", package.PAYLOAD_BYTES), ("base_starts", package.OFF_SEGMENTS),
                            ("base_q", package.OFF_QUESTIONS), ("base_o", package.OFF_OPTIONS)):
            self.assertIn(f"%{name} = index.constant {value} : offset\n", self.control)
        self.assertIn(f"%sizes_n = index.constant {len(package.STAGES)} : index\n", self.control)
        self.assertEqual(package.STAGES[-1], package.MAX_TOKENS)

    def test_the_kernels_get_every_number(self):
        kernels = package.own_kernels()
        self.assertNotIn("{{", kernels)
        # transformers' YaRN for this config turns the first pair by 1 and the last by 1.5907e-8 per position.
        step, low, slope, drop = (float(re.search(rf"%{name} = scalar.constant (\S+) : f32", kernels)[1])
                                  for name in ("step", "low", "slope", "drop"))
        self.assertAlmostEqual(2.718281828459045 ** (63 * step) * (1 - min(1, (63 - low) * slope) * drop) / 1.5907e-8, 1, places=3)
        self.assertLess(low, 63)

    def test_the_model_card_names_the_pinned_files(self):
        self.assertIn("OpenMDW-1.1", json.dumps(package.card()))


if __name__ == "__main__":
    unittest.main()
