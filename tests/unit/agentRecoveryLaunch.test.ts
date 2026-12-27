import { expect, it, vi } from 'vitest';
import { createAgentResumeRecovery, type ResumeRecoveryDependencies } from '../../src/lib/agentResumeRecovery';
import { buildAgentRecoveryLaunch, matchesCodexListSource, recoveredSessionMarker } from '../../src/components/terminal/terminalLaunchParams';

const oldId = '11111111-1111-4111-8111-111111111111';
const newId = '22222222-2222-4222-8222-222222222222';
const conflict = {kind:'claude',agentSessionId:oldId,ownerSessionId:'owner'};
function setup(overrides: Partial<ResumeRecoveryDependencies> = {}) {
  const deps: ResumeRecoveryDependencies = {
    ownerPresent: vi.fn().mockResolvedValue(true),ownerVisible:()=>true,ownerWorking:()=>true,
    openOwner:vi.fn(),confirmStop:vi.fn().mockResolvedValue(false),stopOwner:vi.fn().mockResolvedValue(undefined),
    resume:vi.fn().mockResolvedValue(undefined),fresh:vi.fn().mockResolvedValue(undefined),reopened:vi.fn(),...overrides,
  };
  return {deps,controller:createAgentResumeRecovery(conflict,deps)};
}
it('VR no stop before delayed confirmation; cancel and concurrent polls do not stop any PTY',async()=>{
  let resolve!:(yes:boolean)=>void;
  const {deps,controller}=setup({confirmStop:()=>new Promise(r=>resolve=r)});
  const action=controller.takeover();
  await vi.waitFor(()=>expect(resolve).toBeDefined(),{timeout:1000});
  await Promise.all([controller.takeover(),controller.ownerEnded(),controller.fresh()]);
  expect(deps.stopOwner).not.toHaveBeenCalled();
  resolve(false);await action;
  expect(deps.stopOwner).not.toHaveBeenCalled();expect(deps.resume).not.toHaveBeenCalled();
});
it('VR disappearance during confirmation does not stop a replacement or any unrelated PTY',async()=>{
  let present=true;
  const {deps,controller}=setup({ownerPresent:async()=>present,confirmStop:async()=>{present=false;return true;}});
  await controller.takeover();expect(deps.stopOwner).not.toHaveBeenCalled();expect(deps.resume).toHaveBeenCalledOnce();
});
it('VR stop failure prevents restart and retains manual retry',async()=>{
  const {deps,controller}=setup({confirmStop:async()=>true,stopOwner:vi.fn().mockRejectedValueOnce(Error('stop failed')).mockResolvedValue(undefined)});
  await expect(controller.takeover()).rejects.toThrow('stop failed');expect(deps.resume).not.toHaveBeenCalled();
  await controller.takeover();expect(deps.resume).toHaveBeenCalledOnce();expect(deps.stopOwner).toHaveBeenNthCalledWith(2,'owner');
});
it('VR failed automatic attempt is not repeated by later polls',async()=>{
  const {deps,controller}=setup({ownerPresent:async()=>false,resume:vi.fn().mockRejectedValue(Error('attach failed'))});
  await expect(controller.ownerEnded()).rejects.toThrow('attach failed');
  for(let i=0;i<30;i++)await controller.ownerEnded();expect(deps.resume).toHaveBeenCalledOnce();
});
it('VR disposal while confirmation is pending prevents termination',async()=>{
  let resolve!:(yes:boolean)=>void;
  const {deps,controller}=setup({confirmStop:()=>new Promise(r=>resolve=r)});
  const action=controller.takeover();await vi.waitFor(()=>expect(resolve).toBeDefined(),{timeout:1000});
  controller.dispose();resolve(true);await action;expect(deps.stopOwner).not.toHaveBeenCalled();
});
it.each(['claude','claude-codex','grok','codex'])('VR direct %s recovery retains model/effort and replaces the old id',kind=>{
  const args=kind==='codex'?['resume',oldId,'--model','fake-model']:['--resume',oldId,'--model','fake-model'];
  const result=buildAgentRecoveryLaunch({command:kind+'.exe',args,launchEnv:{MYCMUX_EFFORT:'max'}},kind,newId,false);
  expect(result.args).not.toContain(oldId);expect(result.args).toContain(newId);expect(result.args).toContain('fake-model');expect(result.launchEnv?.MYCMUX_EFFORT).toBe('max');
});
it('VR choosing another existing Claude conversation must remove the short resume flag',()=>{
  const result=buildAgentRecoveryLaunch({command:'claude.exe',args:['-r',oldId,'--model','fake-model']},'claude',newId,false);
  expect(result.args).not.toContain(oldId);expect(result.args).not.toContain('-r');expect(result.args).toContain(newId);
});
it('VR npm Claude recovery must replace its explicit script argv identity',()=>{
  const result=buildAgentRecoveryLaunch({command:'node.exe',args:['C:/fixture/claude-code/cli.js','--resume',oldId]},'claude',newId,true);
  expect(result.args).not.toContain(oldId);expect(result.args).toContain(newId);
});
it('VR direct hybrid recovery must replace its explicit argv identity',()=>{
  const result=buildAgentRecoveryLaunch({command:'claude-codex',args:['--resume',oldId]},'claude-codex',newId,true);
  expect(result.args).not.toContain(oldId);expect(result.args).toContain(newId);
});

// All supported direct launch forms must agree with the recovery selection.
it.each(['claude.cmd', 'claude-codex.cmd', 'grok.cmd', 'CLAUDE.EXE'])(
  'F4 rewrites shim identity for %s', command => {
    const kind = command.toLowerCase().startsWith('grok') ? 'grok' : command.startsWith('claude-codex') ? 'claude-codex' : 'claude';
    const result = buildAgentRecoveryLaunch({command, args: ['--resume=' + oldId, '--model', 'fake-model']}, kind, newId, true);
    expect(result.args).toEqual(['--model', 'fake-model', '--session-id', newId]);
    expect(result.launchEnv?.MYCMUX_SESSION_ID).toBeUndefined();
    expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBeUndefined();
  },
);
it.each(['--resume', '--resume=', '-r', '-r=', '--session-id', '--session-id='])(
  'F4 removes the old identity value for %s', flag => {
    const stale = flag.endsWith('=') ? [flag + oldId] : [flag, oldId];
    const params = {command: 'claude.exe', args: [...stale, '--effort', 'max']};
    const result = buildAgentRecoveryLaunch(params, 'claude', newId, false);
    expect(result.args).toEqual(['--effort', 'max', '--resume', newId]);
    expect(params.args).toEqual([...stale, '--effort', 'max']);
  },
);
it.each(['bash.exe', '/bin/sh', '/bin/zsh', 'pwsh.exe', 'powershell.exe', 'cmd.exe'])(
  'F4 preserves the shell launcher command for %s', command => {
    const args = ['-c', 'source launcher; exec shell'];
    const result = buildAgentRecoveryLaunch({command, args}, 'claude', newId, true);
    expect(result.args).toEqual(args);
    expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe('claude');
    expect(result.launchEnv?.MYCMUX_SESSION_ID).toBeUndefined();
  },
);
it.each(['node.exe', 'bun'])(
  'F4 preserves the package script prefix for %s', command => {
    const script = 'C:/fixture/claude-code/cli.js';
    const result = buildAgentRecoveryLaunch({command, args: [script, '-r=' + oldId, '--model', 'fake-model']}, 'claude', newId, false);
    expect(result.args).toEqual([script, '--model', 'fake-model', '--resume', newId]);
  },
);
it('F4 keeps codex npm script and profile when changing a resume target', () => {
  const result = buildAgentRecoveryLaunch({command: 'node', args: ['C:/fixture/codex/bin/codex.js', 'resume', oldId, '-p', 'sample-profile']}, 'codex', newId, false);
  expect(result.args).toEqual(['C:/fixture/codex/bin/codex.js', 'resume', newId, '-p', 'sample-profile']);
});
it('F4 leaves an unknown interpreter script on the launcher path', () => {
  const params = {command: 'node', args: ['C:/fixture/tool.js', '--resume', oldId]};
  const result = buildAgentRecoveryLaunch(params, 'claude', newId, true);
  expect(result.args).toEqual(params.args);
  expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe('claude');
});

it('F4 replaces a Codex resume target after global profile and directory options', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex.cmd', args: ['-p', 'sample-profile', 'resume', '--no-alt-screen', '-C', 'C:/fixture', oldId, '--model', 'fake-model']}, 'codex', newId, false);
  expect(result.args).toEqual(['resume', newId, '-p', 'sample-profile', '--no-alt-screen', '-C', 'C:/fixture', '--model', 'fake-model']);
});
it('F4 does not confuse a Codex profile named resume with the subcommand', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex', args: ['-p', 'resume', 'resume', oldId]}, 'codex', newId, false);
  expect(result.args).toEqual(['resume', newId, '-p', 'resume']);
});

it('F4 keeps the known Codex helper runtime out of direct agent recovery', () => {
  const params = {command: 'C:/fixture/openai/codex/runtimes/cua_node/node.exe', args: ['C:/fixture/codex.js', '--resume', oldId]};
  const result = buildAgentRecoveryLaunch(params, 'codex', newId, false);
  expect(result.args).toEqual(params.args);
  expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe('codex');
});

it.each([true, false])('F4 replaces Codex last-session selection while preserving its prompt (fresh=%s)', fresh => {
  const params = {command: 'codex', args: ['-p', 'sample-profile', 'resume', '--last', 'sample prompt', '--model', 'fake-model']};
  const result = buildAgentRecoveryLaunch(params, 'codex', newId, fresh);
  const retained = ['-p', 'sample-profile', 'sample prompt', '--model', 'fake-model'];
  expect(result.args).toEqual(fresh ? retained : ['resume', newId, ...retained]);
});
it('F4 removes Codex resume picker filters from a fresh launch', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex.cmd', args: ['resume', '--all', '--include-non-interactive', '--model', 'fake-model']}, 'codex', newId, true);
  expect(result.args).toEqual(['--model', 'fake-model']);
});
it('F4 replaces an explicit Codex target and removes resume picker filters', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex', args: ['resume', '--all', oldId, '--include-non-interactive', '-p', 'sample-profile']}, 'codex', newId, false);
  expect(result.args).toEqual(['resume', newId, '-p', 'sample-profile']);
});
it('F4 replaces a Codex resume target following the option terminator', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex', args: ['resume', '--', oldId, 'sample prompt']}, 'codex', newId, false);
  expect(result.args).toEqual(['resume', newId, '--', 'sample prompt']);
});
it('F4 preserves a Codex prompt that equals a picker flag after the terminator', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex', args: ['resume', '--last', '--', '--all']}, 'codex', newId, true);
  expect(result.args).toEqual(['--', '--all']);
});

it.each([true, false])('F4 puts npm Claude identity before the prompt terminator (fresh=%s)', fresh => {
  const script = 'C:/fixture/claude-code/cli.js';
  const result = buildAgentRecoveryLaunch({command: 'node', args: [script, '--model', 'fake-model', '--', '--resume', oldId]}, 'claude', newId, fresh);
  expect(result.args).toEqual([script, '--model', 'fake-model', fresh ? '--session-id' : '--resume', newId, '--', '--resume', oldId]);
});
it('F4 puts Grok identity before the terminator and preserves flag-like prompt text', () => {
  const result = buildAgentRecoveryLaunch({command: 'grok.cmd', args: ['--', '--session-id=' + oldId]}, 'grok', newId, false);
  expect(result.args).toEqual(['--resume', newId, '--', '--session-id=' + oldId]);
});
it('F4 preserves Codex flag-like prompt text after replacing the resume target', () => {
  const result = buildAgentRecoveryLaunch({command: 'codex', args: ['resume', oldId, '--', '--resume']}, 'codex', newId, false);
  expect(result.args).toEqual(['resume', newId, '--', '--resume']);
});

it.each(['claude', 'claude-codex', 'codex', 'grok'])('retries a %s list resume through the shell without a conflicting launcher target', kind => {
  const args = ['-File', 'launcher.ps1'];
  const launchEnv = { MYCMUX_LAUNCH_KIND: 'list-resume', MYCMUX_LAUNCH_TARGET: kind };
  const result = buildAgentRecoveryLaunch({ command: 'pwsh.exe', args, launchEnv }, kind, oldId, false);
  expect(result.args).toEqual(args);
  expect(result.launchEnv).toMatchObject({
    MYCMUX_LAUNCH_KIND: 'list-resume', MYCMUX_RESUME: kind, MYCMUX_AGENT_KIND: kind, MYCMUX_SESSION_ID: oldId,
  });
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_LAUNCH_TARGET');
  expect(launchEnv.MYCMUX_LAUNCH_TARGET).toBe(kind);
});

const savedSources = [
  '/custom/sessions/rollout-time-' + oldId + '.jsonl',
  'D:\\custom\\sessions\\rollout-time-' + oldId + '.jsonl.zst',
];
it.each(savedSources)('recovers a saved Codex list resume from its own record %s', source => {
  const launchEnv = { MYCMUX_CODEX_LIST_SOURCE: source };
  const result = buildAgentRecoveryLaunch({ command: 'pwsh.exe', args: [], launchEnv }, 'codex', oldId, false);
  expect(result.launchEnv).toMatchObject({
    MYCMUX_LAUNCH_KIND: 'list-resume', MYCMUX_CODEX_LIST_SOURCE: source, MYCMUX_SESSION_ID: oldId,
  });
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_LAUNCH_TARGET');
});

it.each([
  ['codex', newId, savedSources[0]],
  ['claude', oldId, savedSources[1]],
  ['codex', oldId, savedSources[1] + '.bak'],
])('does not reuse an unrelated Codex record when recovering %s %s', (kind, id, source) => {
  const launchEnv = { MYCMUX_CODEX_LIST_SOURCE: source };
  const result = buildAgentRecoveryLaunch({ command: 'pwsh.exe', args: [], launchEnv }, kind, id, false);
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_CODEX_LIST_SOURCE');
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_LAUNCH_KIND');
  expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe(kind);
});

it('does not match a record without a complete Codex ID', () => {
  expect(matchesCodexListSource(undefined, undefined)).toBe(false);
  expect(matchesCodexListSource(savedSources[0], undefined)).toBe(false);
  expect(matchesCodexListSource(savedSources[0], oldId.slice(1))).toBe(false);
});

it.each(['pwsh.exe', 'codex.cmd'])('starts fresh from %s without list flags or the old Codex record', command => {
  const launchEnv = { MYCMUX_LAUNCH_KIND: 'list-resume', MYCMUX_CODEX_LIST_SOURCE: savedSources[1] };
  const result = buildAgentRecoveryLaunch({ command, args: [], launchEnv }, 'codex', newId, true);
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_LAUNCH_KIND');
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_CODEX_LIST_SOURCE');
  expect(result.launchEnv).not.toHaveProperty('MYCMUX_SESSION_ID');
  expect(result.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe(command === 'pwsh.exe' ? 'codex' : undefined);
});

const identityKeys = ['MYCMUX_RESUME', 'MYCMUX_SESSION_ID', 'MYCMUX_AGENT_KIND'];
const stale = { MYCMUX_RESUME: 'claude', MYCMUX_SESSION_ID: oldId, MYCMUX_AGENT_KIND: 'claude' };
it.each(['claude', 'claude-codex', 'codex', 'grok'] as const)('a new %s conversation is never sent as a resume', kind => {
  const direct = buildAgentRecoveryLaunch({ command: kind, args: [], launchEnv: stale }, kind, newId, true);
  const launcher = buildAgentRecoveryLaunch({ command: 'powershell.exe', args: ['-File', 'launcher.ps1'], launchEnv: stale }, kind, newId, true);
  for (const result of [direct, launcher]) for (const key of identityKeys) expect(result.launchEnv).not.toHaveProperty(key);
  expect(direct.args).toEqual(kind === 'codex' ? [] : ['--session-id', newId]);
  expect(launcher.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe(kind);
  // Only an id the CLI was actually given is remembered on the tab.
  expect(recoveredSessionMarker(direct, kind, newId, true).agentSessionId).toBe(kind === 'codex' ? undefined : newId);
  expect(recoveredSessionMarker(launcher, kind, newId, true)).toEqual({ agentKind: kind, agentSessionId: undefined, claudeSessionId: undefined });
  expect(recoveredSessionMarker(launcher, kind, newId, false).agentSessionId).toBe(newId);
});
