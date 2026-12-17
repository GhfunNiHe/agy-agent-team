import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLUGIN_VERSION, UI_NAME } from '../src/ui/contract.js';

const roles = {
  'team-worker': ['read_file', 'edit_file', 'write_file', 'run_command', 'send_message'],
  'team-reviewer': ['read_file', 'run_command', 'send_message'],
} as const;

/** A fixed model key, whether the YAML key is bare or quoted with either quote style. */
const fixedModelKey = /^[ \t]*(?:model|"model"|'model')[ \t]*:/m;

function fixture(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

describe('Antigravity plugin configuration', () => {
  it('fits the complete team protocol within the host Skill body limit', () => {
    const skill = fixture('skills/agent-team/SKILL.md');
    const header = /^---\n[\s\S]+?\n---\n/.exec(skill)?.[0];
    expect(header).toBeDefined();
    const body = skill.slice(header!.length);
    const skillBytes = readFileSync(new URL('../../skills/agent-team/SKILL.md', import.meta.url));
    expect(skillBytes.byteLength).toBeLessThan(10_000);
    // Keep margin even if a Windows checkout converts every newline to CRLF.
    expect(Buffer.byteLength(skill.replace(/\n/g, '\r\n'), 'utf8')).toBeLessThan(10_000);
    expect(body).toContain('artifact_paths');
    expect(body).toContain('## Plan-before-execution approval');
    expect(body).toContain('## Pixel avatar topology');
    expect(body).toContain('## Troubleshooting');
    expect(body).toContain('unconfirmed_wakes');
    expect(body).toMatch(/never sleep, busy-wait or poll/);
    const waitLine = body.split('\n').find((line) => line.startsWith('- **Wait**:'));
    expect(waitLine).toBeDefined();
    expect(waitLine).toContain('For automatic wakeup, end your turn only when the server reports a healthy `team-wake` consumer, this board\'s Lead is bound, alerts/gaps (incl. `unconfirmed_wakes`) handled, and only waiting remains');
    expect(waitLine).toContain('no host timers, alarms or scheduled checks as fallback; never sleep, busy-wait or poll');
    expect(waitLine).toContain('Explicit user-requested scheduled tasks remain.');
    expect(waitLine).toContain('Otherwise/degraded use `team_external_wait` (`any`/`all`, 120s default/170s max); handle alerts/gaps; may return immediately; no busy-poll.');
    expect(waitLine).not.toContain('keep polling');
    expect(waitLine).not.toContain('Never use host timers');
    expect(body).toContain('requested or inherited model');
    expect(body).toContain('Same-model construction and review stay separate');
    expect(body).toContain('origin/variable pairs explicitly configured globally');
    expect(body).toContain('workspace-relative file paths');
    expect(body).toContain('installed CLI fallback entry');
    expect(body).toContain('`team_plan_get` (read-only)');
    expect(fixture('skills/agent-team/references/ui-and-avatars.md').trim().length).toBeGreaterThan(0);
    expect(fixture('skills/agent-team/references/hooks-and-cli.md').trim().length).toBeGreaterThan(0);
  });

  it.each(Object.entries(roles))('%s uses only native tools in its allowlist', (name, expected) => {
    const frontmatter = /^---\n([\s\S]+?)\n---(?:\n|$)/.exec(fixture(`agents/${name}.md`))?.[1];
    expect(frontmatter).toBeDefined();
    const toolsBlock = /^tools:[ \t]*\n((?:[ \t]+[^\n]+\n)+)/m.exec(frontmatter!)?.[1];
    expect(toolsBlock?.trimEnd().split('\n').map((line) => line.trim().replace(/^- +/, ''))).toEqual(expected);
    expect(frontmatter).toMatch(/^inheritMcp: true$/m);
    expect(frontmatter).toMatch(/^subagent: true$/m);
    expect(frontmatter).toMatch(/^mainAgent: false$/m);
    expect(frontmatter).toMatch(/^commandExecutionPolicy: sandbox$/m);
  });

  it.each(Object.keys(roles))('%s leaves model choice to host inheritance', (name) => {
    const frontmatter = /^---\n([\s\S]+?)\n---(?:\n|$)/.exec(fixture(`agents/${name}.md`))?.[1];
    expect(frontmatter).toBeDefined();
    expect(frontmatter).not.toMatch(fixedModelKey);
  });

  it('recognizes plain, double-quoted and single-quoted frontmatter model keys', () => {
    for (const line of ['model: flash', '"model": inherit', "'model': flash", '  "model": flash']) {
      expect(line).toMatch(fixedModelKey);
    }
  });

  it('assigns each audited call to one PreToolUse decision handler', () => {
    const config: Record<string, { PreToolUse?: { matcher: string; hooks: { command: string }[] }[] }> =
      JSON.parse(fixture('hooks.json'));
    const pre = Object.values(config).flatMap((group) => group.PreToolUse ?? []);
    const commandsFor = (tool: string) => pre.filter(({ matcher }) => new RegExp(matcher).test(tool))
      .flatMap(({ hooks }) => hooks.map(({ command }) => command));
    for (const tool of ['edit_file', 'write_file', 'call_mcp_tool', 'mcp_agent-team_task-board_team_plan_decide']) {
      expect(commandsFor(tool)).toEqual(['node ./dist/hooks/check-write-scope.js']);
    }
    expect(commandsFor('read_file')).toEqual(['node ./dist/hooks/track-activity.js --pre-tool-use']);
    expect(commandsFor('not_related_write_file')).toEqual([]);
    expect(commandsFor('mcp_rein1t--agent-team_task-board_team_plan_decide')).toEqual(['node ./dist/hooks/check-write-scope.js']);
    for (const plugin of ['agent-team', 'rein1t--agent-team']) {
      for (const tool of ['team_task_update', 'team_external_message']) {
        expect(commandsFor(`mcp_${plugin}_task-board_${tool}`)).toEqual(['node ./dist/hooks/track-activity.js --pre-tool-use']);
      }
    }
    for (const server of ['domush--agent-team_task-board', 'rein1t--agent-team-extra_task-board',
      'rein1t--rein1t--agent-team_task-board', 'rein1t--agent-team_task-board-test', 'Rein1t--agent-team_task-board']) {
      for (const tool of ['team_plan_decide', 'team_task_update', 'team_external_message']) {
        expect(commandsFor(`mcp_${server}_${tool}`)).toEqual([]);
      }
    }
    for (const tool of ['team_plan_decide', 'team_task_update', 'team_external_message']) {
      expect(commandsFor(`mcp_rein1t--agent-team_task-board_${tool}_like`)).toEqual([]);
      expect(commandsFor(`prefix_mcp_rein1t--agent-team_task-board_${tool}`)).toEqual([]);
    }
  });

  it('registers the App Sidecar without a shell and a Lead lifecycle hook', () => {
    expect(JSON.parse(fixture('sidecars/team-wake/sidecar.json'))).toMatchObject({
      command: 'node', args: ['index.mjs'], restart_policy: 'always',
    });
    expect(JSON.parse(fixture('hooks.json'))['activity-tracking'].SessionStart).toEqual([
      { type: 'command', command: 'node ./dist/hooks/track-activity.js', timeout: 5 },
    ]);
  });

  it('keeps the installed entrypoint with four eager board tools and lazy management and UI tools', () => {
    const { mcpServers } = JSON.parse(fixture('mcp_config.json'));
    const server = mcpServers['task-board'];
    expect(server.args).toEqual(['${PLUGIN_ROOT}/dist/mcp-server/index.js']);
    expect(server.env.AGENT_TEAM_PLUGIN_VERSION).toBe(PLUGIN_VERSION);
    const eager = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'];
    for (const name of eager) expect(server.tools[name]).toEqual({ eager: true });
    for (const [name, settings] of Object.entries(server.tools)) {
      expect(settings).toEqual({ eager: eager.includes(name) });
    }
  });

  it('leaves no .tmp* scratch files in the repository root', () => {
    const leftovers = readdirSync(new URL('../../', import.meta.url), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith('.tmp'))
      .map(entry => entry.name);
    expect(leftovers).toEqual([]);
  });

  it('keeps the Agent Team plugin identity and page title', () => {
    const plugin = JSON.parse(fixture('plugin.json')) as Record<string, unknown>;
    expect(plugin).toMatchObject({ name: 'agent-team', displayName: 'Agent Team', logo: 'assets/logo.png' });
    const html = fixture('mcp-server/ui/task-board.html');
    expect(/<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim()).toBe('Agent Team');
    expect(UI_NAME).toBe('Agent Team');
  });

  it('keeps package.json, plugin.json, README.md, and PLUGIN_VERSION synchronized', () => {
    const pkg = JSON.parse(fixture('package.json')) as { version: string };
    const plugin = JSON.parse(fixture('plugin.json')) as { version: string };
    const readme = fixture('README.md');
    expect(pkg.version).toBe(PLUGIN_VERSION);
    expect(plugin.version).toBe(PLUGIN_VERSION);
    expect(readme).toContain(`\`${PLUGIN_VERSION}\``);
  });
});
