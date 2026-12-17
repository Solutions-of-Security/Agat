"""Reproduce marker extraction with the grammar recorded by the live harness."""
import re


def citation_markers(output, retrieval, files):
    # The source list is pinned before inference. Never let an answer select
    # the more permissive historical grammar by stripping its format field.
    if 'apps/coordinator/src/knowledge-attempts.ts' not in files:
        if 'citationSyntax' in retrieval:
            raise ValueError("Unexpected citation syntax on legacy evidence")
        return list(dict.fromkeys(re.findall(r'\[(K[0-9]+)\]', output)))
    if retrieval.get('citationSyntax') != 'grouped.v1':
        raise ValueError("Unknown citation syntax")
    groups = re.findall(r'\[K[0-9]+(?:[ \t]*[,/][ \t]*K[0-9]+)*\]', output)
    return list(dict.fromkeys(marker for group in groups for marker in re.findall(r'K[0-9]+', group)))
