# syntax=docker/dockerfile:1
#
# The mica server, and the built UI it can serve in combined mode.
#
# Bun runs the server and its Pi agent hosts.
# Debian, not Alpine: @oh-my-pi/pi-natives ships glibc binaries.

FROM ghcr.io/astral-sh/uv:0.12.7 AS uv

FROM oven/bun:1.4.5-debian AS build
WORKDIR /app

# Manifests first, so a source edit does not repeat the install.
COPY package.json bun.lock ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/ui/package.json packages/ui/
COPY packages/cli/package.json packages/cli/
COPY packages/agent-host/package.json packages/agent-host/
# Carries no dependencies. It is here because the lockfile lists it as a workspace
# member, and a frozen install fails when a member's manifest is missing.
COPY packages/desktop/package.json packages/desktop/
COPY patches/ patches/
RUN --mount=type=cache,target=/tmp/bun-cache \
	BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile

COPY tsconfig.json biome.json ./
COPY packages/ packages/

# Fail the image build if a bundled delegation extension cannot even be imported.
# Type-checking our workspace does not parse dependency extension sources.
RUN cd packages/agent-host && bun -e 'await import("@tintinweb/pi-subagents/src/index.ts")'

# Combined mode serves this. Server mode ignores it.
RUN bun run build && test -f packages/ui/dist/index.html

FROM oven/bun:1.4.5-debian AS runtime
ARG MICA_WITH_GCLOUD=1
COPY --from=uv /uv /uvx /usr/local/bin/
# Deliberately no PATH here.
#
# uv's bin directory is on the state volume and the agent can write to it, and this
# PATH is inherited by the entrypoint's root phase and by the health check, both of
# which run as root. A file dropped at uv/bin/gosu would have been run as root on the
# next start. The entrypoint puts these directories back on PATH after it has dropped
# privileges, behind the system ones.
#
# The interpreter, the tools and their bin directory are on the state volume, because
# they are worth keeping across a rebuild. The cache is not: 1.6 GB in 190,439 files,
# all of it rebuildable, and on the volume it was backed up and walked by every
# recursive chown. It goes in the container layer.
#
# Playwright's browsers go on the volume too, for the same reason as uv's tools. A
# repository's own Playwright downloads the build its version needs, 280 MB in a few
# hundred files, and in the container layer that download was lost on every redeploy,
# so the next browser test failed until somebody reinstalled it. Playwright removes
# builds no installed version still uses whenever it installs one, so this does not grow
# without bound.
ENV UV_PYTHON_INSTALL_DIR=/home/bun/.mica/server/uv/python \
	UV_PYTHON_BIN_DIR=/home/bun/.mica/server/uv/bin \
	UV_CACHE_DIR=/home/bun/.cache/uv \
	UV_TOOL_DIR=/home/bun/.mica/server/uv/tools \
	UV_TOOL_BIN_DIR=/home/bun/.mica/server/uv/bin \
	PLAYWRIGHT_BROWSERS_PATH=/home/bun/.mica/server/ms-playwright

# Layer order here is about rebuild time, not taste. The two heavy blocks come first
# and almost never change. The Debian tool list comes after them, so a change there does
# not pull gcloud down again. It does rebuild everything below it, node_modules included.
#
# gcloud, for Pi's Vertex AI provider and for your own repositories. It needs
# Google's own apt source, which is one list file and one key. The key is left in its
# armored form, which apt reads directly, so the image needs no gnupg. curl and the
# certificates are installed here because this block is the first that needs them.
#
# Not pinned, unlike pnpm and moon. Google's apt repository serves only current
# versions, so a pin here would stop a rebuild months from now. It carries its own
# python and gsutil, so it lands at about 800 MB. By far the largest thing here.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
	--mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
	apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& if [ "$MICA_WITH_GCLOUD" = "1" ]; then \
		curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
			-o /usr/share/keyrings/cloud.google.asc \
		&& SOURCE="https://packages.cloud.google.com/apt cloud-sdk main" \
		&& echo "deb [signed-by=/usr/share/keyrings/cloud.google.asc] $SOURCE" \
			> /etc/apt/sources.list.d/google-cloud-sdk.list \
		&& apt-get update \
		&& apt-get install -y --no-install-recommends google-cloud-cli; \
	else \
		echo "MICA_WITH_GCLOUD=0: skipping google-cloud-cli"; \
	fi

RUN ARCH="$(dpkg --print-architecture)" \
	&& case "$ARCH" in \
		amd64) RTK_TARGET=x86_64-unknown-linux-musl; RTK_SHA256=5028d3b19a8f0990d30fec9fbb07e32782bc5698e618fb1861aad8a9ccba4eb5 ;; \
		arm64) RTK_TARGET=aarch64-unknown-linux-gnu; RTK_SHA256=8d6d1aad9e69b42481eda7039507d1f7ee93698f87713cecd873d287c1931632 ;; \
		*) exit 1 ;; \
	esac \
	&& curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v0.51.0/rtk-${RTK_TARGET}.tar.gz" -o /tmp/rtk.tar.gz \
	&& printf '%s  /tmp/rtk.tar.gz\n' "$RTK_SHA256" | sha256sum -c - \
	&& tar -xzf /tmp/rtk.tar.gz -C /usr/local/bin rtk \
	&& rm /tmp/rtk.tar.gz \
	&& rtk --version

# Node, pnpm and moon, for the repositories the agent works on. Bun runs mica
# and its Pi agent hosts. It does not stand in for the toolchain a pnpm or moon repository asks for.
#
# The node binary is copied from the official image of this same Debian release,
# rather than added through another apt source. /usr/local/bin comes before the base
# image's node shim on PATH, so this is the node that runs.
COPY --from=node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24-trixie-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
# All versions are pinned, so a rebuild cannot change the toolchain under you. They
# are installed from the registry, which picks the binary for this machine's
# architecture. moon ships its Rust binary as one optional dependency per platform,
# so nothing is downloaded on first use.
RUN --mount=type=cache,target=/tmp/npm-cache \
	ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
	&& ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
	&& npm_config_cache=/tmp/npm-cache npm install -g --no-fund --no-audit pnpm@11.24.0 @moonrepo/cli@2.5.3 @playwright/cli@0.1.21 \
	&& command -v playwright-cli >/dev/null

# Debian freezes gh for the life of a release. Trixie sits on 2.46, which still asks
# for GraphQL fields GitHub has removed, so `gh pr edit` and friends fail. Take gh from
# the vendor repository instead, so a rebuild gets a version the API still answers.
#
# Fetched exactly as the gcloud key above is, with the curl and the certificates that
# block already installed. This key is binary rather than armored, which `signed-by`
# reads just as well. Directly above the tool list, so the source and the install that
# needs it rebuild together.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
		-o /usr/share/keyrings/githubcli-archive-keyring.gpg \
	&& SOURCE="https://cli.github.com/packages stable main" \
	&& ARCH="$(dpkg --print-architecture)" \
	&& echo "deb [arch=$ARCH signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] $SOURCE" \
		> /etc/apt/sources.list.d/github-cli.list

# git: the agent reads repositories and manages worktrees.
# gh: the agent opens pull requests.
# openssh-client: git over ssh.
# gosu: drop from root to PUID/PGID after the entrypoint has fixed ownership.
# passwd: usermod and groupmod, used to move the bun user onto PUID/PGID.
# chromium: what the agent's browser tool drives, over CDP. The tool looks for a
#   system browser before it looks at anything else, and /usr/bin/chromium is one of
#   the paths it tries, so there is nothing to configure. It always launches with
#   --no-sandbox, so the container needs no added capability. Headless only: the
#   agent reads the page and takes screenshots, and no window is ever shown.
# fonts-liberation: with no font installed, text in a screenshot comes out as boxes.
#   Emoji, symbols and the default families are set up further down.
# libatomic1: the node binary copied in above needs it on arm64. Node's own image
#   installs it for the same reason. On x86_64 it is a few kilobytes doing nothing.
# jq: scripts reach for it.
# python3, python3-venv: the interpreter many repositories need. gcloud carries a
#   private python, which is not on PATH and must stay that way. venv is how you get
#   pip on Debian, with `python3 -m venv .venv`.
# uv: manages Python dependencies and versions. The image seeds CPython 3.14 into
# the writable state directory at startup. Project environments still belong to
# their platform and must be rebuilt inside this image.

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
	--mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
	apt-get update \
	&& apt-get install -y --no-install-recommends \
		chromium \
		fonts-liberation \
		gh \
		git \
		gosu \
		jq \
		libatomic1 \
		openssh-client \
		passwd \
		python3 \
		python3-venv

# Keep the seed outside /home/bun. The entrypoint copies it into the mounted state
# volume and gives the runtime user ownership.
RUN --mount=type=cache,target=/root/.cache/uv \
	HOME=/root \
	UV_PYTHON_INSTALL_DIR=/opt/mica/uv-python \
	UV_PYTHON_BIN_DIR=/opt/mica/uv-bin \
	UV_CACHE_DIR=/root/.cache/uv \
	uv python install 3.14 \
	&& rm -rf /opt/mica/uv-bin

WORKDIR /app
# node_modules gets its own layer: 1.5 GB in about 62,000 files, which changes only with
# the lockfile. Copied together with the 14 MB of source, every deploy rewrote and
# exported all of it. Split, a source change rebuilds only the small layer below, and
# this one stays cached because a COPY from a stage is keyed on the files' content.
COPY --from=build /app/node_modules /app/node_modules

# Emoji and symbols such as a check mark, which the Liberation fonts do not have and a
# screenshot shows as boxes. No Chinese, Japanese or Korean font: those are large.
# DejaVu would also become the default font. fonts-local.conf keeps that Liberation.
#
# Below node_modules, so adding a font does not rewrite that layer. Above the source,
# so a deploy does not repeat the install.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
	--mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
	apt-get update \
	&& apt-get install -y --no-install-recommends \
		fonts-dejavu-core \
		fonts-noto-color-emoji
COPY docker/fonts-local.conf /etc/fonts/local.conf

COPY --from=build /app/package.json /app/bun.lock /app/tsconfig.json /app/biome.json /app/
COPY --from=build /app/patches /app/patches
COPY --from=build /app/packages /app/packages
RUN cd packages/agent-host && node --input-type=module -e 'import { createRequire } from "node:module"; import { execFileSync } from "node:child_process"; const require = createRequire(process.cwd() + "/package.json"); for (const entry of ["typescript-language-server/lib/cli.mjs", "pyright/index.js"]) execFileSync(process.execPath, [require.resolve(entry), "--version"], { stdio: "inherit" });'
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
	# The base image leaves /home/bun at 700, which stops any other uid reaching the
	# state mount inside it. Someone who sets `user:` instead of PUID needs to get in.
	# Only the directory itself is opened up. The state directory keeps its own owner.
	&& chmod 755 /home/bun

# The runtime user id is chosen at start, so a checkout in /workspace can be owned by
# any uid. Tell git to accept it rather than refuse with "dubious ownership".
#
# CLOUDSDK_CONFIG puts the gcloud login inside the state directory, which is the one
# place in this image that is on a volume. Left at gcloud's own default it would sit
# in $HOME, and every rebuild would ask you to sign in again.
ENV CLOUDSDK_CONFIG=/home/bun/.mica/server/gcloud \
	GIT_CONFIG_COUNT=1 \
	GIT_CONFIG_KEY_0=safe.directory \
	GIT_CONFIG_VALUE_0=* \
	HOME=/home/bun

EXPOSE 30141

# curl rather than `bun --eval`, which started a 35 MB runtime every thirty seconds and,
# against a server that had stopped answering, left the probe behind when the check timed
# out — four of them were still resident on one wedged container. `-m` makes curl give up
# on its own instead.
# An absolute path, not a PATH lookup: this runs as root every thirty seconds, and a
# PATH lookup is a place for the agent to put a binary of its own.
#
# The start period matches MICA_WATCHDOG_GRACE. It was 20s against a start that
# measured 23s, so a healthy container reported unhealthy while it read its session
# store, and the two numbers disagreed about how long a cold start is allowed to take.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
	CMD /usr/bin/curl -fsS -m 4 -o /dev/null "http://127.0.0.1:${MICA_PORT:-30141}/api/health"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
