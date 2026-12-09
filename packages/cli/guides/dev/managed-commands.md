# Managed commands

Declare a `command` with a packaged source directory. Choose static routes when the commands are known at build time. Choose dynamic routes when the route set depends on declared configuration.

Use `kind: "command"` for a standalone user-scope command producer. Its supported host targets are empty. A host plugin can declare a managed command alongside host components. Use the managed-command placeholder to bind a Skill invocation to a route and check the host permission declaration for that route.

```sh
aw dev plugin capabilities --surface managed-commands --json
aw dev plugin capabilities --surface extensions --json
```
