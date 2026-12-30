// Drop credentials before a diagnostic is displayed or forwarded to native logs.
export function redact(text: string): string {
    return text
        .replace(/((?:https?|nxm|socks[45]h?):\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/((?:https?|mintcat|nxm):\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1?[REDACTED]')
        .replace(/((?:authorization|cookie|token|api[-_]?key|\bkey|password|secret|oauth|signature)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,}]+)/gi, '$1[REDACTED]')
        .replace(/\bBearer\s+[^\s,"']+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]');
}
