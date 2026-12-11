/**
 * A line-based reader for GitHub Actions workflow files. It finds each job, its runs-on and the
 * few keys the migration needs, and edits single lines in place, so comments, quoting and layout
 * survive. It does not parse all of YAML: a shape it does not recognize is reported, never guessed.
 */

export const indentOf = (line) => line.length - line.trimStart().length;
export const isBlank = (line) => /^\s*(#.*)?$/.test(line);

/** Split `value   # comment` at the first # outside quotes. */
export function splitComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) return { value: text.slice(0, i).trimEnd(), comment: text.slice(i) };
  }
  return { value: text.trimEnd(), comment: '' };
}

export const unquote = (s) => {
  const t = s.trim();
  return (t.startsWith('"') && t.endsWith('"') && t.length > 1) || (t.startsWith("'") && t.endsWith("'") && t.length > 1) ? t.slice(1, -1) : t;
};

/** Items of a one-line flow sequence `[a, "b", c]`, or null when it is not one. */
export function flowItems(value) {
  const t = value.trim();
  if (!t.startsWith('[') || !t.endsWith(']')) return null;
  const inner = t.slice(1, -1);
  const items = [];
  let quote = null;
  let depth = 0;
  let current = '';
  for (const c of inner) {
    if (quote) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === '{' || c === '[') {
      depth++;
      current += c;
    } else if (c === '}' || c === ']') {
      depth--;
      current += c;
    } else if (c === ',' && depth === 0) {
      items.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim()) items.push(current);
  return items.map((i) => unquote(i));
}

export function readJobs(lines) {
  const jobsAt = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
  if (jobsAt === -1) return [];
  let jobIndent = null;
  const starts = [];
  let sectionEnd = lines.length;
  for (let i = jobsAt + 1; i < lines.length; i++) {
    if (isBlank(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (jobIndent === null) {
      if (ind === 0) return [];
      jobIndent = ind;
    }
    if (ind < jobIndent) {
      sectionEnd = i;
      break;
    }
    if (ind === jobIndent) {
      const m = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_][A-Za-z0-9_-]*):\s*(#.*)?$/.exec(lines[i]);
      if (m) starts.push({ id: unquote(m[1]), start: i });
    }
  }
  return starts.map((s, n) => {
    const end = n + 1 < starts.length ? starts[n + 1].start : sectionEnd;
    return readJob(lines, s.id, s.start, end);
  });
}

function readJob(lines, id, start, end) {
  let keyIndent = null;
  const keys = {};
  for (let i = start + 1; i < end; i++) {
    if (isBlank(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (keyIndent === null) keyIndent = ind;
    if (ind !== keyIndent) continue;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(lines[i]);
    if (m && !(m[1] in keys)) keys[m[1]] = { line: i, rest: m[2] };
  }
  const job = { id, start, end, keyIndent: keyIndent ?? 0, keys };
  job.name = keys.name ? unquote(splitComment(keys.name.rest).value) : null;
  job.uses = Boolean(keys.uses);
  job.environment = Boolean(keys.environment);
  job.runsOn = keys['runs-on'] ? readRunsOn(lines, job, keys['runs-on']) : null;
  return job;
}

function readRunsOn(lines, job, key) {
  const { value, comment } = splitComment(key.rest.replace(/^\s+/, ''));
  const base = { line: key.line, comment };
  if (value) {
    if (value.includes('${{')) {
      const m = /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(value);
      return { ...base, form: 'expression', matrixKey: m ? m[1] : null, raw: value };
    }
    if (value.startsWith('[')) {
      const items = flowItems(value);
      return items ? { ...base, form: 'flow', items } : { ...base, form: 'unsupported', raw: value };
    }
    if (value.startsWith('{') || value.startsWith('|') || value.startsWith('>')) return { ...base, form: 'unsupported', raw: value };
    return { ...base, form: 'scalar', items: [unquote(value)] };
  }
  let i = key.line + 1;
  while (i < job.end && isBlank(lines[i])) i++;
  if (i >= job.end || indentOf(lines[i]) <= job.keyIndent) return { ...base, form: 'unsupported', raw: '' };
  const itemIndent = indentOf(lines[i]);
  if (!/^\s*-\s+/.test(lines[i])) return { ...base, form: 'group', raw: lines[i].trim() };
  const itemLines = [];
  const items = [];
  for (; i < job.end; i++) {
    if (isBlank(lines[i])) continue;
    if (indentOf(lines[i]) !== itemIndent || !/^\s*-\s+/.test(lines[i])) break;
    const text = splitComment(lines[i].replace(/^\s*-\s+/, '')).value;
    if (!text || text.includes('${{') || text.startsWith('{') || text.startsWith('[')) return { ...base, form: 'unsupported', raw: lines[i].trim() };
    itemLines.push(i);
    items.push(unquote(text));
  }
  return { ...base, form: 'block', items, itemLines, itemIndent };
}

/**
 * The matrix entries a `${{ matrix.KEY }}` runs-on can take, as editable spots:
 * { line, index, text (the entry), kind: 'flow' | 'item' | 'scalar' }.
 */
export function matrixEntries(lines, job, key) {
  const entries = [];
  const matrixAt = (() => {
    for (let i = job.start + 1; i < job.end; i++) if (/^\s*matrix:\s*(#.*)?$/.test(lines[i])) return i;
    return -1;
  })();
  if (matrixAt === -1) return entries;
  const matrixIndent = indentOf(lines[matrixAt]);
  const keyRe = new RegExp(`^(\\s*(?:-\\s+)?)${key.replace(/[^A-Za-z0-9_-]/g, '')}:\\s*(.*)$`);
  for (let i = matrixAt + 1; i < job.end; i++) {
    if (isBlank(lines[i])) continue;
    if (indentOf(lines[i]) <= matrixIndent) break;
    const m = keyRe.exec(lines[i]);
    if (!m) continue;
    const { value } = splitComment(m[2]);
    if (value === '') {
      const itemIndent = (() => {
        let j = i + 1;
        while (j < job.end && isBlank(lines[j])) j++;
        return j < job.end ? indentOf(lines[j]) : -1;
      })();
      for (let j = i + 1; j < job.end; j++) {
        if (isBlank(lines[j])) continue;
        if (indentOf(lines[j]) !== itemIndent || !/^\s*-\s+/.test(lines[j])) break;
        const text = splitComment(lines[j].replace(/^\s*-\s+/, '')).value;
        entries.push({ line: j, kind: 'item', text: unquote(text) });
      }
    } else if (value.startsWith('[')) {
      const items = flowItems(value);
      if (items) items.forEach((text, index) => entries.push({ line: i, index, kind: 'flow', text }));
    } else entries.push({ line: i, kind: 'scalar', text: unquote(value) });
  }
  return entries;
}

/** Rewrite one matrix entry's text on its line. */
export function rewriteMatrixEntry(line, entry, to) {
  if (entry.kind === 'flow') {
    const { value, comment } = splitComment(line);
    const open = value.indexOf('[');
    const close = value.lastIndexOf(']');
    const items = flowItems(value.slice(open, close + 1)).map((t, i) => (i === entry.index ? to : t));
    return `${value.slice(0, open)}[${items.join(', ')}]${comment ? ` ${comment}` : ''}`;
  }
  const { comment } = splitComment(line);
  const head = entry.kind === 'item' ? /^(\s*-\s+)/.exec(line)[1] : /^(\s*(?:-\s+)?[A-Za-z0-9_-]+:\s*)/.exec(line)[1];
  return `${head}${to}${comment ? ` ${comment}` : ''}`;
}

const DEPLOY_NAME = /\b(deploy|deployment|release|publish|promote|rollout|ship)\b/i;
const DEPLOY_STEP = [
  /\b(npm|pnpm|yarn)\s+publish\b/,
  /\btwine\s+upload\b/,
  /\bdocker\s+push\b/,
  /\bgh\s+release\s+(create|upload)\b/,
  /\bcargo\s+publish\b/,
  /\bterraform\s+apply\b/,
  /\bpulumi\s+up\b/,
  /\bkubectl\s+(apply|rollout)\b/,
  /\bhelm\s+(upgrade|install)\b/,
  /\bvercel\b.*--prod\b/,
  /\bfastlane\b/,
  /\bsemantic-release\b/,
  /\bgcloud\s+.*\bdeploy\b/,
  /\baws\s+.*\b(deploy|update-function-code)\b/,
  /\bpush:\s*true\b/,
  /uses:\s*\S*(deploy|publish|release)\S*/i,
];

/** Why a job should stay where it is because it ships something, or null. */
export function deployReason(lines, job) {
  if (job.environment) return 'uses a protected environment';
  const label = `${job.id} ${job.name ?? ''}`;
  if (DEPLOY_NAME.test(label.replace(/[-_]/g, ' '))) return 'looks like a deploy or release job';
  for (let i = job.start + 1; i < job.end; i++) {
    const text = splitComment(lines[i]).value;
    if (DEPLOY_STEP.some((re) => re.test(text))) return `a step ships something (${text.trim().slice(0, 60)})`;
  }
  return null;
}
