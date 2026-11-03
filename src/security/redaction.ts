// Last line of defence for logs: nothing that looks like a credential is written out.
// Callers already log only metadata (status, timings, sizes), never prompt text.
const SECRET_RE = /\b(?:sk-ant-[\w-]{8,}|nvapi-[\w-]{8,}|sk-[\w-]{16,}|gsk_[\w-]{16,})|\bBearer\s+\S+/g

export const redact = (s: string) => s.replace(SECRET_RE, '[redacted]')
