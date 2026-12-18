# CSV/XLSX knowledge ingestion: USE-003 increment

Implemented 25 October 2026. Knowledge upload accepts CSV (`text/csv`) and XLSX
(`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`) through the
existing file upload/preview/index/reindex path. Original bytes and SHA-256 are
retained; retrieval keeps the original file, document and chunk hashes. Existing
PDF, DOCX and direct text documents retain their behavior.

The file picker sends CSV/XLSX bytes to the server rather than parsing them in
the browser. Extraction runs in the existing bounded worker: 20 seconds, 256 MiB,
at most two concurrent parses per coordinator, at most 5 MiB uploaded bytes.
A busy coordinator returns HTTP 503 without writing a new document or changing
an existing one. After a timeout the original is stored with a parse error and
zero indexed chunks. The slot stays occupied until the thread exits.
Use **Переиндексировать** to retry on the stored original.

CSV accepts UTF-8 (including BOM), comma/semicolon/tab delimiters, quoted fields,
escaped quotes and embedded newlines. Delimiter detection uses the first nonempty
logical record. A separator directly outside a quoted field identifies the
boundary. Otherwise the most frequent unquoted separator in that record
within the first 64,000 UTF-16 units of the file wins. The tie order is
comma, semicolon, tab. This heuristic can misread ambiguous files. Quote
fields containing punctuation and check the cell addresses in the preview.

Column counts must match except for entirely empty lines. Logical row
numbers preserve empty rows and the header. Values remain strings,
including leading zeroes and decimal commas. Exactly one optional leading
UTF-8 signature is removed. Subsequent U+FEFF characters count as data.
Bad encodings, quoting and widths fail explicitly.

XLSX reads the declared worksheets, shared/rich/inline strings, stored numeric
text, boolean and ISO date cell text. Workbook order, sheet names and hidden-sheet
state are shown. Formula cells are rejected even when a cached value exists:
the cache is the last calculated result, whose freshness this extractor cannot
establish. Macro books, error cells, missing/unsupported/external sheets, invalid
shared-string references, duplicate cell addresses and unsupported phonetic
annotations fail explicitly. This includes pronunciation guides in both
shared and inline strings. Their annotations never become part of the value.

Each sheet must resolve to a distinct local worksheet. Repeated relationship
IDs are rejected regardless of order. Two sheet names cannot contribute
the same XML part twice, even with different relative and absolute paths.
Repeated archive entries for a selected XML part also fail extraction.
The last supported cell IV10000 retains its value through reindexing.
If an unsupported sheet prevents extraction, the original is kept with
an error and no partial index is created.

XML DTDs are rejected. ZIP/XML parts have count and
expanded-size limits. No relationship, macro, formula or external URL is executed
or fetched.

## Table size limits

XLSX allows up to 20 worksheets. Cell addresses on each sheet must be
within rows 1–10,000 and columns A–IV (256). CSV supports 256 fields per
row. Up to 100,000 nonempty cells may be extracted per file. Text limits
use UTF-16 code units, as in the document API.
One cell may contain up to 32,000 units and the extracted document up to
2,000,000 units including labels. ZIP archives are limited to 2,000 parts,
eight MiB per selected XML part and 32 MiB of selected expanded XML.

In CSV, the decoded values in a single logical record may contain at most
64,000 units in total. Delimiters, outer quotes and the record terminator
are excluded. A doubled quote contributes one unit. Line breaks inside
quoted fields are part of the value. Two 32,000-letter Cyrillic fields fit.
Adding one more letter in a third field fails the entire upload's extraction.

The header and blank rows count towards 10,000 logical records, while a
line break inside a quoted field does not begin a new row. Row 10,000 keeps
its address through reindexing. With a row 10,001 the original file remains
available with an error and no chunks or indexing job.

## Values and source addresses

Each nonempty value is emitted with an exact source label, for example
`"Revenue"!B7 [n] = "120.50"`. These labels stay in preview, indexed chunks and
retrieval snapshots; existing citations open the document/chunk containing them.
There is no invented PDF page for a spreadsheet and no new clickable spreadsheet
grid. Long values are emitted as numbered parts, each retaining its exact cell
address. Table chunking preserves complete labeled lines with bounded overlap and
exact character offsets; it never cuts a value away from its address. Numeric
dates and number formatting are deliberately not interpreted;
style indices and this limitation are visible. Charts, images, comments and
layout are outside this values-only extractor. This is not OCR or an Excel
calculation engine. Save a values-only copy before importing a formula workbook.

Verification covers parser failures/limits, exact addresses/values, sheet order,
original bytes, provenance, project isolation, duplicate names, embedding retry
and failed reindex. Browser checks exercise actual CSV/XLSX uploads, previews and
formula rejection at desktop and mobile widths, with no app console errors,
framework overlay or horizontal overflow. Browser plugin was not available;
the repository Playwright workflow was used. Its smoke worker uses no real model
or embeddings, so these checks do not qualify model quality or EVAL-101.

Design sources reviewed 25 October 2026:
[CSV Parse options](https://csv.js.org/parse/options/),
[UTF-8 BOM handling](https://csv.js.org/parse/options/bom/),
[Open XML cell values and formula caches](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.spreadsheet.cellvalue),
[Open XML cell locations/types](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.spreadsheet.cell).

## Acceptance status

[Extraction review](./document-extraction-review.md) covers PDF and DOCX,
including PDF pages without extracted text. Supported spreadsheet values
are indexed automatically. [Repeat uploads](./knowledge-file-deduplication.md)
with the same original bytes, format and source in one collection reuse
the stored document even when its filename changes.

Older workbooks keep their saved extraction until an explicit reindex.
Reindexing applies the current checks, including inline pronunciation guides
and ambiguous worksheet references. If parsing fails, old chunks and their
index are removed. Check the original before reindexing and prepare a corrected
values-only copy if needed. The USE-003 acceptance run still needs agreed
user documents, source selection and verification of the resulting report
against those documents.
