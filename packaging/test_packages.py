"""Check both public Windows distributions without connecting to a game or an account."""
import argparse
import base64
import io
import json
import math
import os
import posixpath
import re
from pathlib import Path, PurePosixPath
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit
from zipfile import ZipFile

from build_windows import DISTRIBUTION_FILES, RAG_REQUIRED, RAG_WORKERS, SCREENSHOTS, package_stem

ROOT = Path(__file__).resolve().parents[1]


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def check_members(archive):
    names = archive.namelist()
    paths = [PurePosixPath(name) for name in names]
    require(all(path.parts and not path.is_absolute() and ".." not in path.parts
                and ":" not in name and "\\" not in name for path, name in zip(paths, names)),
            "Invalid archive member")
    require(len({str(path).casefold() for path in paths}) == len(names), "Duplicate Windows path")
    require(not any(path.name.casefold() == "project_index.json" for path in paths),
            "Local PROJECT_INDEX.json in archive")
    return paths


def check_documents(archive, prefix=""):
    """Validate the guides' inline Markdown links against this archive, never the checkout."""
    files = {item.filename for item in archive.infolist() if not item.is_dir()}
    missing = [name for name in DISTRIBUTION_FILES if prefix + name not in files]
    require(not missing, f"Missing distribution files: {missing}")
    contents = {name: archive.read(prefix + name) for name in DISTRIBUTION_FILES}
    for name, data in contents.items():
        require(data, f"Empty distribution file: {name}")
        if name in SCREENSHOTS:
            require(data.startswith(b"\x89PNG\r\n\x1a\n"), f"Invalid screenshot: {name}")
        if not name.endswith(".md"):
            continue
        text = re.sub(r"^```.*?^```[ \t]*\r?$", "", data.decode("utf-8"), flags=re.M | re.S)
        for url in re.findall(r"\]\(([^)]+)\)", text):
            link = urlsplit(url.strip("<>"))
            if link.scheme in {"https", "http", "mailto"}:
                continue
            path = unquote(link.path)
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), path)) if path else name
            require(not link.scheme and not link.netloc and target in contents,
                    f"Broken local link in {name}: {url}")
            if link.fragment:
                doc = contents[target].decode("utf-8")
                anchor = unquote(link.fragment)
                require(re.search(r'<a\s+(?:id|name)=["\x27]' + re.escape(anchor) + r'["\x27]', doc),
                        f"Broken anchor in {name}: {url}")
    return contents


def inspect_archive(archive, role, *, rag=False, test_build=False):
    required = {"VERSION", "LICENSE", "NOTICE.md", "source.zip", "README.md", "licenses/Python.txt",
                f"SCAPI-{role}.exe", "_internal/runtime/node.exe",
                "_internal/shared/create-identity.ps1", "_internal/shared/desktop_identity.mjs",
                "_internal/shared/secure_transport.mjs", "_internal/shared/protocol.mjs"}
    if role == "Host":
        required.update({"_internal/host/host.mjs", "_internal/host/player_session.py",
                         "_internal/host/history.mjs", "_internal/host/history_profile.mjs",
                         "_internal/host/starcraft_cu_mcp.py", "_internal/host/prompts/operator.md",
                         "_internal/runtime/python/python.exe", "_internal/runtime/python/LICENSE_PYTHON.txt",
                         "_internal/runtime/SCAPI-Firewall.exe"})
        if rag:
            required.update("_internal/runtime/rag/" + name for name in RAG_REQUIRED)
            required.update("_internal/host/" + name for name in RAG_WORKERS)
    else:
        required.update({"SCAPI Voice Worker.exe", "_internal/shared/remote_frontend.mjs"})
    names = check_members(archive)
    require(len({item.parts[0] for item in names}) == 1, "Archive must have one product folder")
    root = names[0].parts[0]
    rel = {"/".join(item.parts[1:]) for item in names}
    documents = check_documents(archive, root + "/")
    require(required <= rel, f"{role} missing files: {sorted(required-rel)}")
    license_bytes = archive.read(root + "/licenses/Python.txt")
    require(license_bytes.strip(), "Empty Python license")
    if role == "Host":
        require(archive.read(root + "/_internal/runtime/python/LICENSE_PYTHON.txt") == license_bytes,
                "Host worker and package Python licenses differ")
    if role == "Desktop":
        require(not test_build and not any(p.startswith("_internal/host/") for p in rel),
                "Host history profile does not belong in Desktop")
        require("_internal/runtime/SCAPI-Firewall.exe" not in rel, "Firewall helper belongs on the game PC")
        require(not any(p.startswith("_internal/runtime/rag/") for p in rel), "Host runtime in Desktop")
    require(not any(p.endswith((".pem", ".pfx", ".sqlite", ".sqlite3", ".db", ".sav", ".scm", ".scx", "StarCraft.exe"))
                    or p.startswith(("_internal/scapi/", "_internal/build/stage5/")) for p in rel),
            "A private identity, game asset, or API build entered the package")
    with ZipFile(io.BytesIO(archive.read(root + "/source.zip"))) as sources:
        source_names = check_members(sources)
        require(check_documents(sources) == documents, "Distribution files differ from source archive")
        other = "host" if role == "Desktop" else "desktop"
        require(not any(path.parts[0].casefold() == other for path in source_names),
                f"Unexpected {other} source in {role}")
        require(sources.testzip() is None, "Damaged source archive")
        expected = "host/codex_player_driver.mjs" if role == "Host" else "desktop/voice_desktop/LICENSE"
        require(expected in sources.namelist(), "Missing corresponding source or notices")
        if role == "Host":
            require("host/firewall/ScapiFirewall.cs" in sources.namelist(), "Missing firewall helper source")
            profile = "host/history_profile.mjs"
            require("host/history.mjs" in sources.namelist() and profile in sources.namelist(),
                    "Missing Host history source")
            require(sources.read(profile).strip() == b"export const HISTORY_PROFILE='public';",
                    "Source archive must retain the public history profile")
            expected_profile = b"export const HISTORY_PROFILE='test';" if test_build else sources.read(profile).strip()
            require(archive.read(f"{root}/_internal/{profile}").strip() == expected_profile,
                    "Unexpected Host history profile")
            if rag:
                require("packaging/prepare_rag.py" in sources.namelist(), "Missing RAG preparation script")
                for case in ("host/tests/test_rag_embed.py", "host/tests/test_save_context_root.mjs"):
                    require(case in sources.namelist(), f"Missing offline check: {case}")
                workers = {"host/" + name for name in RAG_WORKERS}
                workers.update({"host/ai-player-manual.md", "host/protocol.mjs", "host/session_supervisor.mjs"})
                workers.update("host/prompts/" + role_name + ".md"
                               for role_name in ("common", "tactics", "operator", "interaction"))
                workers.update(p for p in sources.namelist()
                               if p.startswith("host/") and p.endswith(".mjs")
                               and not p.endswith(".test.mjs") and not PurePosixPath(p).name.startswith("test_"))
                for name in sorted(workers):
                    if test_build and name == profile:
                        continue  # Checked explicitly above. Only the staged test profile differs.
                    require(name in sources.namelist() and "_internal/" + name in rel,
                            f"Missing Host worker: {name}")
                    require(archive.read(f"{root}/_internal/{name}") == sources.read(name),
                            f"Worker differs from corresponding source: {name}")
        else:
            require("desktop/history_settings.py" in sources.namelist(), "Missing Desktop history settings source")
        require(not any(name.endswith("/backend.mjs") for name in sources.namelist()), "Dev-only entry shipped")
        require(all(not name.startswith(("scapi/", "build/", ".git/", "evidence/"))
                    for name in sources.namelist()), "Non-client content in source archive")
    return root


def run_child(command, environment, cwd, *, data=None):
    return subprocess.run([str(item) for item in command], cwd=cwd, env=environment,
                          input=data, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", check=True, timeout=90).stdout


def check_embedding(bundle, environment):
    rag = bundle / "_internal/runtime/rag"
    worker = bundle / "_internal/host/rag_embed.py"
    request = {"id": "offline", "kind": "query", "texts": ["如何修复受损建筑？"]}
    stdout = run_child([rag / "python.exe", "-B", "-u", worker, "--assets", rag],
                       environment, bundle, data=json.dumps(request) + "\n")
    ready, result = map(json.loads, stdout.splitlines())
    require(ready == {"ready": True} and result.get("id") == request["id"], "Embedding startup failed")
    vector, = result["vectors"]
    require(len(vector) == 384 and math.isclose(math.hypot(*vector), 1.0, abs_tol=1e-5),
            "Expected a normalized E5 embedding")
    return len(vector)


def check_save_context(bundle, environment):
    # Run the checkout's fixture against extracted modules without installing
    # tests in the release. Junction handling can vary between Node copies.
    node = bundle / "_internal/runtime/node.exe"
    host = bundle / "_internal/host"
    fixture = ROOT / "host/tests/test_save_context_root.mjs"
    script = """
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      import {pathToFileURL} from 'node:url';
      import {resolve} from 'node:path';
      const url = pathToFileURL(resolve('tests/test_save_context_root.mjs')).href;
      registerHooks({
        resolve(id, context, next) {
          return id === url ? {shortCircuit:true,url} : next(id, context);
        },
        load(id, context, next) {
          return id === url ? {shortCircuit:true,format:'module',source:readFileSync(process.argv[1])}
                            : next(id, context);
        }
      });
      await import(url);
    """
    try:
        return run_child([node, "--input-type=module", "--test-reporter=tap", "-e", script, fixture],
                         environment, host).strip()
    except subprocess.CalledProcessError as error:
        raise RuntimeError(f"Bundled Node save-context test failed:\n{error.stdout}\n{error.stderr}") from error


def check_grid(bundle, api_root, environment):
    # Observe the public API producer and the Client's actual operator tool response.
    # The transport is a fixture. It does not open a game, model, pipe or socket.
    python = bundle / "_internal/runtime/python/python.exe"
    node = bundle / "_internal/runtime/node.exe"
    generate = ("import json,sys;sys.path.insert(0,sys.argv[1]);"
                "from scapi.placement_grid_image import placement_raster;"
                "g={'columns':3,'rows':1,'grid':['GRF'],'status':'observed'};"
                "print(json.dumps(dict(g,raster=placement_raster(g))))")
    grid = json.loads(run_child([python, "-I", "-c", generate, api_root], environment, bundle))
    require(base64.b64decode(grid["raster"]["data"]).startswith(b"\x89PNG\r\n\x1a\n"), "Invalid API PNG")
    driver = bundle / "_internal/host/codex_player_driver.mjs"
    check = """
      import assert from 'node:assert/strict';
      import {EventEmitter} from 'node:events';
      import {pathToFileURL} from 'node:url';
      import {readFileSync} from 'node:fs';
      const {CodexPlayerDriver} = await import(pathToFileURL(process.argv[1]));
      const grid = JSON.parse(readFileSync(0, 'utf8'));
      for (const image of [true, false]) {
        const rpc = new EventEmitter();
        let reply;
        rpc.respond = (id, value) => { reply = value; };
        const driver = new CodexPlayerDriver(rpc);
        driver.threadId = 'offline-grid';
        driver.transport = {request: async action => {
          assert.equal(action.op, 'activate_button');
          assert(!('placement_image' in action));
          return {id:'fixture', result:{status:'ok'}, feedback:{placement_grid:grid}};
        }};
        driver.receive({id:'render-grid',method:'item/tool/call',params:{
          threadId:driver.threadId,tool:'scapi_action',
          arguments:{op:'activate_button',placement_image:image}}});
        await driver.actionTail;
        assert.equal(reply?.success, true);
        assert.equal(reply.contentItems.length, image ? 2 : 1);
        const text=JSON.parse(reply.contentItems[0].text);
        assert.deepEqual(text.feedback.placement_grid.grid, ['GRF']);
        if(image) assert.equal(reply.contentItems[1].imageUrl,'data:image/png;base64,'+grid.raster.data);
        else assert.equal(text.feedback.placement_grid.color_rows.length,1);
      }
      console.log('API PNG forwarded byte-for-byte; text-only color grid retained.');
    """
    return run_child([node, "--input-type=module", "-e", check, driver], environment, bundle,
                     data=json.dumps(grid)).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--role", choices=("Host", "Desktop"))
    parser.add_argument("--test-build", action="store_true", help="Check the internal test Host")
    parser.add_argument("--inspect-only", action="store_true", help="Check ZIP contents without launching programs")
    parser.add_argument("--check-save-context", action="store_true", help="Exercise the installed Node with checkout tests")
    parser.add_argument("--api-root", type=Path, help="Optional separate public API for grid integration")
    args = parser.parse_args()
    if args.inspect_only and (args.check_save_context or args.api_root):
        parser.error("--inspect-only cannot run integration checks")
    if args.role == "Desktop" and args.check_save_context:
        parser.error("--check-save-context requires the Host package")
    if args.role == "Desktop" and args.test_build:
        parser.error("--test-build is for Host only")
    version = (ROOT / "VERSION").read_text(encoding="ascii").strip()
    for role in (args.role,) if args.role else ("Host", "Desktop"):
        rag = role == "Host"
        test_build = args.test_build and role == "Host"
        zip_path = args.directory / (package_stem(role, version, test_build=test_build) + ".zip")
        with tempfile.TemporaryDirectory(prefix="SCAPI offline package ") as folder, ZipFile(zip_path) as archive:
            temp = Path(folder)
            require(archive.testzip() is None, "Damaged ZIP")
            bundle = temp / inspect_archive(archive, role, rag=rag, test_build=test_build)
            require(bundle.name == zip_path.stem, "Product folder and ZIP name differ")
            require(archive.read(bundle.name + "/VERSION").decode("ascii").strip() == version,
                    "Package version mismatch")
            if args.inspect_only:
                print(json.dumps({"role": role, "zip": zip_path.name, "archive_ok": True}))
                continue
            archive.extractall(temp)
            report = temp / "smoke.json"
            profile = temp / "profile"
            profile.mkdir()
            environment = {**os.environ, "LOCALAPPDATA": str(profile), "APPDATA": str(profile),
                           "USERPROFILE": str(profile), "QT_QPA_PLATFORM": "offscreen",
                           "CODEX_HOME": str(profile / "codex"), "PYTHONDONTWRITEBYTECODE": "1",
                           "SCAPI_STATE_ROOT": str(profile / "state"), "PYTHONNOUSERSITE": "1",
                           "PATH": os.environ["SystemRoot"] + "/System32"}
            for key in ("PYTHONHOME", "PYTHONPATH", "SCAPI_PYTHON", "SCAPI_GAME_EXE", "SCAPI_API_ROOT"):
                environment.pop(key, None)
            run_child([bundle / f"SCAPI-{role}.exe", "--smoke-test", report], environment, temp)
            result = json.loads(report.read_text(encoding="utf-8"))
            if role == "Host" and "ok" not in result:
                require(result.get("host_entry") is True, "Missing Host smoke receipt")
                require(all(value is True for value in result.values()), "Failed Host startup check")
                result = {"checks":result, "ok":True}
            require(result["ok"], f"{role} offline startup failed: {result}")
            if role == "Host":
                if rag:
                    result["offline_embedding_dimensions"] = check_embedding(bundle, environment)
                if args.check_save_context:
                    result["save_context"] = check_save_context(bundle, environment)
                # Exercise the shipped binary without prompting for elevation or writing a rule.
                invalid = subprocess.run(
                    [str(bundle / "_internal/runtime/SCAPI-Firewall.exe"), "check", "0.0.0.0", "47631"],
                    cwd=bundle, env=environment, timeout=15)
                require(invalid.returncode == 12, "Bundled helper must reject a wildcard address")
            if role == "Host" and args.api_root:
                result["public_api_grid"] = check_grid(bundle, args.api_root.resolve(), environment)
            print(json.dumps({"role":role, "zip":zip_path.name, **result}, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
