# Swedish test set for the decision models

`v1.json` holds 210 questions in Swedish for `POST /v1/systemone`: 70 short texts in seven areas,
each with one yes/no question (`noul`), one choice and one score (INFER-732).

Everything is invented by Claude. There are no real people, customers or documents. **No human has
checked the answer key yet**, so treat results as development evidence and not as an independent
benchmark. Some texts are deliberately tricky; `tag` says how (negation, sarcasm, an instruction
hidden in the text, a false lead).

## Run

```bash
export DECISION_EVAL_API_KEY=...   # from the approved secret store, never as an argument
npx tsx scripts/decision-sv-eval.ts run --url <gateway>/v1/systemone --model clef-flash \
  --runtime llama.cpp --out clef.jsonl
npx tsx scripts/decision-sv-eval.ts score --out clef.jsonl
```

- `--runtime` is a label for the server behind the model ID. Nimble can run on two under the same ID.
- One request at a time, 70 in all. It stops on the first error; the same command continues.
- `--single` asks one question per call (210 calls). Compare it with the normal run to see whether
  questions in the same call change each other's answers. Use another `--out` file.
- The result file holds case ids and probabilities, no text.
- Loading a decision model can push out the model that others are using. Agree on a time first.

## Read the result

- **accuracy** per question type and area. As a rough guide, a difference of less than about ten
  percentage points on the whole set can be chance; an area has only 30 questions and says less.
  To compare two models, look at the questions where they disagree.
- **calibration error**: 0 means that 80 % confidence is right 80 % of the time.
- **automatic share**: how many answers could be used without a human at a given error rate, and the
  confidence threshold for it. The threshold is chosen on the same questions it is measured on, so
  it is optimistic. Check it on real cases before use.

Change the set only by adding a new version file. A result file from another version is refused.
