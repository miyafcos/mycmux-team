# agent-wire fixtures

- `codex-0.171.0-text.jsonl`: a synthetic Codex app-server exchange (C2A).
- `acp-*.jsonl`: ACP exchanges recorded against the real agents, for the conversation view's ACP port
  (C3a). One JSON object per line: `case` (the probe's case name), `direction` (`send` from mycmux's side,
  `recv` from the agent), `t_ms` (milliseconds since the case started) and `message` (the JSON-RPC message).
  - `acp-gemini-stage0-*`: Antigravity ACP Server 1.5.13 (`agy acp --stdio`), the stage 0 probe.
  - `acp-gemini-1.5.24-*`: Antigravity ACP Server 1.5.24, the C3a first checks (`reject_once`, two
    conversations on one child).
  - `acp-grok-stage0-*`: Grok (`grok agent stdio`), the stage 0 probe, signed out (`session/new` answers
    the authentication error).

What the copies leave out or replace (checked by `tests/test_agent_wire_fixture_redaction.py`):

- The probe's own notes (command lines, working folders, environment names, process output, memory
  samples) and the wall-clock time are left out; only the JSON-RPC lines are kept.
- A user's home folder is `example` (`C:\Users\example\...`).
- Session and item identifiers (UUIDs) are synthetic, the same within one file.
- Every command an agent lists (`availableCommands`, at any depth) is a placeholder (`command-N`): the
  lists include the user's own skills and MCP prompts, which a record cannot tell from the built-in ones.
- Every MCP server Grok lists is a placeholder (`mcp-server-N`, `http://localhost/mcp`).
- The account's plan (Gemini's `tier`) is a placeholder plan.
- The machine's host name is `example`.
