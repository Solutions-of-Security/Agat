// Check the WordprocessingML emitted by the fixture exporter independently
// of the application's ingestion path. This is a text assertion, not a renderer.
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";

const part = "word/document.xml";
const maxBytes = 8 * 1024 * 1024;
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

export function reportDocxText(bytes) {
  let found = false;
  const xml = unzipSync(bytes, {filter(entry) {
    if (entry.name !== part) return false;
    assert.ok(!found && entry.originalSize <= maxBytes, "Invalid report document part");
    found = true;
    return true;
  }})[part];
  assert.ok(xml?.byteLength && xml.byteLength <= maxBytes, "Missing or oversized report document part");

  const parser = new SaxesParser({xmlns: true});
  const path = [];
  const paragraphs = [];
  let text = "";
  parser.on("doctype", () => assert.fail("Unexpected document type"));
  parser.on("opentag", tag => {
    path.push(tag.uri === word ? tag.local : null);
    if (path.length === 1) assert.equal(path[0], "document");
    if (path.length === 2) assert.equal(path[1], "body");
  });
  function read(value) {
    if (path.at(-1) !== "t" || path.at(-2) !== "r") return;
    const paragraph = path.length - (path.at(-3) === "hyperlink" ? 4 : 3);
    if (path[paragraph] !== "p") return;
    const tableCell = paragraph === 5 && path[2] === "tbl" && path[3] === "tr" && path[4] === "tc";
    if (paragraph === 2 || tableCell) text += value;
  }
  parser.on("text", read);
  parser.on("cdata", read);
  parser.on("closetag", () => {
    if (path.pop() === "p" && text) {
      paragraphs.push(text);
      text = "";
    }
  });
  parser.write(new TextDecoder("utf-8", {fatal: true}).decode(xml)).close();
  assert.ok(paragraphs.length, "No report paragraphs");
  return paragraphs.join("\n");
}
