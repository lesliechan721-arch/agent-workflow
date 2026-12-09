# Plugin basics

Create the plugin inside a Catalog Workspace. Start from a scaffold and use the installed CLI to inspect the manifest and script contracts.

```sh
aw dev plugin create demo --description 'Describe the purpose' --no-skills
aw dev plugin capabilities --surface manifest --json
aw dev plugin validate plugins/demo --json
aw dev plugin build plugins/demo --json
```

Choose the default host kind to ship host components. Use `kind: "command"` for a standalone managed command package installed at user scope. Both kinds can declare `agentGuide` at a path such as `./docs/agent-guide.md`. The guide must be non-empty UTF-8 Markdown of at most 64 KiB. Declaring the file requires `aw.plugin-agent-guide.v1`.

Run `aw dev plugin test plugins/demo --json` when the manifest declares test scripts. For the exact flags accepted by a command, request its `--help --json`.
