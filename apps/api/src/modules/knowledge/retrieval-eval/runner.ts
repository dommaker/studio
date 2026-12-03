import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type {
  RetrievalEvalMetrics,
  RetrievalEvalReport,
  RetrievalEvalRunRecord,
  RunRetrievalEvalOptions,
} from './types.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const EMPTY_HASH = crypto.createHash('sha256').update('missing').digest('hex');

function digest(value: crypto.BinaryLike): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashTree(root: string): string {
  if (!fs.existsSync(root)) return EMPTY_HASH;
  const entries: string[] = [];
  function visit(current: string): void {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      entries.push(`link:${fs.readlinkSync(current)}`);
      return;
    }
    if (stat.isFile()) {
      entries.push(`file:${digest(fs.readFileSync(current))}`);
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(current, entry.name);
      entries.push(`path:${path.relative(root, child).split(path.sep).join('/')}`);
      visit(child);
    }
  }
  visit(root);
  return digest(entries.join('\n'));
}

function hashFile(file: string): string {
  return fs.existsSync(file) ? digest(fs.readFileSync(file)) : EMPTY_HASH;
}

function findPackageVersion(start: string, expectedName?: string): string {
  let current = start;
  for (;;) {
    const file = path.join(current, 'package.json');
    if (fs.existsSync(file)) {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string };
      if ((!expectedName || pkg.name === expectedName) && pkg.version) return pkg.version;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Unable to determine package version${expectedName ? ` for ${expectedName}` : ''}`);
}

function studioVersion(): string {
  return findPackageVersion(MODULE_DIR, '@dommaker/studio');
}

function harnessVersion(): string {
  const require = createRequire(import.meta.url);
  return findPackageVersion(path.dirname(require.resolve('@dommaker/harness')), '@dommaker/harness');
}

function runnerVersion(): string {
  const runnerSource = path.join(MODULE_DIR, 'runner.ts');
  let codeHash: string;
  if (fs.existsSync(runnerSource)) {
    const apiSrc = path.join(MODULE_DIR, '..', '..', '..');
    const repoRoot = path.join(apiSrc, '..', '..', '..');
    codeHash = digest([
      hashTree(apiSrc),
      hashTree(path.join(repoRoot, 'packages', 'studio-shared', 'src')),
    ].join('\n'));
  } else {
    codeHash = hashFile(fileURLToPath(import.meta.url));
  }
  return `1+${codeHash.slice(0, 16)}`;
}

function copyIfExists(source: string, destination: string): void {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true });
}

function readSuccessfulRun(rootDir: string, signature: string, startedAt: string): RetrievalEvalReport | undefined {
  const file = path.join(rootDir, 'retrieval-evals', 'runs.jsonl');
  if (!fs.existsSync(file)) return undefined;
  const utcDate = startedAt.slice(0, 10);
  const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as RetrievalEvalRunRecord);
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.status === 'succeeded'
      && record.inputSignature === signature
      && record.startedAt.slice(0, 10) === utcDate) {
      return { ...record, skipped: true };
    }
  }
  return undefined;
}

function appendRun(rootDir: string, report: RetrievalEvalRunRecord): void {
  const dir = path.join(rootDir, 'retrieval-evals');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'runs.jsonl'), JSON.stringify(report) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function workerCommand(inputFile: string): { command: string; args: string[] } {
  const developmentCli = path.join(MODULE_DIR, '..', '..', '..', 'cli', 'studio-cli.ts');
  if (fs.existsSync(developmentCli)) {
    const require = createRequire(import.meta.url);
    return {
      command: process.execPath,
      args: [require.resolve('tsx/cli'), developmentCli, 'knowledge-eval-worker', inputFile],
    };
  }
  return {
    command: process.execPath,
    args: [process.argv[1], 'knowledge-eval-worker', inputFile],
  };
}

async function executeWorker(inputFile: string, isolatedRoot: string): Promise<RetrievalEvalMetrics> {
  const { command, args } = workerCommand(inputFile);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        ...process.env,
        HOME: path.join(isolatedRoot, 'home'),
        STUDIO_HOME: isolatedRoot,
        STUDIO_DATA_DIR: path.join(isolatedRoot, 'data'),
        STUDIO_EVENTS_FILE: path.join(isolatedRoot, 'logs', 'studio-events.jsonl'),
        STUDIO_PROMPT_OVERRIDES_DIR: path.join(isolatedRoot, 'prompt-overrides'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Retrieval eval worker timed out after 10 minutes'));
    }, 600_000);
    child.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(`Retrieval eval worker failed (${code ?? 'no exit code'}): ${stderr.trim() || stdout.trim() || 'unknown worker error'}`));
    });
  });

  const outputFile = path.join(isolatedRoot, 'worker-output.json');
  const output = JSON.parse(fs.readFileSync(outputFile, 'utf8')) as { metrics?: RetrievalEvalMetrics; error?: string };
  if (output.error) throw new Error(output.error);
  if (!output.metrics) throw new Error('Retrieval eval worker returned no metrics');
  return output.metrics;
}

export async function runRetrievalEval(options: RunRetrievalEvalOptions = {}): Promise<RetrievalEvalReport> {
  const rootDir = path.resolve(options.rootDir ?? process.env.STUDIO_HOME ?? path.join(os.homedir(), '.studio'));
  const startedAt = new Date().toISOString();
  const report: RetrievalEvalRunRecord = {
    runId: crypto.randomUUID(),
    status: 'failed',
    startedAt,
    finishedAt: startedAt,
    inputSignature: digest('uninitialized'),
    knowledgeHash: EMPTY_HASH,
    caseSetHash: EMPTY_HASH,
    snapshotsHash: EMPTY_HASH,
    promptOverridesHash: EMPTY_HASH,
    runnerVersion: 'unknown',
    studioVersion: 'unknown',
    harnessVersion: 'unknown',
  };
  let isolatedRoot: string | undefined;

  try {
    report.knowledgeHash = hashTree(path.join(rootDir, 'knowledge'));
    report.caseSetHash = hashFile(path.join(rootDir, 'retrieval-evals', 'cases.json'));
    report.snapshotsHash = hashTree(path.join(rootDir, 'snapshots'));
    const promptOverridesDir = process.env.STUDIO_PROMPT_OVERRIDES_DIR ?? path.join(rootDir, 'prompt-overrides');
    report.promptOverridesHash = hashTree(promptOverridesDir);
    report.runnerVersion = runnerVersion();
    report.studioVersion = studioVersion();
    report.harnessVersion = harnessVersion();
    report.inputSignature = digest(JSON.stringify({
      knowledgeHash: report.knowledgeHash,
      caseSetHash: report.caseSetHash,
      snapshotsHash: report.snapshotsHash,
      promptOverridesHash: report.promptOverridesHash,
      runnerVersion: report.runnerVersion,
      studioVersion: report.studioVersion,
      harnessVersion: report.harnessVersion,
    }));

    if (!options.force) {
      const previous = readSuccessfulRun(rootDir, report.inputSignature, startedAt);
      if (previous) return previous;
    }

    isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-retrieval-eval-worker-'));
    copyIfExists(path.join(rootDir, 'knowledge'), path.join(isolatedRoot, 'knowledge'));
    copyIfExists(path.join(rootDir, 'snapshots'), path.join(isolatedRoot, 'snapshots'));
    copyIfExists(promptOverridesDir, path.join(isolatedRoot, 'prompt-overrides'));
    copyIfExists(
      path.join(rootDir, 'retrieval-evals', 'cases.json'),
      path.join(isolatedRoot, 'retrieval-evals', 'cases.json'),
    );
    const inputFile = path.join(isolatedRoot, 'worker-input.json');
    fs.writeFileSync(inputFile, JSON.stringify({ rootDir: isolatedRoot }));
    report.metrics = await executeWorker(inputFile, isolatedRoot);
    report.status = 'succeeded';
  } catch (error) {
    report.status = 'failed';
    report.error = error instanceof Error ? error.message : String(error);
    delete report.metrics;
  } finally {
    if (isolatedRoot) fs.rmSync(isolatedRoot, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
  }

  appendRun(rootDir, report);
  return report;
}
