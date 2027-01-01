#!/bin/sh
# Start the mica server, or run one of its admin commands.
#
# Two jobs. First, move the container user onto PUID/PGID so files written into the
# mounted volumes belong to you on the host. Second, turn a few environment variables
# into the flags the launcher expects, because a container UI can set variables but
# cannot easily set a repeated command flag.
set -eu

SERVER_ENTRY=/app/packages/cli/src/server-main.ts
COMBINED_ENTRY=/app/packages/cli/src/main.ts

HOME_DIR="${HOME:-/home/bun}"
# The mounted state volume.
STATE_DIR="$HOME_DIR/.mica"
# Everything this server owns: preferences, the scan cache, the device database, the
# usage ledger, quota samples, browser profiles, logs, the gcloud login and uv state.
# Pi's own state sits beside it in pi-agent/.
SERVER_STATE_DIR="$STATE_DIR/server"
# Keep the existing host data in the long-lived state volume, but expose it to Pi
# through Pi's standard global path. A symlink is safer than copying credentials and
# thousands of session files during every upgrade.
PI_STORAGE_DIR="$STATE_DIR/pi-agent"
PI_STATE_DIR="$HOME_DIR/.pi/agent"
UV_STATE_DIR="$SERVER_STATE_DIR/uv"
UV_PYTHON_DIR="$UV_STATE_DIR/python"
UV_BIN_DIR="$UV_STATE_DIR/bin"
UV_TOOL_DIR="$UV_STATE_DIR/tools"
# The interpreter and the tools are worth keeping across a rebuild. The cache is not:
# it was 1.6 GB in 190,439 files, all of it rebuildable, and on the volume it was
# backed up, walked by every recursive chown, and counted against the disk that the
# state is supposed to be the valuable part of. Container layer, thrown away with the
# container.
UV_CACHE_DIR="$HOME_DIR/.cache/uv"
UV_SEED_DIR=/opt/mica/uv-python
UV_PYTHON_MARKER="$UV_PYTHON_DIR/.mica-cpython-3.14"
# Browsers that repositories' own Playwright installs. Set in the Dockerfile; made here
# so the account the agent runs as can write to it.
PLAYWRIGHT_DIR="${PLAYWRIGHT_BROWSERS_PATH:-$SERVER_STATE_DIR/ms-playwright}"
# Temporary files, on the state volume. The subagents extension writes each helper's
# transcript under the temporary directory and nowhere else, so a /tmp in the container
# layer lost every helper record on each deploy. The rest of what lands here is cleared
# on start, because nothing else in it is meant to outlive the process that wrote it.
TMP_DIR="$STATE_DIR/tmp"

# Where a mounted copy of the host's gh credentials is read from. Optional.
GH_SOURCE=/run/mica/gh-hosts.yml
GH_CONFIG_DIR="$HOME_DIR/.config/gh"


# Claim a tree, but only when it is not already claimed.
#
# The unconditional `chown -R` this replaces walked 190,439 files on every start and
# took 22 seconds — past the health check's start period, so the container reported
# unhealthy while it was merely starting. The top-level owner is what changes when
# PUID changes, and that is the case worth paying for; everything else has been
# written by the account that owns the directory. $1 is the tree, $2 is "uid:gid".
chown_if_wrong() {
	[ -d "$1" ] || return 0
	if [ "$(stat -c %u:%g "$1" 2>/dev/null || echo unknown)" != "$2" ]; then
		echo "mica: $1 is not owned by $2; claiming it, which may take a while" >&2
		chown -R "$2" "$1"
	fi
}


# Defining the functions above is all that a harness wants. Everything below starts a
# server or changes the filesystem, so a `.` of this file stops here.
if [ "${MICA_ENTRYPOINT_LIB:-}" = "1" ]; then
	return 0 2>/dev/null || exit 0
fi

if [ "$(id -u)" = "0" ]; then
	# Nothing the agent can write is resolved while this block is root.
	#
	# The image used to bake uv's bin directory, which is on the state volume and
	# writable by the agent, at the front of PATH. Everything below — chown, gosu,
	# usermod, git — was resolved through it as root, so a file dropped at
	# uv/bin/gosu ran as root on the next start. Hard-set rather than filtered,
	# because a filter has to be right about every entry and this has to be right
	# about none. The uv directory goes back on after privileges are dropped.
	PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
	export PATH

	PUID="${PUID:-1000}"
	PGID="${PGID:-1000}"

	# Rejected, not tolerated. `exec gosu 0:0` would land as root again, take this
	# same branch again, and re-exec without end: no output, one core pinned, and a
	# healthcheck that never passes. Running the agent as root is not wanted anyway.
	if [ "$PUID" = "0" ] || [ "$PGID" = "0" ]; then
		echo "mica: PUID and PGID must not be 0." >&2
		echo "  Use the id of the account that owns your code, for example PUID=1000." >&2
		exit 1
	fi

	# The bun user already exists in the base image at 1000:1000. Move it, do not add
	# a second account. -o allows an id that another account already holds.
	# Skipped when the ids already match, so `docker exec` stays quiet.
	if [ "$(id -g bun)" != "$PGID" ]; then
		groupmod -o -g "$PGID" bun
	fi
	if [ "$(id -u bun)" != "$PUID" ] || [ "$(id -g bun)" != "$PGID" ]; then
		usermod -o -u "$PUID" -g "$PGID" bun
	fi

	mkdir -p "$STATE_DIR"
	chown "$PUID:$PGID" "$HOME_DIR" "$STATE_DIR"
	# A first run has an empty volume, so this is cheap. A populated one is left alone:
	# walking a large session store on every start is not worth it.
	if [ -z "$(ls -A "$STATE_DIR")" ]; then
		chown -R "$PUID:$PGID" "$STATE_DIR"
	fi
	mkdir -p "$SERVER_STATE_DIR"
	chown "$PUID:$PGID" "$SERVER_STATE_DIR"
	mkdir -p "$TMP_DIR"
	chown "$PUID:$PGID" "$TMP_DIR"
	chmod 700 "$TMP_DIR"
	find "$TMP_DIR" -mindepth 1 -maxdepth 1 ! -name 'pi-subagents-*' -exec rm -rf {} +
	# Keep the existing data in the mounted state volume and point Pi's standard path
	# at it. Refuse a real directory rather than hiding or deleting unexpected data.
	mkdir -p "$PI_STORAGE_DIR" "$(dirname "$PI_STATE_DIR")"
	if [ -L "$PI_STATE_DIR" ]; then
		ln -sfn "$PI_STORAGE_DIR" "$PI_STATE_DIR"
	elif [ -e "$PI_STATE_DIR" ]; then
		echo "mica: $PI_STATE_DIR exists and is not the managed state link." >&2
		echo "  Move its contents into $PI_STORAGE_DIR, then remove it." >&2
		exit 1
	else
		ln -s "$PI_STORAGE_DIR" "$PI_STATE_DIR"
	fi
	chown "$PUID:$PGID" "$PI_STORAGE_DIR" "$(dirname "$PI_STATE_DIR")"
	chown -h "$PUID:$PGID" "$PI_STATE_DIR"
	# uv needs writable state after the container changes to PUID and PGID. Seed the
	# bundled interpreter only into an empty state directory. Existing uv installs
	# remain untouched.
	mkdir -p "$UV_PYTHON_DIR"
	if [ ! -f "$UV_PYTHON_MARKER" ] && [ -z "$(ls -A "$UV_PYTHON_DIR")" ]; then
		cp -a "$UV_SEED_DIR"/. "$UV_PYTHON_DIR"/
		touch "$UV_PYTHON_MARKER"
	fi
	mkdir -p "$UV_CACHE_DIR" "$UV_BIN_DIR" "$UV_TOOL_DIR"
	chown "$PUID:$PGID" "$UV_CACHE_DIR" "$(dirname "$UV_CACHE_DIR")"
	chown_if_wrong "$UV_STATE_DIR" "$PUID:$PGID"
	mkdir -p "$PLAYWRIGHT_DIR"
	chown_if_wrong "$PLAYWRIGHT_DIR" "$PUID:$PGID"


	# Where gcloud keeps its login. Inside the state directory by default, so a sign
	# in survives a rebuild. Made here, because a directory root creates later would
	# not be writable by the account the agent runs as.
	#
	# Everything in it is claimed, not just the directory. `docker compose exec` runs
	# as root, since gosu only changed PID 1, so a sign in run that way leaves a file
	# mode 600 owned by root that the agent cannot read. The same repair covers a
	# login written under an earlier PUID. The directory holds a handful of small
	# files, so this costs nothing.
	#
	# Not `chown_if_wrong`: the file inside is what goes wrong here while the
	# directory around it stays correct, which is exactly the case that check skips.
	if [ -n "${CLOUDSDK_CONFIG:-}" ]; then
		mkdir -p "$CLOUDSDK_CONFIG"
		chown -R "$PUID:$PGID" "$CLOUDSDK_CONFIG"
	fi

	# gh rewrites its own config when it starts, so it cannot read a read-only mount.
	# Give it a private copy and leave the host's file alone. Root does the copying,
	# so the file on the host can belong to anyone.
	#
	# Recursive for the same reason as gcloud above: the file root just wrote is the
	# thing that needs claiming. One small directory, and only when a login is mounted.
	if [ -f "$GH_SOURCE" ]; then
		mkdir -p "$GH_CONFIG_DIR"
		cp "$GH_SOURCE" "$GH_CONFIG_DIR/hosts.yml"
		chown -R "$PUID:$PGID" "$(dirname "$GH_CONFIG_DIR")"
		chmod 600 "$GH_CONFIG_DIR/hosts.yml"
		# Settings then shows this login and offers no change to it: the next start would undo
		# a new one, and signing out would revoke the token on the host as well.
		MICA_GH_LOGIN_MOUNTED=1
		export MICA_GH_LOGIN_MOUNTED
	fi

	# Says the state directory has been resolved and migrated, so the re-exec below
	# does not repeat the work and print the same warnings a second time. Internal;
	# the re-exec is the only thing meant to read it.
	MICA_STATE_READY=1
	export MICA_STATE_READY
	exec gosu "$PUID:$PGID" "$0" "$@"
elif [ "${MICA_STATE_READY:-}" != "1" ]; then
	# Reached when the container was started with `user:` set. The block above never
	# ran, so PUID and PGID did nothing and nobody prepared the state directory. Say
	# so here: the failure otherwise surfaces as a bare EACCES from deep inside the
	# device database.
	if ! mkdir -p "$SERVER_STATE_DIR" 2>/dev/null ||
		[ ! -w "$SERVER_STATE_DIR" ]; then
		echo "mica: $SERVER_STATE_DIR is not writable by uid $(id -u)." >&2
		echo "  Remove 'user:' from your compose file and set PUID and PGID instead," >&2
		echo "  or chown the mounted directory to this uid on the host." >&2
		exit 1
	fi
fi

if mkdir -p "$TMP_DIR" 2>/dev/null && [ -w "$TMP_DIR" ]; then
	TMPDIR="$TMP_DIR"
	export TMPDIR
fi

# Privileges are dropped by here, so the agent's own directories can go back on PATH.
#
# After the system ones, not before them: these two are writable by the account the
# agent runs as, and a tool it installs must not be able to stand in for `git` or
# `node`. The bun fallback shim stays last, as the base image has it.
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
PATH="$PATH:$HOME_DIR/.local/bin:$UV_BIN_DIR:/usr/local/bun-node-fallback-bin"
export PATH

# An empty identity is worse than none: git refuses a commit with an empty name rather
# than falling back to whatever the repository itself configures. Drop the blanks that
# a compose file passes when the variable was never set.
for var in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
	eval "value=\${$var:-}"
	[ -n "$value" ] || unset "$var" || true
done

# Record the identity in git's own config rather than passing it down the process tree.
# A commit needs a committer as well as an author, and an environment variable only
# reaches what this script starts. Written on every start, because ~/.gitconfig is not
# on a volume.
if [ -n "${GIT_AUTHOR_NAME:-}" ]; then
	git config --global user.name "$GIT_AUTHOR_NAME"
fi
if [ -n "${GIT_AUTHOR_EMAIL:-}" ]; then
	git config --global user.email "$GIT_AUTHOR_EMAIL"
fi

# Let git push with the mounted GitHub login. gh writes the credential helper into
# ~/.gitconfig, which is not on a volume, so this runs on every start. A failure here
# must not stop the server: the agent simply will not be able to push.
if [ -f "$GH_CONFIG_DIR/hosts.yml" ] && command -v gh >/dev/null 2>&1; then
	gh auth setup-git 2>/dev/null || echo "mica: could not set up git for GitHub" >&2
fi

# Put the gcloud directory where the agent looks for it. The Vertex provider reads
# GOOGLE_APPLICATION_CREDENTIALS first, and otherwise $HOME/.config/gcloud. It never
# reads CLOUDSDK_CONFIG, so a login kept on the state volume would go unseen.
#
# A link, not a copy of the path into a variable. gcloud writes the credentials file
# whenever you sign in, and a link means the next agent to start finds the new file
# with no restart of the container. Left alone when something is already mounted at
# that path, and when you point CLOUDSDK_CONFIG at this same directory.
GCLOUD_LINK="$HOME_DIR/.config/gcloud"
if [ -n "${CLOUDSDK_CONFIG:-}" ] && [ "$CLOUDSDK_CONFIG" != "$GCLOUD_LINK" ]; then
	if [ -L "$GCLOUD_LINK" ] || [ ! -e "$GCLOUD_LINK" ]; then
		mkdir -p "$(dirname "$GCLOUD_LINK")" "$CLOUDSDK_CONFIG"
		ln -sfnT "$CLOUDSDK_CONFIG" "$GCLOUD_LINK"
	fi
fi

# Admin commands run and exit. They take no server flags.
case "${1:-}" in
	pair | devices)
		exec bun run "$SERVER_ENTRY" "$@"
		;;
	--help | -h | --version | -v)
		exec bun run "$SERVER_ENTRY" "$@"
		;;
esac

case "${MICA_MODE:-server}" in
	server)
		ENTRY="$SERVER_ENTRY"
		;;
	combined)
		ENTRY="$COMBINED_ENTRY"
		;;
	*)
		echo "mica: MICA_MODE must be 'server' or 'combined', got '${MICA_MODE}'" >&2
		exit 1
		;;
esac

# Computed flags go in front of anything passed to the container, so your own flags
# win: the parser assigns --host, --port, --pi-agent-dir, --idle-timeout, --viewer-grace,
# --max-hosts and --max-sessions-per-host, and the last one given decides. --allow-origin
# is the exception. It appends, so an origin passed to the container adds to this list
# rather than replacing it.
if [ -n "${MICA_MAX_HOSTS:-}" ]; then
	set -- --max-hosts "$MICA_MAX_HOSTS" "$@"
fi
if [ -n "${MICA_MAX_SESSIONS_PER_HOST:-}" ]; then
	set -- --max-sessions-per-host "$MICA_MAX_SESSIONS_PER_HOST" "$@"
fi
# Pass MICA_PI_AGENT_DIR through to the launcher. By default, ~/.pi/agent
# links to pi-agent/ in the mounted state volume.
set -- --pi-agent-dir "${MICA_PI_AGENT_DIR:-$PI_STATE_DIR}" "$@"
if [ -n "${MICA_IDLE_TIMEOUT:-}" ]; then
	set -- --idle-timeout "$MICA_IDLE_TIMEOUT" "$@"
fi
if [ -n "${MICA_VIEWER_GRACE:-}" ]; then
	set -- --viewer-grace "$MICA_VIEWER_GRACE" "$@"
fi

# One comma separated variable becomes one --allow-origin per entry.
if [ -n "${MICA_ALLOWED_ORIGINS:-}" ]; then
	OLD_IFS="$IFS"
	IFS=','
	for origin in $MICA_ALLOWED_ORIGINS; do
		origin="$(printf '%s' "$origin" | tr -d '[:space:]')"
		if [ -n "$origin" ]; then
			IFS="$OLD_IFS"
			set -- --allow-origin "$origin" "$@"
			IFS=','
		fi
	done
	IFS="$OLD_IFS"
fi

set -- --host "${MICA_HOST:-0.0.0.0}" --port "${MICA_PORT:-30141}" "$@"

# The debugger, off unless asked for.
#
# A wedged server cannot explain itself once its loop and logging stop. The
# inspector can help while debugger requests are still serviced, but Bun 1.3.14
# cannot pause a tight synchronous loop. External diagnostics must preserve
# evidence before the watchdog replaces it.
#
# Loopback only, because an open inspector runs arbitrary code in this container.
# Reach it with `docker exec`, or forward it over ssh. Never publish the port.
INSPECT_ADDR=""
case "${MICA_INSPECT:-}" in
	"" | 0 | off | false) ;;
	1 | on | true) INSPECT_ADDR="127.0.0.1:${MICA_INSPECT_PORT:-6499}" ;;
	*) INSPECT_ADDR="$MICA_INSPECT" ;;
esac

# Keep stderr on the state volume as well as in `docker logs`. A Bun crash report and
# the watchdog's verdict are written only there, and `docker logs` loses them when the
# container is recreated, so a restart used to leave no record of why it happened.
STDERR_LOG="$SERVER_STATE_DIR/logs/stderr.log"
STDERR_PIPE="$(mktemp -u "${TMPDIR:-/tmp}/mica-stderr.XXXXXX")"
mkdir -p "$(dirname "$STDERR_LOG")"
if [ -f "$STDERR_LOG" ] && [ "$(wc -c <"$STDERR_LOG")" -gt 5242880 ]; then
	mv -f "$STDERR_LOG" "$STDERR_LOG.1"
fi
if mkfifo -m 600 "$STDERR_PIPE"; then
	tee -a "$STDERR_LOG" <"$STDERR_PIPE" >&2 &
	exec 2>"$STDERR_PIPE"
	rm -f "$STDERR_PIPE"
	echo "mica: starting $(date -u +%Y-%m-%dT%H:%M:%SZ)" >&2
fi

# Give up and let the restart policy replace us.
#
# A blocked event loop answers nothing, so nothing inside the process can notice: a
# timer never fires and a signal handler never runs. Docker's own health check sees it
# — it failed twenty-six times in a row once — but Docker does not act on unhealthy,
# only on exit, so the container sat there until somebody looked. This is the piece
# that turns that into a restart.
#
# Started before the exec below, so `$$` is the pid the server will have: exec replaces
# this shell rather than forking. Off while the debugger is on, because a process paused
# at a breakpoint is meant to be unresponsive.
# Written out in order rather than as a default with a correction after it, because
# the correction is the part that matters and it was previously unreachable: compose
# always passed MICA_WATCHDOG=on, so "the debugger turns the watchdog off" never
# happened and attaching to a stuck process got it killed under you.
if [ -n "${MICA_WATCHDOG:-}" ]; then
	WATCHDOG="$MICA_WATCHDOG"
elif [ -n "$INSPECT_ADDR" ]; then
	WATCHDOG="off"
else
	WATCHDOG="on"
fi
if [ "$WATCHDOG" != "off" ] && [ "$WATCHDOG" != "0" ]; then
	watchdog_pid=$$
	watchdog_limit="${MICA_WATCHDOG_FAILURES:-6}"
	watchdog_every="${MICA_WATCHDOG_INTERVAL:-15}"
	watchdog_url="http://127.0.0.1:${MICA_PORT:-30141}/api/health"
	(
		# Long enough to cover a cold start reading a large session store.
		sleep "${MICA_WATCHDOG_GRACE:-90}"
		failures=0
		while kill -0 "$watchdog_pid" 2>/dev/null; do
			if /usr/bin/curl -fsS -m 5 -o /dev/null "$watchdog_url" 2>/dev/null; then
				failures=0
			else
				failures=$((failures + 1))
				echo "mica: health check failed ($failures/$watchdog_limit)" >&2
				if [ "$failures" -ge "$watchdog_limit" ]; then
					echo "mica: server stopped answering for" \
						"$((watchdog_limit * watchdog_every))s; exiting so it is replaced" >&2
					# TERM first for a clean stop. A loop that is blocked never runs the
					# handler, so KILL follows rather than waiting on a process that
					# cannot answer.
					kill -TERM "$watchdog_pid" 2>/dev/null
					sleep 10
					kill -KILL "$watchdog_pid" 2>/dev/null
					exit 0
				fi
			fi
			sleep "$watchdog_every"
		done
	) &
fi

if [ -n "$INSPECT_ADDR" ]; then
	echo "mica: debugger on $INSPECT_ADDR (loopback only)" >&2
	exec bun --inspect="$INSPECT_ADDR" run "$ENTRY" "$@"
fi
exec bun run "$ENTRY" "$@"
