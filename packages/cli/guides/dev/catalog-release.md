# Catalog releases

Build and validate the workspace snapshot before using it as a local source. Inspect the current workspace and snapshot status before publishing.

```sh
aw dev catalog status --json
aw dev catalog build --json
aw dev catalog validate .aw/catalog --json
```

Use `aw dev source activate` to build and activate a workspace as a development source. For direct publication, inspect `aw dev catalog publish plan --help --json` and review the plan before running `aw dev catalog publish apply` with the exact expected plan digest and explicit confirmation.
