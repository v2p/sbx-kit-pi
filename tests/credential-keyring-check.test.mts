import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  findServiceKeyringRecord,
  probeName,
  serviceKeyringFailureSummary,
} from "../scripts/credential-keyring-check.mts";

const checker = fileURLToPath(new URL("../scripts/credential-keyring-check.mts", import.meta.url));
const root = "/org/freedesktop/secrets";
const collection = `${root}/collection/login`;
const item = `${collection}/1`;

function metadataReader(attributes: string, label: string) {
  const calls: string[] = [];
  return {
    calls,
    read: (object: string, iface: string, property: string) => {
      calls.push(`${iface}.${property}`);
      if (
        object === root &&
        iface === "org.freedesktop.Secret.Service" &&
        property === "Collections"
      ) {
        return `ao 1 "${collection}"`;
      }
      if (
        object === collection &&
        iface === "org.freedesktop.Secret.Collection" &&
        property === "Items"
      ) {
        return `ao 1 "${item}"`;
      }
      if (object === item && iface === "org.freedesktop.Secret.Item") {
        if (property === "Attributes") {
          return attributes;
        }
        if (property === "Label") {
          return label;
        }
      }
      throw new Error("Attempt to read something other than allowed metadata");
    },
  };
}

test("probe keyring check discovers metadata without guessing Docker attribute names", () => {
  for (const [attributes, label] of [
    [
      `a{ss} 2 "application" "docker" "opaque-backend-key" "global:${probeName}"`,
      's "Docker credential"',
    ],
    ['a{ss} 1 "application" "docker"', `s "Docker credential for ${probeName}"`],
  ]) {
    const fixture = metadataReader(attributes, label);
    assert.equal(findServiceKeyringRecord(probeName, fixture.read), true);
    assert(fixture.calls.every((call) => /\.(Collections|Items|Attributes|Label)$/.test(call)));
  }
});

test("service metadata matching does not confuse similarly named services", () => {
  for (const service of [probeName, "openai-codex"]) {
    for (const candidate of [`other-${service}`, `${service}-other`, `${service}_other`]) {
      const fixture = metadataReader(
        `a{ss} 1 "account" "global:${candidate}"`,
        's "Docker credential"',
      );
      assert.equal(findServiceKeyringRecord(service, fixture.read), false);
    }
    const fixture = metadataReader(
      `a{ss} 1 "account" "global:${service}"`,
      's "Docker credential"',
    );
    assert.equal(findServiceKeyringRecord(service, fixture.read), true);
  }
  assert.throws(() => findServiceKeyringRecord("invalid.*", () => "ao 0"), /Invalid service/);
});

test("opaque/missing records are inconclusive, and malformed metadata fails closed", () => {
  const opaque = metadataReader('a{ss} 1 "application" "docker"', 's "Aggregated Docker store"');
  assert.equal(findServiceKeyringRecord(probeName, opaque.read), false);
  assert.equal(
    findServiceKeyringRecord(probeName, () => "ao 0"),
    false,
  );
  for (const value of ['ao 2 "/only_one"', "ao 2001", 'as 1 "not_an_object_path"']) {
    assert.throws(() => findServiceKeyringRecord(probeName, () => value), /Secret Service/);
  }
  const malformed = metadataReader(`s "${probeName}"`, 's "ignored"');
  assert.throws(() => findServiceKeyringRecord(probeName, malformed.read), /attribute metadata/);
});

test("metadata diagnostics accept wrapped lists and report only safe stages/counts", () => {
  const trace: string[] = [];
  assert.equal(
    findServiceKeyringRecord(
      probeName,
      (_object, _iface, property) => {
        return property === "Collections" ? `ao\n1\n"${collection}"` : "ao 0";
      },
      (summary) => trace.push(summary),
    ),
    false,
  );
  assert.deepEqual(trace, [
    "Service.Collections: read OK; 1 collection(s)",
    "Collection[1].Items: read OK; 0 item(s)",
    "Metadata scan: completed; 0 item(s) inspected",
  ]);
  assert.throws(
    () =>
      findServiceKeyringRecord(probeName, () => {
        throw new Error("PRIVATE_BACKEND_ERROR_MUST_NOT_BE_PRINTED");
      }),
    { message: "Service.Collections: metadata read failed (details suppressed)" },
  );
  assert.throws(() => findServiceKeyringRecord(probeName, () => `ao 2 "${collection}"`), {
    message: "Service.Collections: incomplete Secret Service object list (declared 2, parsed 1)",
  });
});

test("shared metadata failure summaries expose only locally constructed safe diagnostics", () => {
  const marker = "PRIVATE_KEYRING_DATA_MUST_NOT_BE_PRINTED";
  for (const error of [new Error(marker), { message: marker }, marker, null]) {
    assert.equal(serviceKeyringFailureSummary(error), "metadata read failed (details suppressed)");
  }
  for (const [read, expected] of [
    [
      () => {
        throw new Error(marker);
      },
      "Service.Collections: metadata read failed (details suppressed)",
    ],
    [
      () => `ao 2 "${collection}"`,
      "Service.Collections: incomplete Secret Service object list (declared 2, parsed 1)",
    ],
  ] as const) {
    try {
      findServiceKeyringRecord("openai-codex", read);
      assert.fail("invalid metadata must fail");
    } catch (error) {
      const summary = serviceKeyringFailureSummary(error);
      assert.equal(summary, expected);
      assert.equal(summary.includes(marker), false);
      assert.equal(summary.includes(collection), false);
    }
  }
});

test("CLI reads metadata only and never prints unrelated metadata or busctl error bodies", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-keyring-test-"));
  try {
    const trace = path.join(directory, "trace.jsonl");
    const privateMarker = "PRIVATE_KEYRING_DATA_MUST_NOT_BE_PRINTED";
    fs.writeFileSync(
      path.join(directory, "busctl"),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TRACE, JSON.stringify(args) + '\\n');
if (['error', 'denied'].includes(process.env.MODE)) {
  console.error((process.env.MODE === 'denied' ? 'org.freedesktop.DBus.Error.AccessDenied: ' : '') + '${privateMarker}');
  process.exit(1);
}
if (args[2] !== 'get-property' || args[3] !== 'org.freedesktop.secrets') process.exit(99);
const [object, iface, property] = args.slice(4);
if (object === '${root}' && iface === 'org.freedesktop.Secret.Service' && property === 'Collections') {
  console.log('ao ' + (process.env.MODE === 'badarray' ? '2' : '1') + ' "${collection}"');
} else if (object === '${collection}' && iface === 'org.freedesktop.Secret.Collection' && property === 'Items') {
  console.log('ao 2 "${collection}/0" "${item}"');
} else if (iface === 'org.freedesktop.Secret.Item' && property === 'Attributes') {
  console.log((process.env.MODE === 'badattributes' ? 's "' : 'a{ss} 1 "account" "') + (object === '${item}' && process.env.MODE === 'found' ? '${probeName}' : '${privateMarker}') + '"');
} else if (iface === 'org.freedesktop.Secret.Item' && property === 'Label') {
  console.log('s "${privateMarker}"');
} else {
  process.exit(99);
}
`,
      { mode: 0o700 },
    );
    for (const [mode, code, message] of [
      ["found", 0, /^FOUND:/],
      ["missing", 1, /^NOT FOUND:/],
      ["error", 1, /^INCONCLUSIVE:/],
      ["denied", 1, /^INCONCLUSIVE:/],
      ["badarray", 1, /^INCONCLUSIVE:/],
      ["badattributes", 1, /^INCONCLUSIVE:/],
    ] as const) {
      fs.writeFileSync(trace, "");
      const result = spawnSync(process.execPath, [checker], {
        env: { ...process.env, PATH: directory, TRACE: trace, MODE: mode },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, code, result.stderr);
      const output = result.stdout + result.stderr;
      assert.match(output, message);
      assert.equal(output.includes(privateMarker), false);
      assert.equal(output.includes(collection), false);
      if (mode === "error") {
        assert.match(output, /Service\.Collections: busctl failed \(exit 1; error body withheld\)/);
      } else if (mode === "denied") {
        assert.match(output, /Service\.Collections: org\.freedesktop\.DBus\.Error\.AccessDenied/);
      } else if (mode === "badarray") {
        assert.match(
          output,
          /Service\.Collections: incomplete Secret Service object list \(declared 2, parsed 1\)/,
        );
      } else if (mode === "badattributes") {
        assert.match(output, /Item\[1\]\.Attributes: invalid attribute metadata/);
      }
      const calls = fs
        .readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      assert(
        calls.every(
          (args) =>
            args[2] === "get-property" &&
            ["Collections", "Items", "Attributes", "Label"].includes(args[6]),
        ),
      );
    }
    const diagnose = spawnSync(process.execPath, [checker, "--diagnose"], {
      env: { ...process.env, PATH: directory, TRACE: trace, MODE: "found" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(diagnose.status, 0, diagnose.stderr);
    assert.match(diagnose.stdout, /Service\.Collections: read OK; 1 collection\(s\)/);
    assert.match(diagnose.stdout, /Collection\[1\]\.Items: read OK; 2 item\(s\)/);
    assert.equal(diagnose.stdout.includes(privateMarker), false);
    assert.equal(diagnose.stdout.includes(collection), false);
    const help = spawnSync(process.execPath, [checker, "--help"], {
      env: { ...process.env, PATH: "" },
      encoding: "utf8",
    });
    assert.equal(help.status, 0, help.stderr);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
