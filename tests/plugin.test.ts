import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const json = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));

describe('Claude Code plugin', () => {
  it('keeps the plugin, MCP registry and npm versions in sync', () => {
    const { version } = json('package.json');
    expect(json('plugins/querydig/.claude-plugin/plugin.json').version).toBe(version);
    expect(json('server.json').version).toBe(version);
  });

  it('lists the plugin in the repo marketplace', () => {
    const m = json('.claude-plugin/marketplace.json');
    expect(m.plugins.map((p: { name: string; source: string }) => [p.name, p.source])).toContainEqual(['querydig', './plugins/querydig']);
  });

  it('starts the querydig MCP server and runs the after-edit hook', () => {
    expect(json('plugins/querydig/.mcp.json').mcpServers.querydig.args).toContain('mcp');
    const hook = json('plugins/querydig/hooks/hooks.json').hooks.PostToolUse[0];
    expect(hook.matcher).toMatch(/Edit/);
    expect(hook.hooks[0].command).toContain('after-edit.mjs');
  });
});
