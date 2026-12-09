# Build and resource sharing

Use `buildConfig.skillRuntimeFiles` to include static files or directory contents in a Skill and `generatedSkillRuntimeFiles` to declare files that a Node build will produce. Use `skillIncludes` when the intended output is Markdown embedded in a Skill.

Use `runtimeExports` to name shared resources and `buildImports` to bind an export from a dependency into a Node build. Include capabilities required by the export in the provider's export declaration so consumers inherit the requirements.

```sh
aw dev plugin capabilities --surface build-config --json
aw dev plugin build plugins/demo --json
```
