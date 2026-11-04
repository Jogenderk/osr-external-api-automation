/** Minimal JSONPath: $, .key, ['key'], [0], [-1], [*], .*, and the filter [?(@.key=='value')] (always yields a list) */
export function tokenize(path) {
  if (!path.startsWith('$')) throw new Error(`JSONPath must start with $: ${path}`);
  const tokens = [];
  const re = /\[\?\(@\.([A-Za-z0-9_$-]+)\s*==\s*(?:'([^']*)'|"([^"]*)"|(true|false|-?\d+(?:\.\d+)?))\)\]|\.\*|\.([A-Za-z0-9_\-$@]+)|\[(\*)\]|\[(-?\d+)\]|\['([^']*)'\]|\["([^"]*)"\]/y;
  re.lastIndex = 1;
  while (re.lastIndex < path.length) {
    const m = re.exec(path);
    if (!m) throw new Error(`Invalid JSONPath near position ${re.lastIndex}: ${path}`);
    if (m[1] !== undefined) tokens.push({ filter: { key: m[1], value: m[2] ?? m[3] ?? JSON.parse(m[4]) } });
    else if (m[0] === '.*' || m[6] === '*') tokens.push({ wildcard: true });
    else if (m[5] !== undefined) tokens.push({ key: m[5] });
    else if (m[7] !== undefined) tokens.push({ index: Number(m[7]) });
    else tokens.push({ key: m[8] ?? m[9] });
  }
  return tokens;
}

/** Returns { found, value }. Wildcards produce an array of all matches. */
export function query(data, path) {
  let nodes = [data];
  let multi = false;
  for (const t of tokenize(path)) {
    const next = [];
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      if (t.filter) {
        multi = true;
        if (Array.isArray(n)) next.push(...n.filter((el) => el !== null && typeof el === 'object' && el[t.filter.key] === t.filter.value));
      } else if (t.wildcard) {
        multi = true;
        if (Array.isArray(n)) next.push(...n);
        else if (typeof n === 'object') next.push(...Object.values(n));
      } else if ('index' in t) {
        if (Array.isArray(n)) {
          const v = n[t.index < 0 ? n.length + t.index : t.index];
          if (v !== undefined) next.push(v);
        }
      } else if (typeof n === 'object' && t.key in n) {
        next.push(n[t.key]);
      }
    }
    nodes = next;
  }
  if (multi) return { found: true, value: nodes };
  return nodes.length ? { found: true, value: nodes[0] } : { found: false, value: undefined };
}
