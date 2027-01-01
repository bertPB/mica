#!/bin/sh
# Runs inside the new Debian while build-local-server.ts makes the base.
set -eu
export DEBIAN_FRONTEND=noninteractive

# From their makers, because Debian's gh is refused by GitHub's API by now, and its Node is an
# older major version. Through apt, so that an update of mica also brings their fixes.
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
	-o /usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
	>/etc/apt/sources.list.d/github-cli.list
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key -o /usr/share/keyrings/nodesource.asc
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" \
	>/etc/apt/sources.list.d/nodesource.list
apt-get update
apt-get install -y --no-install-recommends gh nodejs

useradd --create-home --uid 1000 --shell /usr/local/bin/mica-shell mica
chmod 700 /home/mica
chmod 755 /usr/local/bin/mica-shell
mkdir -p /opt/mica/versions /var/lib/mica

# Nobody becomes root from inside. Only Windows starts something as root. What agents run also
# has --no-new-privs, which takes the effect from su and the like.
passwd --lock root

apt-get clean
rm -rf /var/lib/apt/lists/* /var/cache/debconf/*-old /var/log/*.log /var/log/apt /etc/machine-id
rm -f /etc/hostname /etc/resolv.conf
