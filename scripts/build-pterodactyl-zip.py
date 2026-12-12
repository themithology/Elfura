#!/usr/bin/env python3
"""
Builds /home/user/Elfura/elfura-pterodactyl.zip as a flat-root Pterodactyl
deployment bundle (zero wrapper directory, pre-built dist/, no required npm
registry downloads, compatible with both plain `node` and ParkerCP's `ts-node --esm`
Node 22/24 Egg even when global typescript@7+ TSGo is installed).
"""

import json
from datetime import datetime
import os
from pathlib import Path
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = ROOT / "dist"
# Keep the deployment artifact path overrideable for safe verification runs:
# the repository ZIP can be a rollback image and must not be overwritten just
# to smoke-test a new build.
_zip_override = os.environ.get("ELFURA_PTERODACTYL_ZIP_OUT")
OUT_ZIP = Path(_zip_override).expanduser() if _zip_override else ROOT / "elfura-pterodactyl.zip"
if not OUT_ZIP.is_absolute():
    OUT_ZIP = ROOT / OUT_ZIP
ANIMESALT_MAP_LICENSE = ROOT / "backend" / "src" / "sources" / "animesalt-data" / "LICENSE.txt"
THIRD_PARTY_NOTICES = ROOT / "THIRD-PARTY-NOTICES.md"
WREQ_JS_ROOT = ROOT / "node_modules" / "wreq-js"
WREQ_BINDING_ROOT = ROOT / "node_modules" / "@wreq-js"
WREQ_LINUX_BINDINGS = ("binding-linux-x64-gnu", "binding-linux-x64-musl")
# Prebuilt @elfura/fast-relay addons live here when present (CI "artifacts" job
# downloads them; they are never committed). Absent -> TS-fallback loader only.
NATIVE_RELAY_SRC = ROOT / "native" / "fast-relay"
NATIVE_RELAY_BINDINGS = ("elfura-fast.linux-x64-gnu.node", "elfura-fast.linux-x64-musl.node")

if not (DIST_DIR / "embed.html").is_file() or not (DIST_DIR / "backend" / "index.js").is_file():
    raise SystemExit("dist/ is incomplete — run `npm run build` first.")
if not ANIMESALT_MAP_LICENSE.is_file():
    raise SystemExit("AnimeSalt mapping license is missing; refusing to bundle the identity map without its notice.")
if not THIRD_PARTY_NOTICES.is_file():
    raise SystemExit("THIRD-PARTY-NOTICES.md is missing; refusing to bundle Source 2 without NAMA attribution.")
if not (WREQ_JS_ROOT / "dist" / "wreq-js.js").is_file() or not (WREQ_JS_ROOT / "LICENSE").is_file():
    raise SystemExit("Source 5's wreq-js runtime is not installed; run `npm ci --no-audit --no-fund` before building the Pterodactyl ZIP.")
for binding_name in WREQ_LINUX_BINDINGS:
    binding_manifest = WREQ_BINDING_ROOT / binding_name / "package.json"
    if not binding_manifest.is_file():
        raise SystemExit(f"Source 5's {binding_name} TLS binding is missing; install optional dependencies before building the Pterodactyl ZIP.")

# The real root entrypoint is shipped, not a generated shim: it sets the Node
# memory flags this deployment depends on, and a shim would silently drop them.
ROOT_SHIM = (ROOT / "index.js").read_text(encoding="utf-8")

# Same entrypoint, re-pointed one directory down (src/ -> ../dist/...).
SRC_SHIM = ROOT_SHIM.replace("./dist/backend/index.js", "../dist/backend/index.js")

# Only .js aliases are shipped. A .ts file in the container root is an
# invitation for a Pterodactyl egg to start this project through ts-node, which
# then has to be installed and which breaks outright on some Node versions — for
# a project whose runtime output is already compiled JavaScript. Anything an egg
# might be configured to run exists here as plain .js.
ROOT_ENTRYPOINTS = [
    "server.js",
    "app.js",
    "main.js",
    "bot.js",
    "start.js",
    "dist/backend/index.js",  # already present; listed for clarity, not rewritten
]

SRC_ENTRYPOINTS = [
    "src/index.js",
]

NPMRC_CONTENT = """audit=false
fund=false
package-lock=false
update-notifier=false
"""

RUNTIME_PACKAGE_JSON = json.dumps(
    {
        "name": "elfura-player",
        "version": "0.1.0",
        "private": True,
        "type": "module",
        "main": "index.js",
        "scripts": {
            "start": "node cluster.js",
        },
        "dependencies": {
            # Compatibility shim for eggs that invoke ts-node instead of the
            # compiled `node index.js` entrypoint.
            "typescript": "file:./vendor/ts-shim",
        },
        # Bundled for Linux x64 Pterodactyl so Source 5 works without a panel
        # install step; retained as optional for other supported install targets.
        "optionalDependencies": {
            "wreq-js": "3.2.0",
        },
    },
    indent=2,
) + "\n"

RUNTIME_TSCONFIG_JSON = json.dumps(
    {
        "compilerOptions": {
            "target": "ES2022",
            "module": "ESNext",
        },
        "ts-node": {
            "transpileOnly": True,
            "files": False,
            "esm": True,
        },
    },
    indent=2,
) + "\n"

TS_SHIM_PKG_JSON = json.dumps(
    {
        "name": "typescript",
        "version": "4.6.4",
        "main": "./index.cjs",
    },
    indent=2,
) + "\n"

# Lightweight zero-dependency compiler shim so ParkerCP's `/usr/local/bin/ts-node --esm`
# boots cleanly on Node 22/24 without downloading 60MB of typescript/@types/node or
# crashing against global typescript@7+ (TSGo, where ts.sys is undefined).
TS_SHIM_INDEX_CJS = r'''"use strict";
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");

const ScriptTarget = {
  ES3: 0, ES5: 1, ES2015: 2, ES2016: 3, ES2017: 4, ES2018: 5,
  ES2019: 6, ES2020: 7, ES2021: 8, ES2022: 9, ESNext: 99, Latest: 99,
};
const ModuleKind = {
  None: 0, CommonJS: 1, AMD: 2, UMD: 3, System: 4,
  ES2015: 5, ES2020: 6, ES2022: 7, ESNext: 99, Node16: 100, NodeNext: 199,
};
const ModuleResolutionKind = { Classic: 1, NodeJs: 2, Node16: 3, NodeNext: 99 };
const JsxEmit = { None: 0, Preserve: 1, React: 2, ReactNative: 3, ReactJSX: 4, ReactJSXDev: 5 };
const Extension = {
  Ts: ".ts", Tsx: ".tsx", Dts: ".d.ts", Js: ".js", Jsx: ".jsx", Json: ".json",
  TsBuildInfo: ".tsbuildinfo", Mjs: ".mjs", Mts: ".mts", Dmts: ".d.mts",
  Cjs: ".cjs", Cts: ".cts", Dcts: ".d.cts",
};

const sys = {
  args: process.argv.slice(2),
  newLine: "\n",
  useCaseSensitiveFileNames: process.platform !== "win32" && process.platform !== "darwin",
  fileExists: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  directoryExists: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  readFile: (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } },
  writeFile: (p, data) => fs.writeFileSync(p, data, "utf8"),
  readDirectory: () => [],
  getDirectories: (p) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
  },
  resolvePath: (p) => path.resolve(p),
  realpath: (p) => { try { return fs.realpathSync(p); } catch { return p; } },
  getCurrentDirectory: () => process.cwd(),
  getExecutingFilePath: () => __filename,
};

function findConfigFile(searchPath, fileExists = sys.fileExists, configName = "tsconfig.json") {
  let dir = path.resolve(searchPath);
  while (true) {
    const candidate = path.join(dir, configName);
    if (fileExists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readConfigFile(fileName, readFile = sys.readFile) {
  const text = readFile(fileName);
  if (text === undefined) {
    return { config: {}, error: { code: 5083, messageText: "Cannot read " + fileName } };
  }
  try {
    return { config: JSON.parse(text) };
  } catch (err) {
    return { config: {}, error: { code: 5083, messageText: String(err) } };
  }
}

function parseJsonConfigFileContent(json) {
  const raw = (json && json.compilerOptions) || {};
  return {
    options: {
      target: ScriptTarget.ES2022,
      module: ModuleKind.ESNext,
      allowJs: false,
      sourceMap: Boolean(raw.sourceMap),
      inlineSourceMap: false,
      inlineSources: false,
      declaration: false,
      noEmit: false,
    },
    fileNames: [],
    errors: [],
  };
}

function transpileModule(input, transpileOptions) {
  const fileName = (transpileOptions && transpileOptions.fileName) || "module.ts";
  let outputText = input;
  if (/\.[cm]?tsx?$/i.test(fileName) && typeof mod.stripTypeScriptTypes === "function") {
    outputText = mod.stripTypeScriptTypes(input, { mode: "transform" });
  }
  const map = JSON.stringify({
    version: 3,
    file: path.basename(fileName),
    sources: [fileName],
    names: [],
    mappings: "",
  });
  return { outputText, sourceMapText: map, diagnostics: [] };
}

module.exports = {
  version: "4.6.4",
  versionMajorMinor: "4.6",
  sys,
  ScriptTarget,
  ModuleKind,
  ModuleResolutionKind,
  JsxEmit,
  Extension,
  Diagnostics: {
    File_0_not_found: { code: 6053, category: 1, key: "File_0_not_found", message: "File '{0}' not found." },
  },
  findConfigFile,
  readConfigFile,
  parseJsonConfigFileContent,
  transpileModule,
  createGetCanonicalFileName: (caseSensitive) => (caseSensitive ? (x) => x : (x) => x.toLowerCase()),
  formatDiagnostics: (diags) => (diags || []).map((d) => d.messageText || String(d)).join("\n"),
  formatDiagnosticsWithColorAndContext: (diags) => (diags || []).map((d) => d.messageText || String(d)).join("\n"),
  createCompilerDiagnostic: (msg) => ({
    code: (msg && msg.code) || 0,
    messageText: (msg && msg.message) || String(msg),
  }),
};
'''


# ZIP tools using "update if newer" must see this deployment as newer than
# older installed files. A fixed historical timestamp can silently leave an
# old backend in place while copying a new build-info.json.
ZIP_TIMESTAMP = datetime.now().timetuple()[:6]


def write_entry(zf: zipfile.ZipFile, arcname: str, data: bytes) -> None:
    # Include explicit directory records: some hosting panels' ZIP browsers
    # and extractors do not infer directories from file paths alone.
    parts = arcname.split('/')[:-1]
    for index in range(1, len(parts) + 1):
        directory = '/'.join(parts[:index]) + '/'
        if directory not in zf.NameToInfo:
            dir_info = zipfile.ZipInfo(directory, date_time=ZIP_TIMESTAMP)
            dir_info.create_system = 3
            dir_info.external_attr = (0o40755 << 16) | 0x10
            zf.writestr(dir_info, b'')
    info = zipfile.ZipInfo(arcname, date_time=ZIP_TIMESTAMP)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3  # Unix
    info.external_attr = 0o100644 << 16
    zf.writestr(info, data)


def write_fast_relay(zf: zipfile.ZipFile) -> None:
    """Bundle the optional @elfura/fast-relay accelerator (loader + any prebuilt binaries)."""
    index_js = NATIVE_RELAY_SRC / "index.js"
    package_json = NATIVE_RELAY_SRC / "package.json"
    if not index_js.is_file() or not package_json.is_file():
        raise SystemExit("native/fast-relay is incomplete; the @elfura/fast-relay loader must ship in the ZIP.")
    write_entry(zf, "node_modules/@elfura/fast-relay/index.js", index_js.read_bytes())
    write_entry(zf, "node_modules/@elfura/fast-relay/package.json", package_json.read_bytes())
    bundled = 0
    for name in NATIVE_RELAY_BINDINGS:
        binary = NATIVE_RELAY_SRC / name
        if binary.is_file():
            write_entry(zf, f"node_modules/@elfura/fast-relay/{name}", binary.read_bytes())
            print(f"[build-pterodactyl-zip] bundled {name} ({binary.stat().st_size:,} bytes)")
            bundled += 1
    if bundled == 0:
        print("[build-pterodactyl-zip] NOTICE: no prebuilt @elfura/fast-relay bindings found in native/fast-relay/;")
        print("  the ZIP ships the loader only and will run the TypeScript HLS rewrite core (fallback, identical semantics).")
    else:
        print(f"[build-pterodactyl-zip] @elfura/fast-relay: {bundled} prebuilt binding(s) bundled")


def write_wreq_runtime(zf: zipfile.ZipFile) -> None:
    """Bundle the pinned Source 5 TLS client and available Linux x64 bindings."""
    source_manifest = json.loads((WREQ_JS_ROOT / "package.json").read_text(encoding="utf-8"))
    if source_manifest.get("version") != "3.2.0":
        raise SystemExit("Pterodactyl ZIP expects wreq-js@3.2.0; update the pinned runtime manifest and tests together.")
    runtime_manifest = {
        key: source_manifest[key]
        for key in ("name", "version", "type", "main", "exports", "license")
        if key in source_manifest
    }
    write_entry(
        zf,
        "node_modules/wreq-js/package.json",
        (json.dumps(runtime_manifest, indent=2) + "\n").encode("utf-8"),
    )
    for relative in (
        "LICENSE",
        "dist/wreq-js.js",
        "dist/wreq-js.cjs",
        "dist/wreq-js.d.ts",
    ):
        source = WREQ_JS_ROOT / relative
        if not source.is_file():
            raise SystemExit(f"Source 5's bundled wreq-js runtime is incomplete: {relative} is missing.")
        write_entry(zf, f"node_modules/wreq-js/{relative}", source.read_bytes())

    included = 0
    for binding_name in WREQ_LINUX_BINDINGS:
        source_root = WREQ_BINDING_ROOT / binding_name
        source_manifest_path = source_root / "package.json"
        if not source_manifest_path.is_file():
            raise SystemExit(f"Source 5's {binding_name} TLS binding disappeared during packaging.")
        binding_manifest = json.loads(source_manifest_path.read_text(encoding="utf-8"))
        if binding_manifest.get("version") != "3.2.0":
            raise SystemExit(f"Source 5 binding {binding_name} is not pinned to 3.2.0.")
        binary_name = binding_manifest.get("main")
        binary = source_root / str(binary_name or "")
        if not binary.is_file():
            raise SystemExit(f"Source 5 native binding is incomplete: {binary_name} is missing.")
        safe_manifest = {
            key: binding_manifest[key]
            for key in ("name", "version", "main", "os", "cpu", "libc", "license")
            if key in binding_manifest
        }
        prefix = f"node_modules/@wreq-js/{binding_name}"
        write_entry(zf, f"{prefix}/package.json", (json.dumps(safe_manifest, indent=2) + "\n").encode("utf-8"))
        write_entry(zf, f"{prefix}/{binary_name}", binary.read_bytes())
        included += 1

    if included == 0:
        raise SystemExit("Source 5's native TLS binding was not added to the Pterodactyl ZIP.")


def build_commit_stamp() -> str:
    """Stamp the source revision, ignoring the archive being generated itself."""
    try:
        commit = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, text=True
        ).strip()
        status = subprocess.check_output(
            ["git", "status", "--porcelain", "--untracked-files=all"], cwd=ROOT, text=True
        )
        generated_outputs = {OUT_ZIP.name, OUT_ZIP.name + ".tmp"}
        try:
            generated_rel = OUT_ZIP.resolve().relative_to(ROOT.resolve()).as_posix()
            generated_outputs.update({generated_rel, generated_rel + ".tmp"})
        except ValueError:
            pass  # outputs outside the checkout never appear in its status
        dirty_entries = []
        for entry in status.splitlines():
            # Porcelain v1 prefixes each path with a two-character status and a
            # space. Exclude only the generated archive and its atomic temp file;
            # source edits and untracked tests still mark the build as dirty.
            path = entry[3:].strip()
            if path not in generated_outputs:
                dirty_entries.append(entry)
        if dirty_entries:
            commit += "-dirty"
        return commit
    except Exception:
        return "unknown"


def main() -> None:
    # Calculate this before opening the temporary ZIP. Otherwise the temp file
    # itself appears as an untracked change and every generated build is stamped
    # dirty, even from a clean checkout.
    build_info = json.dumps({"commit": build_commit_stamp()}) + "\n"
    OUT_ZIP.parent.mkdir(parents=True, exist_ok=True)
    tmp_zip = OUT_ZIP.with_suffix(".zip.tmp")
    with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        # Ship `.env.example` ONLY — never write `.env` at the archive root so
        # unarchiving on Pterodactyl preserves any existing `/home/container/.env`.
        # Build stamp lets the running server report exactly which source revision
        # it booted from (health + diagnostics).
        write_entry(zf, "build-info.json", build_info.encode("utf-8"))

        write_entry(zf, ".env.example", (ROOT / ".env.example").read_bytes())
        write_entry(zf, ".npmrc", NPMRC_CONTENT.encode("utf-8"))
        write_entry(zf, "package.json", RUNTIME_PACKAGE_JSON.encode("utf-8"))
        write_entry(zf, "tsconfig.json", RUNTIME_TSCONFIG_JSON.encode("utf-8"))
        write_entry(zf, "README.md", (ROOT / "README.md").read_bytes())
        write_entry(zf, "RULES.md", (ROOT / "RULES.md").read_bytes())
        write_entry(zf, "THIRD-PARTY-NOTICES.md", THIRD_PARTY_NOTICES.read_bytes())

        # Small operator tools that use the active source runtime.
        for helper in ("env-audit.mjs", "source-selftest.mjs"):
            helper_path = ROOT / "scripts" / helper
            if helper_path.is_file():
                write_entry(zf, f"scripts/{helper}", helper_path.read_bytes())

        # index.js is written from the real file: it carries the memory flags.
        # cluster.js is a distinct ESM launcher and must not be replaced by the
        # single-process compatibility shim used for legacy entrypoint aliases.
        write_entry(zf, "index.js", ROOT_SHIM.encode("utf-8"))
        write_entry(zf, "cluster.js", (ROOT / "cluster.js").read_bytes())
        for ep in ROOT_ENTRYPOINTS:
            if ep == "dist/backend/index.js":
                continue  # part of the compiled build, never overwritten
            write_entry(zf, ep, ROOT_SHIM.encode("utf-8"))
        for ep in SRC_ENTRYPOINTS:
            write_entry(zf, ep, SRC_SHIM.encode("utf-8"))

        for prefix in ("vendor/ts-shim", "node_modules/typescript"):
            write_entry(zf, f"{prefix}/package.json", TS_SHIM_PKG_JSON.encode("utf-8"))
            write_entry(zf, f"{prefix}/index.cjs", TS_SHIM_INDEX_CJS.encode("utf-8"))

        # Source 5 needs AnimeSalt's TLS fingerprint support on a stock Pterodactyl
        # install. Bundle the pinned JS client and Linux x64 bindings; no npm step.
        write_wreq_runtime(zf)

        # Optional Rust HLS-rewrite accelerator; absent bindings simply mean the
        # TypeScript core runs (native/fast-relay/index.js handles both cases).
        write_fast_relay(zf)

        for file_path in sorted(DIST_DIR.rglob("*")):
            if file_path.is_file():
                rel = file_path.relative_to(ROOT).as_posix()
                write_entry(zf, rel, file_path.read_bytes())

        # The AniList → AnimeSalt JSON is bundled by tsc; carry its upstream MIT
        # notice beside the compiled data so deployment archives preserve attribution.
        write_entry(
            zf,
            "dist/backend/sources/animesalt-data/LICENSE.txt",
            ANIMESALT_MAP_LICENSE.read_bytes(),
        )

    os.replace(tmp_zip, OUT_ZIP)
    print(f"[build-pterodactyl-zip] wrote {OUT_ZIP} ({OUT_ZIP.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
