export const internalAuthHeaders = {
  keyId: "x-gather-key-id",
  timestamp: "x-gather-timestamp",
  nonce: "x-gather-nonce",
  signature: "x-gather-signature",
} as const;

type Service = "edge" | "api";

export interface InternalRequest {
  sender: Service;
  recipient: Service;
  method: "GET" | "POST";
  path: string;
  body: Uint8Array;
}

export interface InternalSigningKey {
  id: string;
  secret: Uint8Array;
}

export interface InternalSignatureFields {
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

export interface VerifiedInternalRequest {
  keyId: string;
  timestamp: number;
  nonce: string;
}

const encoder = new TextEncoder();
const maxBodyBytes = 32 * 1024;
const maxClockSkew = 60;
const maxKeyCount = 4;
const keyIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const noncePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const signaturePattern = /^[0-9a-f]{64}$/;
const pathPattern = /^\/internal\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/;
const timestampPattern = /^[1-9][0-9]{0,11}$/;

function fullMatch(pattern: RegExp, value: string): boolean {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function validRequest(request: InternalRequest): boolean {
  const { sender, recipient, method, path, body } = request;
  return (
    ((sender === "edge" && recipient === "api") || (sender === "api" && recipient === "edge")) &&
    (method === "GET" || method === "POST") &&
    typeof path === "string" &&
    path.length <= 512 &&
    fullMatch(pathPattern, path) &&
    body instanceof Uint8Array &&
    body.byteLength <= maxBodyBytes &&
    (method !== "GET" || body.byteLength === 0)
  );
}

function validKey(key: InternalSigningKey): boolean {
  return (
    fullMatch(keyIdPattern, key.id) &&
    key.secret instanceof Uint8Array &&
    key.secret.byteLength >= 32 &&
    key.secret.byteLength <= 64
  );
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function canonicalPayload(
  request: InternalRequest,
  fields: Omit<InternalSignatureFields, "signature">,
): Promise<Uint8Array<ArrayBuffer>> {
  const body = hex(await crypto.subtle.digest("SHA-256", Uint8Array.from(request.body)));
  return encoder.encode(
    [
      "gather-internal-v1",
      request.sender,
      request.recipient,
      fields.keyId,
      fields.timestamp,
      fields.nonce,
      request.method,
      request.path,
      body,
    ].join("\n"),
  );
}

async function importKey(key: InternalSigningKey, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    Uint8Array.from(key.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

export async function signInternalRequest(
  request: InternalRequest,
  key: InternalSigningKey,
  identity: { timestamp: number; nonce: string },
): Promise<InternalSignatureFields> {
  const fields = { keyId: key.id, timestamp: String(identity.timestamp), nonce: identity.nonce };
  if (
    !validRequest(request) ||
    !validKey(key) ||
    !fullMatch(timestampPattern, fields.timestamp) ||
    !fullMatch(noncePattern, fields.nonce)
  ) {
    throw new Error("Invalid internal signing input");
  }
  const payload = await canonicalPayload(request, fields);
  const signature = hex(await crypto.subtle.sign("HMAC", await importKey(key, "sign"), payload));
  return { ...fields, signature };
}

// A valid signature proves message authenticity, not prior nonce consumption.
// The receiver must claim the nonce durably before performing side effects.
export async function verifyInternalRequest(
  request: InternalRequest,
  fields: InternalSignatureFields,
  options: { keys: readonly InternalSigningKey[]; now: number },
): Promise<VerifiedInternalRequest | null> {
  if (
    !validRequest(request) ||
    !fullMatch(keyIdPattern, fields.keyId) ||
    !fullMatch(timestampPattern, fields.timestamp) ||
    !fullMatch(noncePattern, fields.nonce) ||
    !fullMatch(signaturePattern, fields.signature) ||
    !Number.isSafeInteger(options.now) ||
    options.now <= 0 ||
    options.keys.length > maxKeyCount
  )
    return null;

  const timestamp = Number(fields.timestamp);
  if (Math.abs(options.now - timestamp) > maxClockSkew) return null;
  const matches = options.keys.filter(({ id }) => id === fields.keyId);
  const key = matches[0];
  if (matches.length !== 1 || !key || !validKey(key)) return null;

  const signature = new Uint8Array(32);
  for (let i = 0; i < signature.length; i++) {
    signature[i] = Number.parseInt(fields.signature.slice(i * 2, i * 2 + 2), 16);
  }
  const valid = await crypto.subtle.verify(
    "HMAC",
    await importKey(key, "verify"),
    signature,
    await canonicalPayload(request, fields),
  );
  return valid ? { keyId: fields.keyId, timestamp, nonce: fields.nonce } : null;
}
