"""Local comparison only. Select instructions and schemas, never grant access."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import re
from typing import Any

VERSION = "agat.context-skills.v1"


@dataclass(frozen=True)
class Skill:
    name: str
    title: str
    tool: str
    description: str
    instruction: str

    @property
    def public_name(self) -> str:
        return "ledger__" + self.tool


# Installed with the experiment. Tool descriptions and model output cannot
# install skills, add instructions, or change a skill's dependencies.
SKILLS = (
    Skill("available", "Свободный остаток", "reserved", "Количество единиц в резерве.",
          "Из количества на складе вычти резерв. Не считай резерв дополнительным поступлением."),
    Skill("total", "Стоимость партии", "rate", "Цена одной единицы в рублях.",
          "Умножь количество в партии на цену одной единицы. Результат укажи в целых рублях."),
    Skill("balance", "Остаток к оплате", "advance", "Размер полученного аванса в рублях.",
          "Из суммы счёта вычти полученный аванс. Не прибавляй аванс и не меняй знак результата."),
    Skill("received", "Всего получено", "extra", "Дополнительное поступление в единицах.",
          "Сложи основное и дополнительное поступления. Не учитывай повторные источники дважды."),
)


def parameters() -> dict[str, Any]:
    return {"type": "object", "properties": {"ref": {"type": "string"}},
            "required": ["ref"], "additionalProperties": False}


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


@dataclass(frozen=True)
class Index:
    entries: tuple[tuple[str, str], ...]
    snapshot: str


@dataclass(frozen=True)
class Selection:
    instructions: str
    tools: tuple[dict[str, Any], ...]


_FIELDS = {"publicName", "serverId", "serverName", "name", "description", "inputSchema", "risk", "policy",
           "riskTier", "requiredApprovals", "policyVersion", "policySha256"}


def _eligible(tool: dict[str, Any], skill: Skill, server: str) -> bool:
    return (set(tool) == _FIELDS and tool["serverId"] == server
            and type(tool["serverName"]) is str and bool(tool["serverName"].strip())
            and tool["name"] == skill.tool and tool["description"] == skill.description
            and tool["risk"] == "read" and tool["riskTier"] == "low" and tool["policy"] == "allow"
            and type(tool["requiredApprovals"]) is int and tool["requiredApprovals"] == 0
            and type(tool["policyVersion"]) is int and 0 <= tool["policyVersion"] < 2**53
            and type(tool["policySha256"]) is str and re.fullmatch("[0-9a-f]{64}", tool["policySha256"]) is not None
            and _canonical(tool["inputSchema"]) == _canonical(parameters()))


def _catalog(lease: dict[str, Any], server: str) -> tuple[Index, list[tuple[Skill, dict[str, Any]]]]:
    if (type(lease) is not dict or type(lease.get("leaseId")) is not str or not lease["leaseId"].strip()
            or type(server) is not str or not server.strip() or type(lease.get("mcpTools")) is not list
            or "dataPolicy" in lease or "regressionIsolation" in lease or "intent" in lease):
        raise ValueError("Expected an ordinary comparison lease")
    # Snapshot the data before selecting. Preserve the issued policy, schema,
    # upstream identity and public name in every retained entry.
    raw = _canonical([VERSION, lease["leaseId"], server, lease["mcpTools"]])
    catalog = json.loads(raw)[3]
    by_name = {}
    for tool in catalog:
        if (type(tool) is not dict or type(tool.get("publicName")) is not str
                or not tool["publicName"].strip() or tool["publicName"] in by_name):
            raise ValueError("Ambiguous lease catalog")
        by_name[tool["publicName"]] = tool
    found = []
    for skill in SKILLS:
        row = by_name.get(skill.public_name)
        if row is not None and _eligible(row, skill, server):
            found.append((skill, row))
    entries = tuple((skill.name, skill.title) for skill, _ in found)
    return Index(entries, hashlib.sha256(raw.encode()).hexdigest()), found


def discover(lease: dict[str, Any], *, server: str) -> Index:
    """Return only an index. No model changes or MCP calls are made here."""
    return _catalog(lease, server)[0]


def select(lease: dict[str, Any], index: Index, requested: str, *, server: str, on_demand: bool = False) -> Selection:
    """Use an explicit task requirement, never a substring of untrusted evidence."""
    current, entries = _catalog(lease, server)
    if (type(index) is not Index or index != current or type(requested) is not str or type(on_demand) is not bool
            or not any(skill.name == requested for skill, _ in entries)):
        raise ValueError("Changed catalog or unavailable skill")
    chosen = [(skill, row) for skill, row in entries if not on_demand or skill.name == requested]
    prompts = [{
        "name": skill.name, "title": skill.title, "tool": skill.public_name, "instruction": skill.instruction,
    } for skill, _ in chosen]
    return Selection(_canonical({"version": VERSION, "requested": requested, "skills": prompts}),
                     tuple(row for _, row in chosen))
