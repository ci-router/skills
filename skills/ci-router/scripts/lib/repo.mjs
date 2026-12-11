import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UsageError } from './args.mjs';
import { safe } from './format.mjs';
import { readJobs } from './workflow.mjs';

const WORKFLOW_FILE = /\.ya?ml$/i;

export function loadWorkflows(dir, only) {
  const folder = join(dir, '.github', 'workflows');
  if (!existsSync(folder)) throw new UsageError(`no .github/workflows folder in ${safe(resolve(dir))}`);
  const files = readdirSync(folder).filter((f) => WORKFLOW_FILE.test(f) && (!only || f === only)).sort();
  if (only && !files.length) throw new UsageError(`no workflow file ${safe(only)} in .github/workflows`);
  return files.map((file) => {
    const path = join(folder, file);
    const text = readFileSync(path, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    return { file, path, eol, lines, jobs: readJobs(lines) };
  });
}

