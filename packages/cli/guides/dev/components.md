# Plugin components

Use a Skill for a reusable workflow, an agent for a named delegate, a hook for a host event, an instruction for context the host should load, or an MCP server to expose tools. Declare Skills at `./skills` and MCP servers through `mcpServers`. Declare agents, hooks, instructions, and permissions under `extensions`.

```sh
aw dev plugin capabilities --surface extensions --json
aw dev plugin capabilities --surface mcp --json
aw dev plugin capabilities --surface hook-handlers --json
```

When a Skill refers to an agent declared in the same plugin, use `{{aw.agent:<name>}}` and check the target projection. Select the associated target capabilities before committing to a host-specific hook, permission, or agent override.
