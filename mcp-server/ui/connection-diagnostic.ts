// Keep untrusted MCP error data out of the exception and UI feedback.
class ConnectionDiagnosticError extends Error {
  constructor(readonly feedback: string) { super("Provider connection probe failed."); }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function diagnosticText(details: Record<string, unknown> | undefined): string | undefined {
  switch (details?.category) {
    case "timeout": return "连接超时。请检查网络或代理后重试。";
    case "blocked": return "连接被安全策略阻止。请检查供应商地址及 DNS 或代理设置。";
    case "dns": return "无法解析供应商域名。请检查地址、DNS 或代理设置。";
    case "proxy": return "代理连接失败。请检查代理设置和凭据。";
    case "tls": return "TLS 验证失败。请检查证书、系统时间和代理设置。";
    case "credentials": return "供应商鉴权失败。请检查 API Key、环境变量或访问权限。";
    case "http": {
      const status = details.http_status;
      const response = typeof status === "number" && Number.isInteger(status) && status >= 300 && status <= 599
        ? ` HTTP ${status}` : "异常的 HTTP 状态";
      return `供应商返回${response}。请检查 API 地址、权限或供应商状态。`;
    }
    case "json": return "供应商未返回预期的 JSON。请检查 API 地址、协议或响应格式。";
    case "network": return "无法连接供应商。请检查网络或代理后重试。";
    case "request": return "无法完成供应商请求。请检查 API 地址、协议和请求配置。";
    default: return undefined;
  }
}

export function readConnectionDiagnosticError(payload: Record<string, unknown> | null): Error | undefined {
  const error = record(payload?.error);
  if (error?.code !== "TEAM_PROVIDER_REQUEST_FAILED") return undefined;
  const feedback = diagnosticText(record(error.details));
  return feedback === undefined ? undefined : new ConnectionDiagnosticError(feedback);
}

export function connectionDiagnosticFeedback(error: unknown): string | undefined {
  return error instanceof ConnectionDiagnosticError ? error.feedback : undefined;
}
