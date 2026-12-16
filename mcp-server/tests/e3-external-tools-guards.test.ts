import { describe, expect, it } from 'vitest';

import { checkDangerousCommand } from '../src/external/tool-guards.js';

describe('recursive rm guard without a force flag', () => {
  it.each([
    ['-r and POSIX root', ['-r', '/']],
    ['-R and a system path', ['-R', '/etc']],
    ['long --recursive and a drive root', ['--recursive', 'C:\\']],
    ['-r and a parent escape', ['-r', '../outside']],
    ['lower-case long-lived option cluster', ['-rrrrrrrrr', '/']],
    ['upper-case long-lived option cluster', ['-RRRRRRRRRR', '/']],
    ['mixed long-lived cluster', ['-fRfRfRfRfR', '..']],
    ['separate recursive flags without force', ['-R', '-v', '/']],
  ])('blocks %s', (_label, args) => {
    const decision = checkDangerousCommand('rm', args);
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toContain('Blocked by the runtime safety guard');
  });

  it('still allows recursive deletion confined to a workspace-relative path', () => {
    for (const args of [
      ['-r', 'build'],
      ['-R', 'build/cache'],
      ['-rf', 'build'],
      ['--recursive', 'build'],
      ['-rf', 'build/nested'],
    ]) {
      expect(checkDangerousCommand('rm', args).blocked, args.join(' ')).toBe(false);
    }
  });

  it('still blocks the existing forced recursive root forms', () => {
    for (const args of [['-rf', '/'], ['-fr', '/'], ['--recursive', '--force', '/'], ['-r', '-f', '/']]) {
      expect(checkDangerousCommand('rm', args).blocked, args.join(' ')).toBe(true);
    }
  });
});
