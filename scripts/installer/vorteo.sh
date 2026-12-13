#!/usr/bin/env bash
# The `vorteo` command. install.sh puts a small shim in ~/.local/bin/vorteo that runs this
# file from the installed release, so an in-app update also updates the command. Every
# installation command uses the installer engine; other invocations run the full CLI.
#
#   vorteo status [--json]        Show the installation's state.
#   vorteo doctor                 Check prerequisites and services, with a fix for each problem.
#   vorteo open                   Open the interface in the browser.
#   vorteo update                 Updates happen in the interface: opens Settings, Maintenance.
#   vorteo repair                 Repair the installation in place.
#   vorteo cancel-upgrade [--check] [--pause-updates|--keep-automatic]
#                                 End an install request the interface cannot cancel.
#   vorteo uninstall [--keep-data] [--yes]
#                                 Remove the installation; --keep-data keeps its state.
#
# The shim sets VORTEO_ROOT (default ~/vorteo) and VORTEO_NODE (the Node.js the installer
# used). The whole file is one function called on the last line.
# shellcheck disable=SC2016 # The node -e programs are single-quoted on purpose.

vorteo_command() {
  local root="${VORTEO_ROOT:-$HOME/vorteo}"
  local node_bin="${VORTEO_NODE:-node}"
  local source_dir="${VORTEO_SOURCE:-$root/source}"
  local installer="$source_dir/scripts/installer"
  local install_address="https://github.com/terran-labs/vorteo/releases/latest/download/install.sh"

  engine() {
    local command="$1"
    shift
    "$node_bin" "$installer/main.mjs" "$command" --root "$root" "$@" </dev/null
  }
  connection() {
    local source_dir="${VORTEO_SOURCE:-$root/source}" platform=linux interactive=""
    local origin="" local_origin="" password_file="" name="" assignments
    if [ "$(uname -s)" = Darwin ]; then platform=macos; fi
    if [ -t 1 ]; then interactive=1; fi
    say() { printf '%s\n' "$*"; }
    # shellcheck source=scripts/installer/connection.sh
    . "$installer/connection.sh" || return 1
    assignments=$(engine status --json | "$node_bin" -e '
      let text = "";
      process.stdin.on("data", chunk => text += chunk).on("end", () => {
        const status = JSON.parse(text);
        const d = status.result || status;
        const q = String.fromCharCode(39);
        for (const [key, value] of Object.entries({origin:d.origin || d.localOrigin, local_origin:d.localOrigin, password_file:d.passwordFile, name:d.name})) {
          if (typeof value !== "string") throw new Error("Missing connection detail: " + key);
          console.log(key + "=" + q + value.split(q).join(q + "\\" + q + q) + q);
        }
      });
    ') || { echo "Could not read connection details. Run: vorteo doctor" >&2; return 1; }
    eval "$assignments"
    show_connection "$origin" "$local_origin" "$password_file" "$name"
  }
  # Prints the interface address from the engine's status: the Tailscale origin when there
  # is one, otherwise the local one.
  address() {
    engine status --json | "$node_bin" -e '
      let text = "";
      process.stdin.on("data", (chunk) => (text += chunk));
      process.stdin.on("end", () => {
        const status = JSON.parse(text);
        const result = status.result || {};
        const origin = status.origin || result.origin || status.localOrigin || result.localOrigin;
        if (!origin) process.exit(1);
        process.stdout.write(origin);
      });
    '
  }
  open_url() {
    if [ "$(uname -s)" = Darwin ] && command -v open >/dev/null 2>&1; then
      open "$1"
    elif command -v xdg-open >/dev/null 2>&1 && { [ -n "${DISPLAY-}" ] || [ -n "${WAYLAND_DISPLAY-}" ]; }; then
      xdg-open "$1" >/dev/null 2>&1
    else
      echo "Open $1 in your browser."
      return 0
    fi
    echo "Opened $1"
  }
  usage() {
    echo "Usage: vorteo <command> [options]"
    echo ""
    echo "  status [--json]                Show the installation's state"
    echo "  doctor                         Check prerequisites and services"
    echo "  open                           Open the interface"
    echo "  update                         Open Settings, Maintenance, where updates happen"
    echo "  repair                         Repair the installation"
    echo "  cancel-upgrade [--check]       End a stuck upgrade the interface cannot cancel"
    echo "  uninstall [--keep-data] [--yes] Remove the installation"
    echo ""
    echo "Other commands run the full CLI, including agent, workspace and factory."
    echo "Installation commands win: status shows installation state; help shows this page."
    echo "Use vorteo daemon status for daemon state, vorteo <CLI command> --help for command help,"
    echo "or vorteo --json --help for root CLI help. The paseo compatibility command also"
    echo "provides direct access to CLI status and help."
  }

  if [ ! -f "$installer/main.mjs" ]; then
    echo "Vorteo is not installed in $root. Install it with: curl -fsSL $install_address | bash" >&2
    return 1
  fi

  local command="${1-}"
  if [ "$#" -gt 0 ]; then shift; fi
  case "$command" in
    status)
      engine status "$@" || return $?
      case " $* " in *" --json "*) ;; *) connection ;; esac
      ;;
    doctor)
      local doctor_status=0
      engine detect --json | "$node_bin" -e '
        let text = "";
        process.stdin.on("data", (chunk) => (text += chunk));
        process.stdin.on("end", () => {
          const report = JSON.parse(text);
          let problems = 0;
          for (const [name, check] of Object.entries(report.prerequisites || {})) {
            const ready = check.ok && check.running !== false && check.loggedIn !== false;
            console.log(`  ${ready ? "✓" : "✗"} ${name}${check.version ? ` ${check.version}` : ""}`);
            if (!ready && check.fix) console.log(`    Fix: ${check.fix}`);
            if (!ready) problems++;
          }
          const kind = report.existing && report.existing.kind;
          console.log(`  ${kind === "current" ? "✓" : "✗"} installation: ${kind || "unknown"}`);
          if (kind !== "current") problems++;
          process.exit(problems ? 1 : 0);
        });
      ' || doctor_status=1
      echo ""
      engine status || doctor_status=1
      if [ "$doctor_status" -ne 0 ]; then
        echo ""
        echo "Fix the items marked ✗. vorteo repair fixes services and files the installer owns."
      fi
      if [ "$doctor_status" -eq 0 ]; then connection || return 1; fi
      return "$doctor_status"
      ;;
    open)
      local url
      url=$(address) || {
        echo "Could not read the interface address. Run: vorteo doctor" >&2
        return 1
      }
      connection || return 1
      open_url "$url"
      ;;
    update)
      echo "Vorteo updates happen in the interface: Settings, Maintenance, Vorteo updates."
      echo "An approved update upgrades the coordinator, the Host and the Dev container together."
      local url
      url=$(address) || {
        echo "Could not read the interface address. Run: vorteo doctor" >&2
        return 1
      }
      connection || return 1
      open_url "${url%/}/settings/maintenance"
      ;;
    repair)
      engine repair "$@" | "$node_bin" "$installer/progress.mjs" --no-result
      local statuses=("${PIPESTATUS[@]}")
      if [ "${statuses[0]}" -ne 0 ] || [ "${statuses[1]}" -ne 0 ]; then
        echo ""
        echo "The repair did not finish. Fix the problem above, then run vorteo repair again."
        return 1
      fi
      connection
      ;;
    cancel-upgrade)
      # Restarts only the coordinator; the engine says what it ended or why it refused.
      engine cancel-upgrade --by "the operator in a terminal" "$@"
      ;;
    uninstall)
      local confirmed="" keep_data="" arg
      local forward=()
      for arg in "$@"; do
        case "$arg" in
          --yes | -y) confirmed=1 ;;
          --keep-data)
            keep_data=1
            forward+=("$arg")
            ;;
          *) forward+=("$arg") ;;
        esac
      done
      if [ -z "$confirmed" ]; then
        if [ -z "$keep_data" ]; then
          echo "This removes Vorteo's services, its Dev container and everything in $root."
        else
          echo "This removes Vorteo's services and keeps the data in $root."
        fi
        if [ ! -t 0 ]; then
          echo "Rerun with --yes to confirm." >&2
          return 3
        fi
        local reply=""
        printf 'Type uninstall to confirm: '
        IFS= read -r reply || return 1
        if [ "$reply" != uninstall ]; then
          echo "Nothing was removed."
          return 4
        fi
      fi
      engine uninstall ${forward[@]+"${forward[@]}"} || return 1
      # Remove the shim once the release it forwards to is gone.
      local shim="$HOME/.local/bin/vorteo"
      if [ ! -f "$installer/vorteo.sh" ] && grep -q "vorteo-command-shim" "$shim" 2>/dev/null; then
        rm -f "$shim"
      fi
      echo "Vorteo was uninstalled."
      ;;
    "" | help | -h | --help) usage ;;
    *)
      # Inspect only target selectors and the command route; Commander still validates argv.
      local explicit_target="${PASEO_HOME:-${PASEO_HOST-}}" first="" second="" third="" arg pending="" operands=""
      for arg in "$command" "$@"; do
        if [ -n "$pending" ]; then
          if [ "$pending" = target ]; then explicit_target=1; fi
          pending=""
          continue
        fi
        if [ -z "$operands" ]; then
          case "$arg" in
            --) operands=1; continue ;;
            --home | --host) pending=target; continue ;;
            --home=* | --host=*) explicit_target=1; continue ;;
            --format | -o | --timeout | --kill-timeout | --port | --listen | --hostnames | --allowed-hosts)
              pending=value; continue ;;
            -*) continue ;;
          esac
        fi
        if [ -z "$first" ]; then first="$arg"
        elif [ -z "$second" ]; then second="$arg"
        elif [ -z "$third" ]; then third="$arg"; fi
      done
      if [ -z "$explicit_target" ]; then
        case "$first:$second:$third" in
          start:* | restart:* | reload:* | onboard:* | daemon:start:* | daemon:stop:* | daemon:restart:* | daemon:run:* | daemon:reload:* | daemon:set-password:* | daemon:config:set | daemon:config:unset | daemon:origins:admit)
            echo "Manage this installation's daemon in Settings, Maintenance (installation controls)." >&2
            return 1
            ;;
        esac
      fi
      local cli_entry="$source_dir/packages/cli/bin/paseo"
      if [ ! -x "$(command -v "$node_bin" 2>/dev/null)" ]; then
        echo "Vorteo cannot run its configured Node runtime ($node_bin). Run: vorteo repair" >&2
        return 1
      fi
      if [ ! -f "$cli_entry" ] || [ ! -f "$source_dir/packages/cli/dist/index.js" ]; then
        echo "Vorteo CLI is not built in $source_dir. Run: vorteo repair" >&2
        return 1
      fi
      if [ -z "$explicit_target" ]; then
        PASEO_HOME=$("$node_bin" -e '
          const fs = require("node:fs"), path = require("node:path");
          const root = process.argv[1];
          const records = [path.join(root, "installation.json"), path.join(root, "host", "installation.json")];
          const record = records.find(file => fs.existsSync(file));
          const journal = path.join(root, "state", "install.json");
          let home;
          if (record) home = JSON.parse(fs.readFileSync(record, "utf8")).hostHome;
          else if (fs.existsSync(journal)) home = JSON.parse(fs.readFileSync(journal, "utf8")).plan?.paths?.hostHome;
          else home = path.join(root, "host", "state", "host");
          if (typeof home !== "string" || !path.isAbsolute(home)) process.exit(1);
          process.stdout.write(home);
        ' "$root" 2>/dev/null) || {
          echo "Vorteo could not read the installation daemon home. Run: vorteo repair" >&2
          return 1
        }
        export PASEO_HOME
      fi
      export VORTEO_CLI_NAME=vorteo
      exec "$node_bin" --disable-warning=DEP0040 "$cli_entry" "$command" "$@"
      ;;
  esac
}

vorteo_command "$@"
