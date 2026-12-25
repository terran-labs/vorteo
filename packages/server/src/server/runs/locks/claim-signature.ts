/** Signs claims with this installation's key and checks them against the keys of every one. */
export interface ClaimKeys {
  sign(payload: Uint8Array): string | Promise<string>;
  verify(installation: string, payload: Uint8Array, signature: string): boolean | Promise<boolean>;
}

/** Where a Host gets its own signing key and the list of everybody's public keys. */
export interface KeySource {
  sign(payload: Uint8Array): string | Promise<string>;
  /** Reads the list once. Throws when it cannot be loaded, and never answers with an empty one. */
  readKeys(): Promise<KeyReading>;
}

/** The list of keys as it was read. It answers from that and never reads the list again. */
export interface KeyReading {
  verify(installation: string, payload: Uint8Array, signature: string): boolean;
}

/**
 * One reading of the keys, for every check on one claim. A list that does not know this Host's own
 * key is empty, out of date or not loaded in full, so it is refused before it judges anybody.
 */
export async function readClaimKeys(source: KeySource, installation: string): Promise<ClaimKeys> {
  const reading = await source.readKeys();
  const keys: ClaimKeys = {
    sign: (payload) => source.sign(payload),
    verify: (...signed) => reading.verify(...signed),
  };
  if (!(await signFor(keys, installation, Buffer.from("vorteo/lock/own-key/v1"))))
    throw new Error("The list of keys does not have this Host's own key.");
  return keys;
}

/** Base64 can spell the same bytes in more than one way. Only the usual spelling is accepted. */
export async function isSignedBy(
  keys: Pick<ClaimKeys, "verify">,
  installation: string,
  payload: Uint8Array,
  signature: string,
): Promise<boolean> {
  return (
    Buffer.from(signature, "base64").toString("base64") === signature &&
    (await keys.verify(installation, payload, signature))
  );
}

/** Null when the signing key is not one others accept for this installation. */
export async function signFor(
  keys: ClaimKeys,
  installation: string,
  payload: Uint8Array,
): Promise<string | null> {
  const signature = await keys.sign(payload);
  return (await keys.verify(installation, payload, signature)) ? signature : null;
}
