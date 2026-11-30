#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$EUID" -ne 0 ]]; then
	printf 'Run this installer as root.\n' >&2
	exit 1
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
refresh_script=false
deploy_script=''

usage() {
	printf 'Usage: install-deployer.sh [--refresh-script] [/path/to/deploy-release.sh] (< deploy-public-key.pub)\n' >&2
	exit 2
}

for arg in "$@"; do
	case "$arg" in
		--refresh-script)
			refresh_script=true
			;;
		-*)
			usage
			;;
		*)
			if [[ -n "$deploy_script" ]]; then
				usage
			fi
			deploy_script="$arg"
			;;
	esac
done

if [[ -z "$deploy_script" ]]; then
	deploy_script="$script_dir/deploy-release.sh"
fi
if [[ ! -f "$deploy_script" ]]; then
	usage
fi

public_key=''
if [[ "$refresh_script" == 'false' ]]; then
	IFS= read -r public_key || true
	if [[ ! "$public_key" =~ ^ssh-ed25519[[:space:]]+[A-Za-z0-9+/]+={0,3}([[:space:]].*)?$ ]]; then
		printf 'Expected one OpenSSH ed25519 public key on stdin.\n' >&2
		exit 2
	fi

	if ! id 3fp-deploy >/dev/null 2>&1; then
		useradd --system --create-home --home-dir /var/lib/3fp-deploy --shell /bin/bash 3fp-deploy
	fi
else
	if ! id 3fp-deploy >/dev/null 2>&1 || [[ ! -s /var/lib/3fp-deploy/.ssh/authorized_keys ]]; then
		printf 'The 3fp-deploy account is not bootstrapped yet; run install-deployer.sh with a public key on stdin first.\n' >&2
		exit 1
	fi
fi

if [[ "$(getent passwd 3fp-deploy | cut -d: -f6)" != '/var/lib/3fp-deploy' ]]; then
	printf 'The existing 3fp-deploy account uses an unexpected home directory.\n' >&2
	exit 1
fi

install -o root -g root -m 0755 "$deploy_script" /usr/local/sbin/deploy-3fp-release
if [[ "$refresh_script" == 'false' ]]; then
	install -d -o 3fp-deploy -g 3fp-deploy -m 0700 /var/lib/3fp-deploy/.ssh
	printf 'restrict,command="/usr/bin/sudo -n /usr/local/sbin/deploy-3fp-release" %s\n' "$public_key" \
		> /var/lib/3fp-deploy/.ssh/authorized_keys
	chown 3fp-deploy:3fp-deploy /var/lib/3fp-deploy/.ssh/authorized_keys
	chmod 0600 /var/lib/3fp-deploy/.ssh/authorized_keys
fi

printf '%s\n' '3fp-deploy ALL=(root) NOPASSWD: /usr/local/sbin/deploy-3fp-release' \
	> /etc/sudoers.d/3fp-deploy
chmod 0440 /etc/sudoers.d/3fp-deploy
visudo -cf /etc/sudoers.d/3fp-deploy
if [[ "$refresh_script" == 'true' ]]; then
	printf 'Refreshed /usr/local/sbin/deploy-3fp-release for Farin 3fp deploys.\n'
else
	printf 'Installed the restricted Farin 3fp deploy account.\n'
fi
