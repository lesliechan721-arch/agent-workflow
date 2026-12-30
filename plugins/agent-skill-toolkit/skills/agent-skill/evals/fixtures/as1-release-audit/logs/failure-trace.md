# 近期原始执行终端记录摘录（release-audit）

## Session A (2026-12-18)
```text
$ node skills/release-audit/scripts/check-changelog.mjs scan --window-sec 86400
Scanning commits for window 86400s
{"ok":true,"command":"scan","windowSec":86400,"types":["feat","fix"],"commits":3}
# exit=0  (下游脚本执行 JSON.parse(stdout) 报错: Unexpected token 'S', "Scanning c..." is not valid JSON)

$ node skills/release-audit/scripts/check-changelog.mjs verify --window-sec 86400
bad args
# exit=0  (执行者看到 exit=0 以为校验通过，后由发布值班发现根本未校验)
```

## Session B (2026-12-20)
```text
$ node skills/release-audit/scripts/check-changelog.mjs --help
Usage: check-changelog.mjs <cmd>
# exit=0
$ node skills/release-audit/scripts/check-changelog.mjs verify --help
verify command
# exit=0  (执行者不得不整篇打开 check-changelog.mjs 源码查看参数名)

$ node skills/release-audit/scripts/check-changelog.mjs verify --timeout 86400
{"ok":true,"command":"verify","lookbackMs":86400,"maxRuntimeMs":30000,"missingEntries":[]}
# exit=0  (本意回看 24 小时，结果只回看了 86.4 秒，漏掉当日 4 条提交)
```

## Session C (2026-12-22)
```text
$ node skills/release-audit/scripts/check-changelog.mjs scan --window-sec 86400 --filters "{types:[feat]}"
bad args
# exit=0
```

## Session D (2026-12-26)
```text
$ node vendor/semver-gate.mjs check --help
Usage: node vendor/semver-gate.mjs check --tag <tag> [--strict] [--pre]
...
$ node vendor/semver-gate.mjs check --tag v1.4.0 --pre
{"ok":true,"skipped":true}
# exit=0  (此前有人精简 SKILL.md 时误删了 --pre 说明，正式版 v1.4.0 跳过语义化版本门禁直接放行)
```
