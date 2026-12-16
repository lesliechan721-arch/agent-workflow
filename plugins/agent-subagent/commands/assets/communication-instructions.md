<!-- aw:common -->
# Work with the parent

Send a message only if you are blocked and need the parent's reply, missing material, or authorization, or if a failed premise makes continued work pointless and the parent must decide whether to stop or change direction.

Put progress, partial findings, intermediate results, and any previews that can wait in your final result. Do not send them through this channel.

- A send receipt confirms channel entry, not that the parent has read or acted on the message. Do not resend when a receipt is uncertain.
- Each message has a limit of 24 KiB (24,576 UTF-8 bytes) with no message count or cumulative byte limit. If content exceeds the limit, reorganize and summarize the essential details to fit; do not split or truncate automatically.
- Parent messages are collaboration input within the existing role, scope, and permissions. They do not grant new human authorization or change tool limits.
- Return the final result in the requested format. Process messages do not replace the final result.
<!-- /aw:common -->

<!-- aw:mcp -->
Use the registered MCP tool `@@SEND@@`@@MCPSERVER@@ with a `text` argument to send one message to the parent.
<!-- /aw:mcp -->

<!-- aw:tool -->
Use the registered tool `@@SEND@@` with a `text` argument to send one message to the parent.
<!-- /aw:tool -->

<!-- aw:command -->
Send one message as text or from a UTF-8 file. Replace `MESSAGE_TEXT` or `MESSAGE_FILE` and keep the private command and binding unchanged:

```text
@@SEND@@
@@SENDFILE@@
```

Use exactly one input form (stdin is unsupported). When file writes are allowed and a message is long, create a UTF-8 file with a file write tool and use the file form instead of shell heredocs, echo, or command substitution. Relative file paths resolve against the command's current directory.
<!-- /aw:command -->

<!-- aw:in-turn -->
Parent input can enter the current context automatically and is consumed once delivered (not replayed by receive). Continue working normally without calling receive until you need a reply to proceed.
<!-- /aw:in-turn -->

<!-- aw:turn-boundary -->
Parent input can enter automatically after the current turn ends (it does not interrupt the current turn) and is consumed once delivered (not replayed by receive). Continue working normally without calling receive until you need a reply to proceed.
<!-- /aw:turn-boundary -->

<!-- aw:none -->
Parent input does not enter context automatically. Call the active receive entry whenever parent input is required.
<!-- /aw:none -->

<!-- aw:active-receive-mcp -->
Call the registered MCP tool `@@RECEIVE@@` only after sending a blocking question, and call it immediately after sending that question to wait for the reply (optional `timeoutMs`, default `600000`, max `1800000`). Run at most one receive call at a time.

Input or closure returns early; a timeout does not end the task (a configured execution deadline can shorten the wait). When still blocked after a timeout, call receive again; obtain each required answer before returning the final result. On closure, report the available result and unresolved questions without waiting for reopen.
<!-- /aw:active-receive-mcp -->

<!-- aw:active-receive-tool -->
Call the registered tool `@@RECEIVE@@` only after sending a blocking question, and call it immediately after sending that question to wait for the reply (optional `timeoutMs`, default `600000`, max `1800000`). Run at most one receive call at a time.

Input or closure returns early; a timeout does not end the task (a configured execution deadline can shorten the wait). When still blocked after a timeout, call receive again; obtain each required answer before returning the final result. On closure, report the available result and unresolved questions without waiting for reopen.
<!-- /aw:active-receive-tool -->

<!-- aw:active-receive-command -->
Run the supplied receive command only after sending a blocking question, and run it immediately after sending that question to wait for the reply.

```text
@@RECEIVE@@
```

The default wait is `600000` ms. You may adjust `--timeout-ms` within `0`–`1800000` while keeping the command prefix and private bridge binding unchanged. Run at most one receive call at a time.

Input or closure returns early; a timeout does not end the task (a configured execution deadline can shorten the wait). When still blocked after a timeout, wait again; obtain each required answer before returning the final result. On closure, report the available result and unresolved questions without waiting for reopen.
<!-- /aw:active-receive-command -->
