import jsrsasign from "jsrsasign";

const { KEYUTIL, KJUR } = jsrsasign;
const APPLE_LEAF_OID = "1.2.840.113635.100.6.11.1";
const APPLE_INTERMEDIATE_OID = "1.2.840.113635.100.6.2.1";

function certificate({ subject, issuer, publicKey, signingKey, ca, appleOid }) {
  const ext = [];
  if (ca) ext.push({ extname: "basicConstraints", critical: true, cA: true });
  if (appleOid) ext.push({ extname: appleOid, extn: "0500" });
  return new KJUR.asn1.x509.Certificate({
    version: 3,
    serial: { int: Math.floor(Math.random() * 1e9) },
    issuer: { str: issuer },
    subject: { str: subject },
    notbefore: "20200101000000Z",
    notafter: "20400101000000Z",
    sbjpubkey: publicKey,
    ext,
    sigalg: "SHA256withECDSA",
    cakey: signingKey
  });
}

const pemToBase64 = (pem) => pem.replace(/-----[^-]+-----/gu, "").replace(/\s+/gu, "");

/**
 * A certificate chain shaped as Apple's (root, intermediate with Apple's intermediate OID, leaf with Apple's signing
 * OID), made for the test run, and a signer of App Store JWS payloads with it. `root` is given to the verifier in
 * place of Apple's real root.
 */
function createAppleTestSigner() {
  const keys = () => KEYUTIL.generateKeypair("EC", "secp256r1");
  const root = keys();
  const intermediate = keys();
  const leaf = keys();
  const rootCert = certificate({ subject: "/CN=Test Apple Root", issuer: "/CN=Test Apple Root", publicKey: root.pubKeyObj, signingKey: root.prvKeyObj, ca: true });
  const intermediateCert = certificate({ subject: "/CN=Test Apple WWDR", issuer: "/CN=Test Apple Root", publicKey: intermediate.pubKeyObj, signingKey: root.prvKeyObj, ca: true, appleOid: APPLE_INTERMEDIATE_OID });
  const leafCert = certificate({ subject: "/CN=Test App Store Signing", issuer: "/CN=Test Apple WWDR", publicKey: leaf.pubKeyObj, signingKey: intermediate.prvKeyObj, appleOid: APPLE_LEAF_OID });
  const chain = [leafCert, intermediateCert, rootCert].map((cert) => pemToBase64(cert.getPEM()));
  const leafPrivatePem = KEYUTIL.getPEM(leaf.prvKeyObj, "PKCS8PRV");

  /** @param {Record<string, unknown>} payload */
  function sign(payload, { key = leafPrivatePem } = {}) {
    return KJUR.jws.JWS.sign("ES256", { alg: "ES256", x5c: chain }, payload, key);
  }

  return Object.freeze({
    rootCertificates: [Buffer.from(chain[2], "base64")],
    sign,
    forgedKey: KEYUTIL.getPEM(keys().prvKeyObj, "PKCS8PRV")
  });
}

export { createAppleTestSigner };
