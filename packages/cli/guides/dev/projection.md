# Platform projection

Use static resources when the delivered content is fixed. Use `buildConfig.skillIncludes` to assemble Markdown from files at build time. Use `fragments` for content supplied by a direct same-source dependency whose manifest declares the named provider and `scripts.fragments.render`.

Declare `artifacts` with `scripts.artifacts.render` for components whose shape depends on configuration or the target. Check the target capability matrix before returning a component plan. Dynamic platform renderers use `aw.platform-render-context.v3` and `aw.platform-components.v3`.

```sh
aw dev plugin capabilities --surface artifacts --json
aw dev plugin capabilities --surface platform-components --json
aw dev plugin capabilities --surface platform-capabilities --json
```
