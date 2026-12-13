import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { SaxesParser } from "saxes";
import { SanitizationInputError, type SanitizationEdit } from "./data-sanitization.js";

export type RegisterDocumentText = (text: string, format?: "text" | "json" | "csv" | "tsv", occurrences?: number) => number;
export interface PreservedDocument {
  warnings?: string[];
  render(contents: string[], edits: SanitizationEdit[][]): Uint8Array | Promise<Uint8Array>;
  preview(contents: string[]): string;
  dispose?(): void | Promise<void>;
}
interface TextNode { text: string }
interface Element { name: string; local: string; uri: string; attrs: Record<string, string>; children: Array<Element | TextNode> }
const WORD = new Set(["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"]);
const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const serialize = (node: Element | TextNode): string => "text" in node ? escapeText(node.text)
  : `<${node.name}${Object.entries(node.attrs).map(([key, value]) => ` ${key}="${escapeText(value).replaceAll('"', "&quot;")}"`).join("")}>${node.children.map(serialize).join("")}</${node.name}>`;

function parseXml(bytes: Uint8Array): Element {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Element[] = [];
  let root: Element | undefined;
  parser.on("doctype", () => { throw new SanitizationInputError("DTD в DOCX не поддерживается"); });
  parser.on("opentag", tag => {
    const node: Element = { name: tag.name, local: tag.local, uri: tag.uri,
      attrs: Object.fromEntries(Object.values(tag.attributes).map(attr => [attr.name, attr.value])), children: [] };
    if (stack.length) stack.at(-1)!.children.push(node); else root = node;
    stack.push(node);
  });
  parser.on("text", text => { if (stack.length) stack.at(-1)!.children.push({ text }); });
  parser.on("cdata", text => { if (stack.length) stack.at(-1)!.children.push({ text }); });
  parser.on("closetag", () => { stack.pop(); });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  if (!root) throw new SanitizationInputError("Некорректный XML в DOCX");
  return root;
}

export function preparePreservedDocx(bytes: Uint8Array, register: RegisterDocumentText): PreservedDocument {
  let expanded = 0;
  let entries = 0;
  const archive = unzipSync(bytes, { filter: entry => {
    if (++entries > 500 || (expanded += entry.originalSize) > 30 * 1024 * 1024 || entry.originalSize > 8 * 1024 * 1024) {
      throw new SanitizationInputError("DOCX превышает лимит распаковки");
    }
    return !entry.name.endsWith("/");
  } });
  if (!archive["word/document.xml"] || !archive["[Content_Types].xml"]) throw new SanitizationInputError("Некорректная структура DOCX");
  const kept = new Set<string>();
  const trees = new Map<string, Element>();
  for (const [name, value] of Object.entries(archive)) {
    if (/^(?:docProps\/|customXml\/|_xmlsignatures\/)|^word\/(?:comments|people|threadedComments)/.test(name)) continue;
    if (!/^(?:\[Content_Types\]\.xml|_rels\/\.rels|word\/(?:document|styles(?:WithEffects)?|numbering|settings|fontTable|webSettings|header\d*|footer\d*|footnotes|endnotes)\.xml|word\/theme\/[^/]+\.xml|word\/_rels\/[^/]+\.rels)$/.test(name)) {
      throw new SanitizationInputError("DOCX содержит изображения, вложения или неподдерживаемые части. Нужна текстовая версия без этих элементов");
    }
    kept.add(name);
    trees.set(name, parseXml(value));
  }
  const paragraphGroups: Array<{ source: number; pieces: Array<{ node: TextNode; start: number; end: number }> }> = [];
  const singles: Array<{ source: number; apply: (text: string) => void }> = [];
  const metadata = new Map<string, Array<(text: string) => void>>();
  const metadataText = (text: string, apply: (value: string) => void) => {
    const uses = metadata.get(text) ?? [];
    uses.push(apply); metadata.set(text, uses);
  };
  const previews: number[] = [];
  const grouped = new Set<TextNode>();
  for (const [name, root] of trees) {
    const base = name === "_rels/.rels" ? "" : path.posix.dirname(path.posix.dirname(name));
    const prune = (node: Element) => {
      for (const key of Object.keys(node.attrs)) {
        const local = key.split(":").at(-1)!;
        if (["author", "initials", "date", "userId", "instr"].includes(local) || local.startsWith("rsid")) delete node.attrs[key];
      }
      node.children = node.children.filter(child => {
        if ("text" in child) return true;
        if (WORD.has(child.uri) && ["drawing", "pict", "object", "altChunk"].includes(child.local)) {
          throw new SanitizationInputError("DOCX содержит нетекстовые элементы, которые нельзя очистить автоматически");
        }
        if (WORD.has(child.uri) && ["del", "moveFrom", "instrText", "fldChar", "commentRangeStart", "commentRangeEnd", "commentReference", "docVars", "attachedTemplate", "mailMerge", "tag", "alias"].includes(child.local)) return false;
        if (child.local === "Relationship") {
          const target = child.attrs.Target ?? "";
          if (child.attrs.TargetMode === "External" || !kept.has(path.posix.normalize(path.posix.join(base, target)))) return false;
        }
        if (child.local === "Override" && !kept.has((child.attrs.PartName ?? "").replace(/^\//, ""))) return false;
        prune(child);
        return true;
      });
    };
    prune(root);
    const paragraphs = (node: Element) => {
      if (WORD.has(node.uri) && node.local === "p") {
        let text = "";
        const pieces: Array<{ node: TextNode; start: number; end: number }> = [];
        const collect = (part: Element | TextNode, inText = false) => {
          if ("text" in part) {
            if (inText) { const start = text.length; text += part.text; pieces.push({ node: part, start, end: text.length }); grouped.add(part); }
          } else if (WORD.has(part.uri) && part.local === "tab") text += "\t";
          else if (WORD.has(part.uri) && ["br", "cr"].includes(part.local)) text += "\n";
          else for (const child of part.children) collect(child, inText || (WORD.has(part.uri) && part.local === "t"));
        };
        collect(node);
        if (text.trim()) { const source = register(text); paragraphGroups.push({ source, pieces }); previews.push(source); }
      } else for (const child of node.children) if (!("text" in child)) paragraphs(child);
    };
    paragraphs(root);
    const remaining = (node: Element | TextNode) => {
      if ("text" in node) {
        if (!grouped.has(node) && node.text.trim()) metadataText(node.text, text => { node.text = text; });
      } else {
        for (const [key, value] of Object.entries(node.attrs)) {
          if (key === "xmlns" || key.startsWith("xmlns:") || ["Type", "ContentType", "PartName", "Target"].includes(key)
            || ["uri", "schemaLocation"].includes(key.split(":").at(-1)!) || !value.trim()) continue;
          // Numeric OOXML attributes describe sizes, colours, positions and IDs.
          // A matching amount in another document must never turn them into tokens.
          if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:%|pt|in|cm|mm|px)?$/.test(value)) continue;
          metadataText(value, text => { node.attrs[key] = text; });
        }
        node.children.forEach(remaining);
      }
    };
    remaining(root);
  }
  // Office repeats thousands of identical style attributes. Inspect each value once,
  // then apply it everywhere while keeping the occurrence count in the report.
  for (const [text, uses] of metadata) singles.push({ source: register(text, "text", uses.length), apply: value => uses.forEach(use => use(value)) });
  return {
    preview: contents => previews.map(index => contents[index]!).join("\n\n"),
    render(contents, edits) {
      for (const group of paragraphGroups) for (const edit of [...(edits[group.source] ?? [])].reverse()) {
        for (const piece of group.pieces) {
          const start = Math.max(edit.start, piece.start), end = Math.min(edit.end, piece.end);
          if (start >= end) continue;
          piece.node.text = piece.node.text.slice(0, start - piece.start)
            + (edit.start >= piece.start && edit.start < piece.end ? edit.replacement : "")
            + piece.node.text.slice(end - piece.start);
        }
      }
      singles.forEach(item => item.apply(contents[item.source]!));
      return zipSync(Object.fromEntries([...trees].map(([name, tree]) => [name, strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${serialize(tree)}`)])), { level: 6 });
    },
  };
}
