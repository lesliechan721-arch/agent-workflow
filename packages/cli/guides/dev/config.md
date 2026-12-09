# Plugin configuration

Use Config Definition v5 to declare common fields and platform profiles. Mark a field `platformOnly` when the user must set it for each selected platform. Mark credential fields `sensitive: true` and direct users to `--value-stdin` or the TUI.

```sh
aw dev plugin capabilities --surface config --json
aw dev plugin capabilities --surface scripts --json
```

Use `$ref` to reuse a declared definition and `valueRef` to reference a value. Cross-plugin references require a same-source direct dependency. Check the registry before combining a reference with a platform override, nested object, or suggestions. Declare a suggestions script when choices need to be computed at runtime.
