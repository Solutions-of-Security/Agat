const latin: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "yo",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
};

function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[а-яё]/g, (letter) => latin[letter] ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-");
}

export function suggestedProjectId(name: string, existing: readonly string[]): string {
  if (!name.trim()) return "";
  const base =
    slug(name)
      .slice(0, 64)
      .replace(/^-+|-+$/g, "") || "project";
  const taken = new Set(existing);
  let candidate = base;
  for (let index = 2; taken.has(candidate); index++) {
    const suffix = "-" + index;
    candidate = base.slice(0, 64 - suffix.length).replace(/-+$/, "") + suffix;
  }
  return candidate;
}

export function suggestedNamespace(name: string, existing: readonly string[]): string {
  if (!name.trim()) return "";
  const slugText = slug(name)
    .replace(/^-+|-+$/g, "")
    .replaceAll("-", "_");
  const base = (/^[a-z]/.test(slugText) ? slugText : "mcp_" + slugText).slice(0, 24).replace(/_+$/, "");
  const taken = new Set(existing);
  let candidate = base;
  for (let index = 2; taken.has(candidate); index++) {
    const suffix = "_" + index;
    candidate = base.slice(0, 24 - suffix.length).replace(/_+$/, "") + suffix;
  }
  return candidate;
}
