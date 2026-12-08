import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function testCertificateAuthority(directory, tool, statusPort) {
  const openssl = (...args) =>
    execFileSync(tool, args, {
      cwd: directory,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
    });
  const write = (name, data) => writeFileSync(join(directory, name), data);

  function keyIdentifier(name) {
    openssl(
      "pkey",
      "-in",
      name + ".key",
      "-pubout",
      "-outform",
      "DER",
      "-out",
      name + ".spki",
    );
    return createHash("sha384")
      .update(readFileSync(join(directory, name + ".spki")))
      .digest("hex")
      .match(/../g)
      .join(":");
  }

  function createCa(name) {
    write(name + "-req.cnf", "[req]\ndistinguished_name=dn\n[dn]\n");
    openssl("genpkey", "-algorithm", "ML-DSA-87", "-out", name + ".key");
    openssl(
      "req",
      "-x509",
      "-config",
      name + "-req.cnf",
      "-key",
      name + ".key",
      "-days",
      "2",
      "-subj",
      "/CN=" + name + " transport test root",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "subjectKeyIdentifier=" + keyIdentifier(name),
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-out",
      name + ".pem",
    );
    write(name + ".index", "");
    write(name + ".serial", "1000\n");
    write(name + ".crlnumber", "1000\n");
    write(
      name + ".cnf",
      [
        "[ca]",
        "default_ca=issuer",
        "[issuer]",
        "database=" + name + ".index",
        "serial=" + name + ".serial",
        "crlnumber=" + name + ".crlnumber",
        "new_certs_dir=.",
        "certificate=" + name + ".pem",
        "private_key=" + name + ".key",
        "default_days=1",
        "default_crl_days=1",
        "default_md=default",
        "policy=subject",
        "crl_extensions=crl_extensions",
        "unique_subject=no",
        "[subject]",
        "commonName=supplied",
        "[crl_extensions]",
        "authorityKeyIdentifier=keyid:always",
        "",
      ].join("\n"),
    );
  }

  function issue(
    ca,
    leaf,
    dns,
    purpose,
    { expired = false, classical = false } = {},
  ) {
    openssl(
      "req",
      "-new",
      "-newkey",
      classical ? "ec" : "ML-DSA-87",
      ...(classical ? ["-pkeyopt", "ec_paramgen_curve:P-256"] : []),
      "-noenc",
      "-subj",
      "/CN=" + dns,
      "-keyout",
      leaf + ".key",
      "-out",
      leaf + ".csr",
    );
    write(
      leaf + ".ext",
      "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n" +
        "authorityKeyIdentifier=keyid:always\n" +
        "subjectKeyIdentifier=" +
        keyIdentifier(leaf) +
        "\n" +
        "crlDistributionPoints=URI:http://127.0.0.1:" +
        statusPort() +
        "/" +
        ca +
        ".crl\n" +
        (purpose ? "extendedKeyUsage=" + purpose + "\n" : "") +
        "subjectAltName=DNS:" +
        dns +
        "\n",
    );
    openssl(
      "ca",
      "-batch",
      "-notext",
      "-config",
      ca + ".cnf",
      "-extfile",
      leaf + ".ext",
      ...(expired
        ? ["-startdate", "20000101000000Z", "-enddate", "20010101000000Z"]
        : []),
      "-in",
      leaf + ".csr",
      "-out",
      leaf + ".pem",
    );
  }

  return { openssl, write, createCa, issue };
}
