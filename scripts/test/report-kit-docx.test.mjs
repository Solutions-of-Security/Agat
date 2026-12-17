import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, Zip, ZipPassThrough, zipSync } from "fflate";
import { reportDocxText } from "../../docs/tests/report-kit-docx.mjs";

const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const wrap = text => '<a:document xmlns:a="' + ns + '"><a:body>' + text + "</a:body></a:document>";
const docx = xml => zipSync({"word/document.xml": strToU8(xml), "word/comments.xml": strToU8("ignored")});
const p = value => "<a:p><a:r><a:t>" + value + "</a:t></a:r></a:p>";

test("report export reads only the body and table text, including split runs and XML escapes", () => {
  const xml = wrap([
    '<a:p><a:hyperlink target="ignored"><a:r><a:t>[K1]</a:t></a:r></a:hyperlink></a:p>',
    "<!--ignored--><a:p>ignored<a:r><a:instrText>ignored</a:instrText><a:t>Отчёт &amp; </a:t></a:r>",
    '<a:r><a:t xml:space="preserve">&lt;8&gt;</a:t></a:r></a:p>',
    '<other xmlns="urn:other">' + p("ignored") + "</other>",
    '<a:p><a:r><t xmlns="urn:other">ignored</t></a:r></a:p>',
    "<a:tbl><a:tr><a:tc>" + p("C2 = &#56;") + "</a:tc></a:tr></a:tbl>",
  ].join(""));
  assert.equal(reportDocxText(docx(xml)), "[K1]\nОтчёт & <8>\nC2 = 8");
});

test("missing parts, malformed or unrelated XML and documents with DTDs cannot satisfy export checks", () => {
  assert.throws(() => reportDocxText(zipSync({"word/comments.xml": strToU8(wrap(p("8")))})));
  for (const xml of [wrap(""), wrap(p("8")).slice(0, -1), wrap(p("8")).replace(ns, "urn:other"),
    "<!DOCTYPE document>" + wrap(p("8")), wrap("<a:p><a:r><a:instrText>C2 = 8</a:instrText></a:r></a:p>")]) {
    assert.throws(() => reportDocxText(docx(xml)));
  }
});

test("duplicate or oversized document parts are rejected before comparing text", () => {
  const chunks = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    chunks.push(data);
  });
  for (const value of ["C2", "C5"]) {
    const file = new ZipPassThrough("word/document.xml");
    zip.add(file);
    file.push(strToU8(wrap(p(value))), true);
  }
  zip.end();
  assert.throws(() => reportDocxText(Buffer.concat(chunks)), /Invalid report document part/);
  assert.throws(() => reportDocxText(docx(wrap(p(" ".repeat(8 * 1024 * 1024))))), /Invalid report document part/);
});
