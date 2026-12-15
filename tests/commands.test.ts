/* The slash commands are instructions to Claude, so check what they tell it to run. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTurn } from '../src/transcript';

const command = (name: string) => readFileSync(join(__dirname, '../plugin/commands', name + '.md'), 'utf8');

/** The rule check.md gives for quoting a path: single quotes, with each ' inside written as '\''. */
const quote = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;

/** The node command a slash command tells Claude to run, with `<file>` filled in. */
function nodeLine(doc: string, file = ''): string {
  const m = doc.match(/`(node "\$\{CLAUDE_PLUGIN_ROOT\}[^`]*)`/);
  if (!m) throw new Error('no node command found');
  return m[1]!.replace("'<file>'", quote(file)).replace('$ARGUMENTS', '').replace('${CLAUDE_PLUGIN_ROOT}', '/plugin');
}

/** A transcript in which Claude ran `cmd` through Bash, then summarised the result. */
const transcriptRunning = (cmd: string) => [
  { uuid: 'p1', message: { role: 'user', content: [{ type: 'text', text: 'check my paper' }] } },
  { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: cmd } }] } },
  { message: { role: 'user', content: [{ type: 'tool_result', content: 'Report: paper.md.citation-report.md' }] } },
  { message: { role: 'assistant', content: [{ type: 'text', text: 'Smith et al., 2019 was not found.' }] } },
].map((l) => JSON.stringify(l)).join('\n');

describe('/trust-gate:check', () => {
  it('tells Claude how to quote a path that contains a single quote', () => {
    expect(command('check')).toContain(`'\\''`);
  });

  it.each(["Amir's paper.md", 'plain.md', 'two words.bib', `it's "done" $(rm -rf x) \`y\`.txt`])(
    'passes %s to the checker as one argument, unchanged', (file) => {
      const args = nodeLine(command('check'), file).replace(/^node "\/plugin\/dist\/trust-gate\.mjs" /, '');
      // printf repeats its format once per argument, so exactly one <…> means exactly one argument.
      const out = execFileSync('bash', ['-c', `printf '<%s>' ${args}`], { encoding: 'utf8' });
      expect(out).toBe(`<--check><${file}>`);
    });
});

describe('the Stop hook skips turns that ran a Trust Gate command', () => {
  it.each(['check', 'trust-report'])('recognises the command in /trust-gate:%s', (name) => {
    const cmd = nodeLine(command(name), 'paper.md').replace('/plugin', '/home/u/.claude/plugins/trust-gate');
    expect(readTurn(transcriptRunning(cmd)).ranTrustGate).toBe(true);
  });

  it('does not skip a turn that ran something else', () => {
    expect(readTurn(transcriptRunning('node build.mjs --check')).ranTrustGate).toBe(false);
  });
});
