// Local CA/leaf fixture only. Never installs trust or uses the host's mkcert CA.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createProbePKI(directory: string, leafDays = 1) {
  fs.mkdirSync(directory, { mode: 0o700 });
  const rootFile = path.join(directory, "rootCA.pem");
  const rootKeyFile = path.join(directory, "rootCA-key.pem");
  const certFile = path.join(directory, "leaf.pem");
  const keyFile = path.join(directory, "leaf-key.pem");
  const csr = path.join(directory, "leaf.csr");
  const extensions = path.join(directory, "leaf.ext");
  const openssl = (args: string[]) => {
    const result = spawnSync("openssl", args, { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
  };
  openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Probe test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    rootKeyFile,
    "-out",
    rootFile,
  ]);
  openssl([
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    keyFile,
    "-out",
    csr,
  ]);
  fs.writeFileSync(
    extensions,
    "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost,DNS:host.docker.internal\nextendedKeyUsage=serverAuth\n",
  );
  openssl([
    "x509",
    "-req",
    "-in",
    csr,
    "-CA",
    rootFile,
    "-CAkey",
    rootKeyFile,
    "-set_serial",
    "1",
    "-days",
    String(leafDays),
    "-extfile",
    extensions,
    "-out",
    certFile,
  ]);
  return {
    directory,
    rootFile,
    rootKeyFile,
    certFile,
    keyFile,
    cert: fs.readFileSync(certFile),
    key: fs.readFileSync(keyFile),
  };
}
