import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

const PYTHON_CANDIDATES = [
  "/usr/bin/python3",
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
];
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Self-contained root-bound POSIX dir_fd helper.
 *
 * Security invariants:
 * - FD 3 is the already-opened, Node-authorized root directory handle, verified against
 *   (expectedRootDev, expectedRootIno) before any operation; no root path string is opened.
 * - FD 4 (pull mode) is a private 0700 staging root owned by the daemon user outside
 *   workspace writers' control, verified on the same filesystem (st_dev) as the pinned
 *   destination parent_fd (failing closed on cross-device mismatch).
 * - Every traversal, mkdir, stat, stage, publish (linkat/renameat), and cleanup
 *   (unlinkat/rmdir) operates strictly via dir_fd handles.
 * - Pull commit requires both exact byte count and mandatory 64-hex SHA-256 verification
 *   before publishing.
 */
const ROOT_TRANSFER_PYTHON_HELPER = `
import errno, hashlib, json, os, stat, sys

DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
STAGE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
ROOT_FD = 3
STAGE_ROOT_FD = 4

def write_json(obj):
    sys.stdout.buffer.write((json.dumps(obj, separators=(",", ":")) + "\\n").encode("utf-8"))
    sys.stdout.buffer.flush()

def require_dir_fd_support():
    required = (os.open, os.mkdir, os.stat, os.link, os.rename, os.unlink, os.rmdir)
    if not all(fn in os.supports_dir_fd for fn in required):
        raise OSError(errno.ENOSYS, "POSIX dir_fd operations are unsupported on this platform")

def verify_inherited_dir_fd(fd, expected_dev, expected_ino, label, require_private=False):
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode):
        raise OSError(errno.ENOTDIR, f"Host transfer refused: inherited {label} handle is not a directory")
    if st.st_dev != int(expected_dev) or st.st_ino != int(expected_ino):
        raise OSError(errno.EACCES, f"Host transfer refused: inherited {label} identity mismatch")
    if require_private:
        if st.st_uid != os.geteuid():
            raise OSError(errno.EACCES, f"Host transfer refused: {label} is not owned by the daemon user")
        if (st.st_mode & 0o077) != 0:
            raise OSError(errno.EACCES, f"Host transfer refused: {label} permissions are not private (0700)")
    return st

def open_step_dir(parent_fd, seg, create_missing):
    try:
        return os.open(seg, DIR_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        if not create_missing:
            raise
        try:
            os.mkdir(seg, 0o755, dir_fd=parent_fd)
        except FileExistsError:
            pass
        return os.open(seg, DIR_FLAGS, dir_fd=parent_fd)
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.EMLINK):
            raise OSError(errno.ELOOP, f"Host transfer refused: parent directory traverses a symbolic link: {seg}")
        if e.errno == errno.ENOTDIR:
            try:
                st = os.stat(seg, dir_fd=parent_fd, follow_symlinks=False)
                if stat.S_ISLNK(st.st_mode):
                    raise OSError(errno.ELOOP, f"Host transfer refused: parent directory traverses a symbolic link: {seg}")
            except OSError as st_err:
                if st_err.errno == errno.ELOOP:
                    raise
            raise OSError(errno.ENOTDIR, f"Host transfer refused: parent path component is not a directory: {seg}")
        raise

def verify_root_from_slash(expected_dev, expected_ino, real_root):
    if not isinstance(real_root, str) or not real_root.startswith("/"):
        raise OSError(errno.EINVAL, "Host transfer refused: authorized root path must be absolute")
    slash_fd = os.open("/", os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0))
    cur_fd = slash_fd
    try:
        segs = [s for s in real_root.split("/") if s and s != "."]
        for seg in segs:
            next_fd = open_step_dir(cur_fd, seg, False)
            os.close(cur_fd)
            cur_fd = next_fd
        st = os.fstat(cur_fd)
        if st.st_dev != int(expected_dev) or st.st_ino != int(expected_ino):
            raise OSError(errno.EACCES, "Host transfer refused: authorized root changed during acquisition")
    finally:
        try:
            os.close(cur_fd)
        except OSError:
            pass

def parse_denied_identities(raw):
    denied = set()
    for item in raw or []:
        denied.add((int(item["dev"]), int(item["ino"])))
    return denied

def check_not_denied_fd(fd, denied_ids):
    if not denied_ids:
        return
    st = os.fstat(fd)
    if (st.st_dev, st.st_ino) in denied_ids:
        raise OSError(errno.EACCES, "Host transfer refused: path targets a protected Host directory")

def walk_parent_fd(root_fd, parent_segments, mode, denied_ids=None):
    cur_fd = os.dup(root_fd)
    try:
        check_not_denied_fd(cur_fd, denied_ids)
        for seg in parent_segments:
            if seg in (".ssh", ".gemini"):
                raise OSError(errno.EACCES, f"Host transfer refused: path targets a protected {seg} path")
            try:
                next_fd = open_step_dir(cur_fd, seg, mode == "create-missing")
            except FileNotFoundError:
                if mode == "allow-missing-tail":
                    os.close(cur_fd)
                    return None
                raise
            os.close(cur_fd)
            cur_fd = next_fd
            check_not_denied_fd(cur_fd, denied_ids)
        return cur_fd
    except Exception:
        try:
            os.close(cur_fd)
        except OSError:
            pass
        raise

def run_preflight(cfg):
    verify_inherited_dir_fd(ROOT_FD, cfg["expectedRootDev"], cfg["expectedRootIno"], "authorized root")
    verify_root_from_slash(cfg["expectedRootDev"], cfg["expectedRootIno"], cfg["realRoot"])
    denied_ids = parse_denied_identities(cfg.get("deniedIdentities"))
    segs = cfg["segments"]
    parent_segs = segs[:-1]
    final_name = segs[-1]
    if final_name in (".ssh", ".gemini"):
        raise OSError(errno.EACCES, f"Host transfer refused: path targets a protected {final_name} path")
    pre_fd = walk_parent_fd(ROOT_FD, parent_segs, "allow-missing-tail", denied_ids)
    if pre_fd is not None:
        try:
            st = assert_target_not_symlink(pre_fd, final_name)
            if st is not None and (st.st_dev, st.st_ino) in denied_ids:
                raise OSError(errno.EACCES, "Host transfer refused: path targets a protected Host directory")
        finally:
            os.close(pre_fd)
    write_json({"ok": True, "parentExists": pre_fd is not None})

def assert_target_not_symlink(parent_fd, name):
    try:
        st = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(st.st_mode):
        raise OSError(errno.ELOOP, f"Host transfer refused: destination is a symbolic link: {name}")
    return st

def read_exact(stream, length):
    chunks = []
    remaining = length
    while remaining > 0:
        data = stream.read(remaining)
        if not data:
            raise EOFError("unexpected EOF while reading binary frame")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)

def run_push(cfg):
    verify_inherited_dir_fd(ROOT_FD, cfg["expectedRootDev"], cfg["expectedRootIno"], "authorized root")
    denied_ids = parse_denied_identities(cfg.get("deniedIdentities"))
    parent_fd = None
    file_fd = None
    try:
        segs = cfg["segments"]
        parent_fd = walk_parent_fd(ROOT_FD, segs[:-1], "require-existing", denied_ids)
        final_name = segs[-1]
        if final_name in (".ssh", ".gemini"):
            raise OSError(errno.EACCES, f"Host transfer refused: path targets a protected {final_name} path")
        try:
            file_fd = os.open(final_name, READ_FLAGS, dir_fd=parent_fd)
        except OSError as e:
            if e.errno in (errno.ELOOP, errno.EMLINK):
                raise OSError(errno.ELOOP, f"Host transfer refused: source is a symbolic link: {final_name}")
            raise
        st = os.fstat(file_fd)
        if (st.st_dev, st.st_ino) in denied_ids:
            raise OSError(errno.EACCES, "Host transfer refused: path targets a protected Host directory")
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, f"Host transfer refused: source is not a regular file: {final_name}")
        h = hashlib.sha256()
        offset = 0
        while offset < st.st_size:
            data = os.pread(file_fd, min(262144, st.st_size - offset), offset)
            if not data:
                break
            h.update(data)
            offset += len(data)
        pst = os.fstat(parent_fd)
        write_json({
            "ok": True,
            "size": st.st_size,
            "sha256": h.hexdigest(),
            "parentDev": pst.st_dev,
            "parentIno": pst.st_ino,
        })
        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                break
            cmd = json.loads(line.decode("utf-8"))
            op = cmd.get("op")
            if op == "read":
                off = int(cmd["offset"])
                length = int(cmd["length"])
                buf = os.pread(file_fd, length, off)
                write_json({"ok": True, "len": len(buf)})
                if buf:
                    sys.stdout.buffer.write(buf)
                    sys.stdout.buffer.flush()
            elif op == "close":
                write_json({"ok": True})
                break
            else:
                write_json({"ok": False, "error": f"unknown push op: {op}"})
    finally:
        for fd in (file_fd, parent_fd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

def cleanup_private_stage(stage_fd, stage_subdir, tmp_fd, payload_present):
    if tmp_fd is not None:
        try:
            os.close(tmp_fd)
        except OSError:
            pass
    if stage_fd is not None:
        if payload_present:
            try:
                os.unlink("payload", dir_fd=stage_fd)
            except OSError:
                pass
        try:
            os.close(stage_fd)
        except OSError:
            pass
    if stage_subdir is not None:
        try:
            os.rmdir(stage_subdir, dir_fd=STAGE_ROOT_FD)
        except OSError:
            pass

def run_pull(cfg):
    verify_inherited_dir_fd(ROOT_FD, cfg["expectedRootDev"], cfg["expectedRootIno"], "authorized root")
    denied_ids = parse_denied_identities(cfg.get("deniedIdentities"))
    stage_root_st = verify_inherited_dir_fd(
        STAGE_ROOT_FD,
        cfg["expectedStageDev"],
        cfg["expectedStageIno"],
        "private staging root",
        require_private=True,
    )
    parent_fd = None
    stage_fd = None
    stage_subdir = None
    tmp_fd = None
    payload_present = False
    tmp_identity = None
    segs = cfg["segments"]
    parent_segs = segs[:-1]
    final_name = segs[-1]
    if final_name in (".ssh", ".gemini"):
        raise OSError(errno.EACCES, f"Host transfer refused: path targets a protected {final_name} path")
    allow_overwrite = bool(cfg["allowOverwrite"])
    sim_link_err = cfg.get("simulateLinkErrorCode")
    sim_cross_dev = bool(cfg.get("simulateCrossDevice"))
    h = hashlib.sha256()
    written_bytes = 0
    try:
        # Step 1: preflight without creating missing directories.
        pre_fd = walk_parent_fd(ROOT_FD, parent_segs, "allow-missing-tail", denied_ids)
        if pre_fd is not None:
            try:
                existing = assert_target_not_symlink(pre_fd, final_name)
                if existing is not None and (existing.st_dev, existing.st_ino) in denied_ids:
                    raise OSError(errno.EACCES, "Host transfer refused: path targets a protected Host directory")
                if existing is not None and not allow_overwrite:
                    raise OSError(errno.EEXIST, f"Destination file already exists and overwrite is false: {final_name}")
            finally:
                os.close(pre_fd)
        write_json({"ok": True, "preflight": True})

        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                break
            cmd = json.loads(line.decode("utf-8"))
            op = cmd.get("op")
            if op == "stage":
                parent_fd = walk_parent_fd(ROOT_FD, parent_segs, "create-missing", denied_ids)
                pst = os.fstat(parent_fd)
                if sim_cross_dev or pst.st_dev != stage_root_st.st_dev:
                    raise OSError(
                        errno.EXDEV,
                        "Host transfer refused: private staging directory is on a different filesystem than destination",
                    )
                existing = assert_target_not_symlink(parent_fd, final_name)
                if existing is not None and not allow_overwrite:
                    raise OSError(errno.EEXIST, f"Destination file already exists and overwrite is false: {final_name}")
                sub = f"s-{os.getpid()}-{os.urandom(8).hex()}"
                os.mkdir(sub, 0o700, dir_fd=STAGE_ROOT_FD)
                stage_subdir = sub
                stage_fd = os.open(sub, DIR_FLAGS, dir_fd=STAGE_ROOT_FD)
                tmp_fd = os.open("payload", STAGE_FLAGS, 0o600, dir_fd=stage_fd)
                payload_present = True
                tst = os.fstat(tmp_fd)
                tmp_identity = (tst.st_dev, tst.st_ino)
                write_json({"ok": True, "stageSubdir": stage_subdir, "parentDev": pst.st_dev, "parentIno": pst.st_ino})
            elif op == "write":
                if tmp_fd is None:
                    raise RuntimeError("pull session not staged")
                length = int(cmd["len"])
                if length < 0:
                    raise ValueError("negative chunk length")
                data = read_exact(sys.stdin.buffer, length)
                h.update(data)
                view = memoryview(data)
                pos = 0
                while pos < len(view):
                    n = os.write(tmp_fd, view[pos:])
                    if n <= 0:
                        raise OSError(errno.EIO, "short write")
                    pos += n
                written_bytes += len(data)
                write_json({"ok": True})
            elif op == "commit":
                if parent_fd is None or stage_fd is None or tmp_fd is None:
                    raise RuntimeError("pull session not staged")
                expected_bytes = cmd.get("expectedBytes")
                expected_sha = cmd.get("expectedSha256")
                if not isinstance(expected_bytes, int) or isinstance(expected_bytes, bool) or expected_bytes < 0:
                    raise ValueError("Host transfer refused: missing or invalid expectedBytes metadata")
                if not isinstance(expected_sha, str) or len(expected_sha) != 64:
                    raise ValueError("Host transfer refused: missing or invalid expectedSha256 metadata")
                expected_sha_lower = expected_sha.lower()
                if any(ch not in "0123456789abcdef" for ch in expected_sha_lower):
                    raise ValueError("Host transfer refused: expectedSha256 must be 64 hex characters")
                if written_bytes != expected_bytes:
                    raise ValueError(f"Host transfer refused: byte count mismatch (expected {expected_bytes}, received {written_bytes})")
                actual_sha = h.hexdigest()
                if actual_sha != expected_sha_lower:
                    raise ValueError(f"Pulled file SHA-256 mismatch (expected {expected_sha_lower}, got {actual_sha})")
                os.fchmod(tmp_fd, 0o644)
                os.fsync(tmp_fd)
                os.close(tmp_fd)
                tmp_fd = None
                cur_tmp_st = os.stat("payload", dir_fd=stage_fd, follow_symlinks=False)
                if (cur_tmp_st.st_dev, cur_tmp_st.st_ino) != tmp_identity:
                    raise OSError(errno.EIO, "Host transfer refused: staged file identity changed")
                assert_target_not_symlink(parent_fd, final_name)
                if allow_overwrite:
                    os.rename("payload", final_name, src_dir_fd=stage_fd, dst_dir_fd=parent_fd)
                    payload_present = False
                else:
                    try:
                        if sim_link_err:
                            err_no = getattr(errno, sim_link_err, errno.ENOSYS)
                            raise OSError(err_no, f"simulated {sim_link_err}")
                        os.link("payload", final_name, src_dir_fd=stage_fd, dst_dir_fd=parent_fd)
                    except FileExistsError:
                        raise OSError(errno.EEXIST, f"Destination file already exists and overwrite is false: {final_name}")
                    except OSError as e:
                        code_name = errno.errorcode.get(e.errno, str(e.errno))
                        raise OSError(e.errno, f"Host transfer refused: atomic no-replace commit is unavailable ({code_name})")
                cleanup_private_stage(stage_fd, stage_subdir, None, payload_present)
                stage_fd = None
                stage_subdir = None
                payload_present = False
                write_json({"ok": True, "sha256": actual_sha, "bytes": written_bytes})
                break
            elif op == "abort":
                cleanup_private_stage(stage_fd, stage_subdir, tmp_fd, payload_present)
                tmp_fd = None
                stage_fd = None
                stage_subdir = None
                payload_present = False
                write_json({"ok": True})
                break
            else:
                write_json({"ok": False, "error": f"unknown pull op: {op}"})
    finally:
        cleanup_private_stage(stage_fd, stage_subdir, tmp_fd, payload_present)
        if parent_fd is not None:
            try:
                os.close(parent_fd)
            except OSError:
                pass

def main():
    try:
        require_dir_fd_support()
        cfg = json.loads(sys.argv[1])
        if cfg["mode"] == "preflight":
            run_preflight(cfg)
        elif cfg["mode"] == "push":
            run_push(cfg)
        elif cfg["mode"] == "pull":
            run_pull(cfg)
        else:
            raise ValueError(f"unsupported mode: {cfg.get('mode')}")
    except Exception as e:
        write_json({"ok": False, "error": str(e)})
        sys.exit(1)

if __name__ == "__main__":
    main()
`;

function isSameOrWithinDir(candidatePath: string, rootPath: string): boolean {
  const normRoot = path.resolve(rootPath);
  const normCandidate = path.resolve(candidatePath);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

export function computeRelativeSegmentsInRoot(
  localPath: string,
  authorizedRoot: string,
  realRoot: string,
): string[] {
  const resolvedRoot = path.resolve(authorizedRoot);
  const resolvedLocal = path.isAbsolute(localPath)
    ? path.resolve(localPath)
    : path.resolve(realRoot, localPath);
  let rel: string;
  if (isSameOrWithinDir(resolvedLocal, realRoot)) {
    rel = path.relative(realRoot, resolvedLocal);
  } else if (isSameOrWithinDir(resolvedLocal, resolvedRoot)) {
    rel = path.relative(resolvedRoot, resolvedLocal);
  } else {
    throw new Error(
      `Host transfer refused: path "${localPath}" is outside the authorized workspace root`,
    );
  }
  const segments = rel.split(path.sep).filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0 || segments.includes("..")) {
    throw new Error(
      `Host transfer refused: path "${localPath}" is outside the authorized workspace root`,
    );
  }
  return segments;
}

export function validateSha256Hex(sha256: unknown): string {
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    throw new Error("Host transfer refused: peer omitted or sent malformed 64-hex SHA-256 digest");
  }
  return sha256.toLowerCase();
}

export function validateTotalBytes(totalBytes: unknown): number {
  if (
    typeof totalBytes !== "number" ||
    !Number.isInteger(totalBytes) ||
    totalBytes < 0 ||
    !Number.isSafeInteger(totalBytes)
  ) {
    throw new Error("Host transfer refused: peer sent invalid totalBytes metadata");
  }
  return totalBytes;
}

async function resolvePythonExecutable(override?: string): Promise<string> {
  if (override) {
    return override;
  }
  for (const candidate of PYTHON_CANDIDATES) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return "python3";
}

function defaultPrivateStagingRoot(): string {
  const uid = process.getuid?.() ?? process.pid;
  return path.join(os.tmpdir(), `vorteo-node-stage-${uid}`);
}

export interface DeniedDirectoryIdentity {
  dev: number;
  ino: number;
}

export interface WorkspaceRootIdentity {
  dev: number;
  ino: number;
  canonicalPath: string;
}

export interface AuthorizedRootHandle {
  realRoot: string;
  handle: FileHandle;
  dev: number;
  ino: number;
  deniedIdentities?: DeniedDirectoryIdentity[];
}

/**
 * Captures the trusted (dev, ino, canonicalPath) identity of a workspace directory at
 * workspace/thread grant time without following a symlink at the final component.
 */
export async function captureWorkspaceRootIdentity(
  workspaceCwd: string,
): Promise<WorkspaceRootIdentity> {
  const resolved = path.resolve(workspaceCwd);
  const handle = await open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    const st = await handle.stat();
    if (!st.isDirectory()) {
      throw new Error("Workspace grant refused: workspace path is not a directory");
    }
    const canonicalPath = await realpath(resolved);
    const lst = await lstat(canonicalPath);
    if (
      lst.isSymbolicLink() ||
      Number(lst.dev) !== Number(st.dev) ||
      Number(lst.ino) !== Number(st.ino)
    ) {
      throw new Error("Workspace grant refused: workspace path changed during capture");
    }
    return {
      dev: Number(st.dev),
      ino: Number(st.ino),
      canonicalPath,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function openAuthorizedRootHandle(
  authorizedRoot: string,
  deniedIdentities?: DeniedDirectoryIdentity[],
  expectedGrantIdentity?: WorkspaceRootIdentity,
): Promise<AuthorizedRootHandle> {
  const targetPath = expectedGrantIdentity
    ? path.resolve(authorizedRoot)
    : await realpath(authorizedRoot);
  let handle: FileHandle;
  try {
    handle = await open(
      targetPath,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new Error(
        "Host transfer refused: workspace path is a symbolic link or non-directory and no longer denotes the granted directory",
        { cause: err },
      );
    }
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isDirectory()) {
      throw new Error("Host transfer refused: authorized root is not a directory");
    }
    const dev = Number(st.dev);
    const ino = Number(st.ino);
    if (
      expectedGrantIdentity &&
      (dev !== expectedGrantIdentity.dev || ino !== expectedGrantIdentity.ino)
    ) {
      throw new Error(
        "Host transfer refused: workspace path no longer denotes the granted directory",
      );
    }
    return {
      realRoot: expectedGrantIdentity ? expectedGrantIdentity.canonicalPath : targetPath,
      handle,
      dev,
      ino,
      ...(deniedIdentities?.length ? { deniedIdentities } : {}),
    };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Verifies the already-opened AuthorizedRootHandle from `/` using O_NOFOLLOW dir_fd traversal
 * and evaluates path policy directly on that exact same handle (zero Node pathname walk).
 */
export async function preflightAuthorizedRootPath(
  authorizedRoot: AuthorizedRootHandle,
  segments: readonly string[],
  options?: { pythonExecutable?: string; realRootOverride?: string },
): Promise<{ parentExists: boolean }> {
  let helper: Awaited<ReturnType<typeof spawnRootTransferHelper>>;
  try {
    helper = await spawnRootTransferHelper(
      {
        mode: "preflight",
        realRoot: options?.realRootOverride ?? authorizedRoot.realRoot,
        segments,
        expectedRootDev: authorizedRoot.dev,
        expectedRootIno: authorizedRoot.ino,
        deniedIdentities: authorizedRoot.deniedIdentities ?? [],
      },
      [authorizedRoot.handle.fd],
      options?.pythonExecutable,
    );
  } catch (err) {
    throw new Error("Host transfer refused: root-bound POSIX dir_fd helper is unavailable", {
      cause: err,
    });
  }
  const { proc, stdin, reader, stderrRef } = helper;
  try {
    const res = await reader.readJsonLine<{
      ok: boolean;
      error?: string;
      parentExists?: boolean;
    }>();
    if (!res.ok) {
      throw formatHelperError(res, stderrRef.text, "Host transfer authorization preflight failed");
    }
    return { parentExists: Boolean(res.parentExists) };
  } finally {
    stdin.end();
    proc.kill("SIGTERM");
  }
}

async function openPrivateStagingRootHandle(stagingRootDir: string): Promise<{
  handle: FileHandle;
  dev: number;
  ino: number;
}> {
  const resolved = path.resolve(stagingRootDir);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  const handle = await open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    const st = await handle.stat();
    if (!st.isDirectory()) {
      throw new Error("Host transfer refused: private staging root is not a directory");
    }
    if (process.getuid && st.uid !== process.getuid()) {
      throw new Error("Host transfer refused: private staging root is not owned by daemon user");
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error("Host transfer refused: private staging root permissions are not 0700");
    }
    return { handle, dev: Number(st.dev), ino: Number(st.ino) };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

class BinaryLineReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(proc: ChildProcess, stdout: Readable) {
    stdout.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    stdout.on("end", () => {
      this.ended = true;
      this.notify();
    });
    proc.on("error", (err) => {
      this.failure = err;
      this.ended = true;
      this.notify();
    });
    proc.on("exit", (code) => {
      if (code && code !== 0 && !this.failure) {
        this.failure = new Error(`Root-bound transfer helper exited with code ${code}`);
      }
      this.ended = true;
      this.notify();
    });
  }

  private notify(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private waitMore(): Promise<void> {
    if (this.ended) {
      return Promise.reject(
        this.failure ?? new Error("Root-bound transfer helper closed stdout unexpectedly"),
      );
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async readJsonLine<T extends Record<string, unknown>>(): Promise<T> {
    while (true) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl !== -1) {
        const line = this.buffer.subarray(0, nl).toString("utf8");
        this.buffer = this.buffer.subarray(nl + 1);
        return JSON.parse(line) as T;
      }
      await this.waitMore();
    }
  }

  async readExact(length: number): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0);
    while (this.buffer.length < length) {
      await this.waitMore();
    }
    const out = Buffer.from(this.buffer.subarray(0, length));
    this.buffer = this.buffer.subarray(length);
    return out;
  }
}

async function writeStreamChunk(stdin: Writable, data: Buffer | string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stdin.write(data, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

async function spawnRootTransferHelper(
  cfg: Record<string, unknown>,
  inheritedFds: readonly number[],
  pythonExecutable?: string,
): Promise<{
  proc: ChildProcess;
  stdin: Writable;
  reader: BinaryLineReader;
  stderrRef: { text: string };
}> {
  const python = await resolvePythonExecutable(pythonExecutable);
  const stderrRef = { text: "" };
  const proc = spawn(python, ["-I", "-B", "-c", ROOT_TRANSFER_PYTHON_HELPER, JSON.stringify(cfg)], {
    stdio: ["pipe", "pipe", "pipe", ...inheritedFds],
  });
  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    proc.kill("SIGTERM");
    throw new Error("Root-bound transfer helper failed to open stdio pipes");
  }
  const stdin = proc.stdin;
  const stdout = proc.stdout;
  // A helper that closed its input makes the stream emit "error" as well as failing the write.
  // The write callback tells the caller; without a listener the event would end the Host.
  stdin.on("error", () => undefined);
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderrRef.text.length < 4096) {
      stderrRef.text += chunk.toString("utf8");
    }
  });
  const reader = new BinaryLineReader(proc, stdout);
  return { proc, stdin, reader, stderrRef };
}

function formatHelperError(
  res: { ok?: boolean; error?: string },
  stderrText: string,
  fallback: string,
): Error {
  if (res.error) return new Error(res.error);
  const trimmed = stderrText.trim();
  return new Error(trimmed ? `${fallback}: ${trimmed}` : fallback);
}

export interface RootPushSession {
  size: number;
  sha256: string;
  finalPath: string;
  readChunk: (offset: number, length: number) => Promise<Buffer>;
  close: () => Promise<void>;
}

export async function openRootPushSession(
  authorizedRoot: string | AuthorizedRootHandle,
  localPath: string,
  options?: {
    pythonExecutable?: string;
  },
): Promise<RootPushSession> {
  const ownsRootHandle = typeof authorizedRoot === "string";
  const root = ownsRootHandle ? await openAuthorizedRootHandle(authorizedRoot) : authorizedRoot;
  let helper: Awaited<ReturnType<typeof spawnRootTransferHelper>>;
  let finalPath: string;
  try {
    const rootPathForRel = ownsRootHandle ? authorizedRoot : root.realRoot;
    const segments = computeRelativeSegmentsInRoot(localPath, rootPathForRel, root.realRoot);
    finalPath = path.join(root.realRoot, ...segments);
    helper = await spawnRootTransferHelper(
      {
        mode: "push",
        segments,
        expectedRootDev: root.dev,
        expectedRootIno: root.ino,
        deniedIdentities: root.deniedIdentities ?? [],
      },
      [root.handle.fd],
      options?.pythonExecutable,
    );
  } catch (err) {
    if (ownsRootHandle) {
      await root.handle.close().catch(() => {});
    }
    if (err instanceof Error && err.message.includes("outside the authorized workspace root")) {
      throw err;
    }
    throw new Error("Host transfer refused: root-bound POSIX dir_fd helper is unavailable", {
      cause: err,
    });
  } finally {
    if (ownsRootHandle) {
      await root.handle.close().catch(() => {});
    }
  }

  const { proc, stdin, reader, stderrRef } = helper;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await writeStreamChunk(stdin, `${JSON.stringify({ op: "close" })}\n`);
      await reader.readJsonLine().catch(() => {});
    } catch {
      // ignore on shutdown
    }
    stdin.end();
    proc.kill("SIGTERM");
  };

  try {
    const init = await reader.readJsonLine<{
      ok: boolean;
      error?: string;
      size?: number;
      sha256?: string;
    }>();
    if (!init.ok || init.size === undefined || !init.sha256) {
      throw formatHelperError(init, stderrRef.text, "Host transfer push initialization failed");
    }
    return {
      size: init.size,
      sha256: init.sha256,
      finalPath,
      readChunk: async (offset: number, length: number) => {
        await writeStreamChunk(stdin, `${JSON.stringify({ op: "read", offset, length })}\n`);
        const hdr = await reader.readJsonLine<{ ok: boolean; error?: string; len?: number }>();
        if (!hdr.ok || hdr.len === undefined) {
          throw formatHelperError(hdr, stderrRef.text, "Host transfer push chunk read failed");
        }
        return reader.readExact(hdr.len);
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export interface RootPullSession {
  finalPath: string;
  stage: () => Promise<{ stageSubdir: string; parentDev: number; parentIno: number }>;
  writeChunk: (chunk: Buffer) => Promise<void>;
  commit: (
    expectedBytes: number,
    expectedSha256: string,
  ) => Promise<{ sha256: string; bytes: number }>;
  abort: () => Promise<void>;
}

export async function openRootPullSession(
  authorizedRoot: string | AuthorizedRootHandle,
  localPath: string,
  options: {
    allowOverwrite: boolean;
    privateStagingRoot?: string;
    pythonExecutable?: string;
    simulateLinkErrorCode?: string;
    simulateCrossDevice?: boolean;
  },
): Promise<RootPullSession> {
  const ownsRootHandle = typeof authorizedRoot === "string";
  const root = ownsRootHandle ? await openAuthorizedRootHandle(authorizedRoot) : authorizedRoot;
  const stagingRootDir = options.privateStagingRoot ?? defaultPrivateStagingRoot();
  let stageRoot: Awaited<ReturnType<typeof openPrivateStagingRootHandle>> | null = null;
  let helper: Awaited<ReturnType<typeof spawnRootTransferHelper>>;
  let finalPath: string;

  try {
    const rootPathForRel = ownsRootHandle ? authorizedRoot : root.realRoot;
    const segments = computeRelativeSegmentsInRoot(localPath, rootPathForRel, root.realRoot);
    finalPath = path.join(root.realRoot, ...segments);
    stageRoot = await openPrivateStagingRootHandle(stagingRootDir);
    helper = await spawnRootTransferHelper(
      {
        mode: "pull",
        segments,
        allowOverwrite: options.allowOverwrite,
        expectedRootDev: root.dev,
        expectedRootIno: root.ino,
        expectedStageDev: stageRoot.dev,
        expectedStageIno: stageRoot.ino,
        deniedIdentities: root.deniedIdentities ?? [],
        ...(options.simulateLinkErrorCode
          ? { simulateLinkErrorCode: options.simulateLinkErrorCode }
          : {}),
        ...(options.simulateCrossDevice ? { simulateCrossDevice: true } : {}),
      },
      [root.handle.fd, stageRoot.handle.fd],
      options.pythonExecutable,
    );
  } catch (err) {
    if (ownsRootHandle) {
      await root.handle.close().catch(() => {});
    }
    await stageRoot?.handle.close().catch(() => {});
    if (err instanceof Error && err.message.startsWith("Host transfer refused:")) {
      throw err;
    }
    throw new Error("Host transfer refused: root-bound POSIX dir_fd helper is unavailable", {
      cause: err,
    });
  } finally {
    if (ownsRootHandle) {
      await root.handle.close().catch(() => {});
    }
    await stageRoot?.handle.close().catch(() => {});
  }

  const { proc, stdin, reader, stderrRef } = helper;
  let finished = false;
  const abort = async () => {
    if (finished) return;
    finished = true;
    try {
      await writeStreamChunk(stdin, `${JSON.stringify({ op: "abort" })}\n`);
      await reader.readJsonLine().catch(() => {});
    } catch {
      // helper cleans up private staging in finally on EOF/exit
    }
    stdin.end();
    proc.kill("SIGTERM");
  };

  try {
    const preflight = await reader.readJsonLine<{ ok: boolean; error?: string }>();
    if (!preflight.ok) {
      throw formatHelperError(preflight, stderrRef.text, "Host transfer pull preflight failed");
    }
  } catch (err) {
    await abort();
    throw err;
  }

  return {
    finalPath,
    stage: async () => {
      await writeStreamChunk(stdin, `${JSON.stringify({ op: "stage" })}\n`);
      const res = await reader.readJsonLine<{
        ok: boolean;
        error?: string;
        stageSubdir?: string;
        parentDev?: number;
        parentIno?: number;
      }>();
      if (
        !res.ok ||
        !res.stageSubdir ||
        res.parentDev === undefined ||
        res.parentIno === undefined
      ) {
        throw formatHelperError(res, stderrRef.text, "Host transfer pull staging failed");
      }
      return { stageSubdir: res.stageSubdir, parentDev: res.parentDev, parentIno: res.parentIno };
    },
    writeChunk: async (chunk: Buffer) => {
      await writeStreamChunk(stdin, `${JSON.stringify({ op: "write", len: chunk.length })}\n`);
      if (chunk.length > 0) {
        await writeStreamChunk(stdin, chunk);
      }
      const res = await reader.readJsonLine<{ ok: boolean; error?: string }>();
      if (!res.ok) {
        throw formatHelperError(res, stderrRef.text, "Host transfer pull write failed");
      }
    },
    commit: async (expectedBytes: number, expectedSha256: string) => {
      const validBytes = validateTotalBytes(expectedBytes);
      const validSha = validateSha256Hex(expectedSha256);
      await writeStreamChunk(
        stdin,
        `${JSON.stringify({ op: "commit", expectedBytes: validBytes, expectedSha256: validSha })}\n`,
      );
      const res = await reader.readJsonLine<{
        ok: boolean;
        error?: string;
        sha256?: string;
        bytes?: number;
      }>();
      finished = true;
      stdin.end();
      if (!res.ok || !res.sha256 || res.bytes === undefined) {
        proc.kill("SIGTERM");
        throw formatHelperError(res, stderrRef.text, "Host transfer pull commit failed");
      }
      return { sha256: res.sha256, bytes: res.bytes };
    },
    abort,
  };
}
