/** Signs claims with this installation's key and checks them against the keys of every one. */
export interface ClaimKeys {
  sign(payload: Uint8Array): string | Promise<string>;
  /**
   * False means the signature is known to be wrong. Throw when that could not be found out, such as
   * when the list of keys did not load: a person's repair deletes a claim that is known to be wrong.
   */
  verify(installation: string, payload: Uint8Array, signature: string): boolean | Promise<boolean>;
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
