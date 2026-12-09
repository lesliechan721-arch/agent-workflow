# Native tools

Declare tool protocols in `nativeTools.definitions` and bind them to specific consumers in `nativeTools.consumers`. Start from the registered protocol contract, such as Windows Job, when selecting platforms and a fallback policy.

```sh
aw dev plugin capabilities --surface native-tools --json
aw dev plugin validate plugins/demo --json
```

Check release artifacts for each declared platform when the protocol requires a native helper. A portable fallback must expose the same protocol to the selected consumer.
