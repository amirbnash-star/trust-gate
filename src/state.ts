/* Counts how many times the current turn's answer has been sent back, so revisions are capped. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface State { turn: string; blocks: number }

const file = (dir: string, session: string) => join(dir, 'state', session.replace(/[^A-Za-z0-9_-]/g, '_') + '.json');

export function getBlocks(dir: string, session: string, turn: string): number {
  const f = file(dir, session);
  if (!existsSync(f)) return 0;
  try {
    const s = JSON.parse(readFileSync(f, 'utf8')) as State;
    return s.turn === turn ? s.blocks : 0;
  } catch {
    return 0;
  }
}

export function setBlocks(dir: string, session: string, turn: string, blocks: number): void {
  mkdirSync(join(dir, 'state'), { recursive: true });
  writeFileSync(file(dir, session), JSON.stringify({ turn, blocks }), { mode: 0o600 });
}
