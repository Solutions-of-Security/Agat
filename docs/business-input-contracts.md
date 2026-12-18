# Business input and effective prompt: SP-002, second increment

Implemented 25 October 2026 after the first
[output validation increment](./business-output-contracts.md).
A start node may select `config.inputContract: "report-request.v1"`:

```json
{
  "schemaVersion": "report-request.v1",
  "question": "Compare request volume and resolution time",
  "period": "July–August 2026",
  "requirements": ["Do not infer causes from aggregate counts"]
}
```

All four fields are mandatory. Question and requirements have bounded nonblank
strings; period is explicit, with a maximum of 160 characters. At most 20 unique
requirements are allowed. The whole input has a 100,000 UTF-8 byte bound. Unknown
fields, coercion, raw text and malformed JSON fail before creating a run or child
instance. All three versions reject duplicate keys, including equivalent escaped
names, and unpaired surrogates. The contract parser returns `invalid_json`
without echoing field names or values. Storage text checks can reject a raw
unpaired surrogate earlier. For runs started before this check, the coordinator
checks the original request against the pinned graph before issuing or completing
an ordinary lease, resuming a token, or building the evidence for a structured
result. An invalid stored request stops the process and asks for a new run.
If an older coordinator already issued an HTTP operation and its lease
completes successfully, the configured compensation is registered before
stopping. Compensation can finish without publishing additional files.
A failure cannot undo an effect with no configured compensation. It also
does not remove files published before the upgrade.
Selected collections, tools and permissions remain under the existing
process and project controls.

## Scoped inputs for the single-agent report

The v3 report pack selects `config.inputContract = "report-request.v2"`.
It accepts either an unchanged v1 object or an explicit v2 object with
`requiredSourceTerms`, as in the [pilot example](./report-pilot.md#проверка-меток-в-v3).
The original v1 contract rejects this extra field. Each v2 request contains
1–10 distinct labels, each up to 120 Unicode code points with a letter or
number and no control characters or line breaks. The input receipt identifies
the selected contract and its bundled schema. It omits the labels.

For a ready report the coordinator checks every citation in every claim and
calculation. Each marker must identify a unique current fragment in the run.
The retrieved full text must match its SHA-256 and contain every requested
label. Matching applies NFC, lowercasing and whitespace folding. Letters,
combining marks, numbers and connector punctuation count as word characters
at the boundaries. Matching treats punctuation inside a label literally.
Excerpts, file names, other hits and model output do not supply missing labels.
Failure emits `source_scope_unconfirmed` and blocks approval. An explicit
`insufficient` answer still follows the ordinary insufficient-evidence path.

The check proves only the presence of the labels in the cited text. A reviewer
must still confirm that the numbers apply to the right group and period within
each fragment. The [trial results](./report-pilot-trials.md) illustrate the risk.

## Table comparisons

Pack v4 accepts only [report-request.v3](./examples/report-pilot-2026-12-13/table-request.json).
The required keys are `schemaVersion`, `question`, `requirements` and `table`.
The table requires `sheet`, `groupColumn`, `group`, `periodColumn`, `firstPeriod`,
`secondPeriod`, `valueColumn` and `operation`. Extra fields, including top-level
`period` and `requiredSourceTerms`, are invalid. Labels follow the 120-code-point
rule above. The sheet has a 31-code-point limit and matches exactly (`CSV` for CSV).
The three column names and the two periods must be distinct within each set.
Headers, groups and periods match entire cell values after NFC normalization,
trimming, lowercasing and whitespace folding.

For a validated `report-request.v3` process snapshot, the search can reserve
places in the requested topK for the smallest set of candidate chunks
covering the nine cells. Higher total cosine score breaks ties between
sets of the same size. The remaining places use ordinary cosine ranking.
Selection uses only the current query's eligible documents and never
increases the candidate or result limits. It falls back to cosine ranking
on incomplete or conflicting matches, or if the additional scan exceeds
64 documents or 4,000,000 UTF-16 units including overlaps. The query
records only delivered IDs from its selection in `tableChunks`. When
merging multiple queries the coordinator reserves the first complete
set per document that fits the shared 20-hit limit, then ranks the rest
by similarity. Only actual hits can be cited.

The coordinator reads complete cells in verified CSV or XLSX fragments retrieved
for this run. It requires row 1 headers and two matching rows on one sheet of
one document revision. Overlapping copies of a cell count once. The calculation
must cite fragments covering the nine cells. Every claim citation must include
at least one selected metric cell. Duplicate headers, competing rows and
competing documents can produce `table_evidence_ambiguous`. Incomplete evidence
or unusable values produce `table_evidence_missing`.

For a complete match the coordinator additionally checks the extracted text of
all uploaded XLSX files in the run's project and selected collections, plus
CSV files when the requested sheet is `CSV`. The check runs again before
rendering. It verifies the current extraction, content digest and exact chunk
offsets of the cited file. It looks for competing rows even in files with no
retrieval hit. Segmented labels can invalidate uniqueness. They cannot supply
a citation. A conflict stops the report. Pending or damaged files and scans
exceeding 64 files or 4,000,000 UTF-16 code units in total stop validation with
`table_coverage_incomplete`. The coordinator reads one extraction at a time.
PostgreSQL shared locks on collections and documents serialize the check
with uploads and document deletion in the write transaction. The model still sees only retrieved fragments.

Offline validation of an exported trace can replay fragment checks only.
It requires a matching server receipt for assessment. A receipt from a previous
release does not establish that the complete inventory was checked.

Values must be decimal numbers with magnitude at most 10¹², stored as numeric
cells in XLSX. The first and second periods supply operands a and b, respectively.
A ready report requires exactly one calculation. The operations are `sum` (a + b),
`difference` (a − b), `ratio` (a / b), `percent_change` ((b − a) / |a| × 100)
and `percentage_points` ((b − a) × 100, both fractions in [0, 1]).
Existing arithmetic checks reject zero divisors and incorrect results.
Wrong operands or operations yield `table_calculation_mismatch`, invalid coverage
yields `table_citation_mismatch`. An `insufficient` answer must explain the
limitation and leave claims, calculations and artifact references empty.
Contradictory refusals can yield `table_refusal_mismatch`.

On success the coordinator records the two metric addresses in `tableCells` on
`business.output.validated`. The [pilot walkthrough](./report-pilot.md#сравнение-по-таблице-в-v4)
shows how to check these addresses. The reviewer still verifies prose and intent.

## Shared enforcement

Validation happens at the shared start boundary used by manual starts, scheduled
starts, subprocesses and instance replay. Partial starts and start-node templates
are incompatible with this contract. An invalid subprocess stops its parent with
the existing failure/compensation behavior and creates no invalid child.
Successful inputs emit only contract/schema/input hashes and validation status in
`business.input.validated`; their question and requirements are not copied there.

Output contracts now append the bundled schema and generation instructions to
the effective system prompt **before** capturing its immutable agent snapshot.
The lease and execution manifest contain the same prompt; the catalog agent is
not modified. A schema descriptor/hash is pinned in stage activity and included
in the manifest. Schema revision drift fails closed. The same output contract is
also enforced when testing an individual agent node.

Instructions apply through the existing OpenAI-compatible model path. Native
provider constrained decoding is not assumed or silently enabled; malformed model
responses still fail server validation. This follows the applicable guidance to
include the schema in the prompt and independently validate the response in
[Ollama structured outputs](https://github.com/ollama/ollama/blob/main/docs/capabilities/structured-outputs.mdx).
No native capability claim or real-model qualification is made by these tests.

Verification covers strict schema/UTF-8 limits, BPMN, rejected placement/templates,
no persistence on invalid start, HTTP authentication/start, schema/prompt manifest
identity, schema drift, node tests, subprocess failure and replay version pinning.
Legacy input and text-agent paths are covered by the scheduler/process/preflight
regression suite. Browser forms for generic solution contracts remain USE-007;
new pack installation/version selection remains SP-001/SP-005.
