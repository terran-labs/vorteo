/**
 * The programs the delete scan knows. A bare name that is in none of these lists asks: it may
 * delete, or start another program that does. A name is safe to add when the program neither
 * deletes nor runs text or programs it is given; otherwise it belongs in TOOLS with a rule, or
 * nowhere.
 */

const names = (text: string) => new Set(text.trim().split(/\s+/));

/** Programs and shell words that read, print, copy or measure. The scan checks `source` first. */
export const DATA_COMMANDS = names(`
  : [ test true false echo printf print cd pushd popd dirs pwd export unset set shopt setopt
  unsetopt emulate local typeset declare readonly integer float let return exit break continue
  shift wait jobs fg bg disown kill read mapfile readarray getopts zparseopts hash type which
  whence where umask ulimit times history autoload zmodload done fi esac always
  grep egrep fgrep zgrep rg ag head tail cut tr sort uniq wc cat bat tac nl rev fold fmt column
  paste join comm diff cmp diff3 sdiff tee less more ls tree stat file du df basename dirname
  realpath greadlink readlink mktemp mkdir touch ln cp mv gcp gmv chmod chown chgrp chflags xattr
  date gdate sleep seq jot yes shuf split ps pgrep pkill killall lsof uptime hostname uname whoami
  id groups users who tty stty clear tput getconf locale nproc free
  jq yq xmllint plutil strings od hexdump xxd base64 base32 shasum sha1sum sha256sum md5 md5sum
  cksum iconv openssl uuidgen bc expr factor tar unzip zipinfo gzip gunzip zcat bzip2 bunzip2 xz
  unxz zstd dd ditto patch sed gsed curl wget scp rsync nc dig host nslookup ping netstat ifconfig
  route arp traceroute whois top vm_stat iostat vmstat sysctl sw_vers system_profiler pmset
  memory_pressure sample log spctl codesign lipo otool nm open pbcopy pbpaste mdfind mdls
  screencapture sips say afplay ffmpeg ffprobe magick convert identify exiftool pdftotext pandoc
  source . cloc tokei shellcheck shfmt actionlint gitleaks gofmt sqlite3 psql pg_dump mysql man cal
`);

/** Compilers, linters and test runners: harmless but for `clean`, and they run files given. */
export const CODE_COMMANDS = names(`
  tsc tsgo tsx vitest jest mocha ava pytest ruff black mypy pyright isort flake8 eslint prettier
  oxlint oxfmt biome esbuild vite webpack rollup playwright knip swiftc clang clang++ gcc g++ cc
  c++ cmake ninja rustc javac java kotlin scala
`);

/** Tools whose words say what they do. A delete word among the first few asks. */
export const TOOLS = names(`
  docker podman nerdctl kubectl oc helm terraform tofu pulumi cdk cdktf serverless sls gh glab
  npm pnpm yarn bun pip pip3 uv poetry pipx brew gem bundle cargo rustup go swift make gmake just
  gradle gradlew mvn turbo nx expo xcodebuild xcrun xcode-select launchctl defaults security
  tmutil hdiutil networksetup scutil tailscale plistbuddy zip vorteo paseo cua-driver
`);

const DELETE_WORDS =
  "delete|remove|destroy|purge|prune|uninstall|erase|clean|cleanup|distclean|clobber|drop|reset|" +
  "wipe|rm|rmi|autoremove|autoclean|terminate|bootout|unload|unpublish|flush|cleandead|" +
  "remove_director(?:y|ies)";
/** `reset`, `db:reset`, `:app:clean` or `delete-generic-password`. */
const DELETES = new RegExp(
  `^:?(?:[\\w-]+:)*(?:${DELETE_WORDS})(?::[\\w:-]+)?$|^(?:delete|destroy|erase)[\\w-]*$|^(?:clean|drop|purge|remove|reset|wipe)-[\\w-]+$`,
  "i",
);

/** `--clean` or `-removenetworkservice`; `--rm` only tidies up a container. */
const DELETE_OPTION =
  /^--?(?:clean|remove|purge|prune|uninstall|erase|drop|reset|wipe|destroy|delete)(?:=|$)|^-remove\w+$/i;

/** An option that deletes, before a `--` that ends a tool's own options. */
export function deleteOption(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some((word) => DELETE_OPTION.test(word));
}

/** A word that deletes among the first operands of a tool. */
export function namesDelete(operands: readonly string[]): boolean {
  return operands.slice(0, 5).some((word) => word.length < 60 && DELETES.test(word));
}

const SYSTEM_PATH = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+$/;

/**
 * A program named by a path or a file name, such as `./build.sh` or `$HOME/bin/tool`: a script
 * already on disk. A path into a system folder is the same as the bare name.
 */
export function isScriptPath(text: string): boolean {
  if (SYSTEM_PATH.test(text)) return false;
  return (
    /\/[\w.@+-]+$/.test(text) || /^[\w@+-][\w.@+-]*\.(?:sh|bash|zsh|[cm]?[jt]s|py|rb)$/.test(text)
  );
}
