# HTTP 错误码映射

- `409 Conflict`：幂等键冲突或状态机非法跳转（附 `current_state`）。
- `422 Unprocessable Entity`：金额非正整数或币种非法。
- `503 Service Unavailable`：支付网关熔断，客户端可按指数退避重试。
