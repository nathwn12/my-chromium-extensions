
export const HOST_NAME = "com.nathwn12.crunchy_presence";
export const DEFAULT_CLIENT_ID = "1566530911514923188";

const CLIENT_ID_RE = /^[0-9]{17,20}$/;

const trimmed = (value) => (typeof value === "string" ? value.trim() : "");
const isValidClientId = (value) => CLIENT_ID_RE.test(value);

export function resolveClientId(stored) {
  const text = trimmed(stored);
  return isValidClientId(text) ? text : DEFAULT_CLIENT_ID;
}

export function clientIdToPersist(input) {
  const text = trimmed(input);
  if (!text) return null;
  if (!isValidClientId(text)) return undefined;
  return text === DEFAULT_CLIENT_ID ? null : text;
}
