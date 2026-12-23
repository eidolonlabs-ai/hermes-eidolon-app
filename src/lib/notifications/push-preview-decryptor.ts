/**
 * Decrypts `hermes-preview-v1` AES-256-GCM envelopes produced by `hermes-mobile-app-connector`.
 *
 * Wire format (matching iOS `PushPreviewDecryptor.swift` and Android `PushPreviewDecryptor.kt`):
 * - `previewKeyBase64`: standard base64 of a 32-byte AES-256 key.
 * - `sealedDataBase64`: standard base64 of `nonce[12] || ciphertext || tag[16]`.
 * - AAD: UTF-8 bytes of `"hermes-preview-v1:" + installId.toLowerCase()`.
 */

export interface DecryptedPushPreview {
  readonly title?: string;
  readonly subtitle?: string;
  readonly body?: string;
  readonly thread_id?: string;
  readonly issued_at?: number;
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const AAD_PREFIX = 'hermes-preview-v1:';

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64.trim());
  const buffer = new ArrayBuffer(bin.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function decryptSealedPushPreview(
  sealedDataBase64: string,
  previewKeyBase64: string,
  installId: string,
): Promise<DecryptedPushPreview | null> {
  if (!sealedDataBase64.trim() || !previewKeyBase64.trim() || !installId.trim()) {
    return null;
  }
  try {
    const keyBytes = base64ToUint8Array(previewKeyBase64);
    if (keyBytes.length !== 32) return null;

    const blob = base64ToUint8Array(sealedDataBase64);
    if (blob.length <= NONCE_BYTES + TAG_BYTES) return null;

    const nonce = blob.slice(0, NONCE_BYTES);
    const ciphertextAndTag = blob.slice(NONCE_BYTES);

    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    const aad = new TextEncoder().encode(`${AAD_PREFIX}${installId.trim().toLowerCase()}`);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      key,
      ciphertextAndTag,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as DecryptedPushPreview;
  } catch {
    return null;
  }
}
