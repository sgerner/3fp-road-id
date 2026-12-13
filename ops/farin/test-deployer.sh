#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../.." && pwd)"

fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}

assert_eq() {
	local actual="$1"
	local expected="$2"
	local label="$3"
	if [[ "$actual" != "$expected" ]]; then
		fail "$label: expected '$expected', got '$actual'"
	fi
}

assert_contains() {
	local haystack="$1"
	local needle="$2"
	local label="$3"
	if [[ "$haystack" != *"$needle"* ]]; then
		fail "$label: expected output to contain '$needle', got '$haystack'"
	fi
}

run_static_checks() {
	bash -n "$repo_root/ops/farin/install-deployer.sh"
	bash -n "$repo_root/ops/farin/deploy-release.sh"
	bash -n "$repo_root/ops/farin/test-deployer.sh"
	bash -n "$repo_root/ops/farin/verify-farin-ingress.sh"
	bash -n "$repo_root/ops/farin/verify-host-headers.sh"

	if grep -Fq 'import security_headers' "$repo_root/ops/farin/Caddyfile.fragment"; then
		fail 'ops/farin/Caddyfile.fragment must omit import security_headers'
	fi
	if grep -Eiq '@widget_frame|X-Frame-Options|frame-ancestors' "$repo_root/ops/farin/Caddyfile.fragment"; then
		fail 'ops/farin/Caddyfile.fragment must omit proxy framing matchers and framing headers'
	fi
	grep -Fq '3fp.org, www.3fp.org {' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing site header'
	grep -Fq 'import access_log' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing import access_log'
	grep -Fq 'reverse_proxy 3fp-web:3000' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing reverse_proxy 3fp-web:3000'
	grep -Fq 'lb_try_duration 15s' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing lb_try_duration 15s'
	grep -Fq 'lb_try_interval 250ms' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing lb_try_interval 250ms'
	grep -Fq 'header_up X-Real-IP {client_ip}' "$repo_root/ops/farin/Caddyfile.fragment" ||
		fail 'ops/farin/Caddyfile.fragment missing header_up X-Real-IP {client_ip}'
	grep -Fq 'readonly lock_wait_seconds=1800' "$repo_root/ops/farin/deploy-release.sh" ||
		fail 'ops/farin/deploy-release.sh must set readonly lock_wait_seconds=1800'

	grep -Eq '^readonly gatekeeper_revision=[0-9]+$' "$repo_root/ops/farin/deploy-release.sh" ||
		fail 'ops/farin/deploy-release.sh must set readonly gatekeeper_revision=<integer>'

	if [[ "$EUID" -ne 0 ]]; then
		local non_root_err=''
		local non_root_rc=0
		non_root_err="$(bash "$repo_root/ops/farin/install-deployer.sh" 2>&1 >/dev/null)" || non_root_rc=$?
		assert_eq "$non_root_rc" '1' 'non-root install-deployer.sh exit code'
		assert_eq "$non_root_err" 'Run this installer as root.' 'non-root install-deployer.sh stderr'
	fi
}

run_namespace_suite() {
	local scratch="$1"
	mount --make-rprivate /
	mount -t tmpfs -o mode=0755 tmpfs "$scratch"

	mkdir -p "$scratch/host-etc" "$scratch/etc" "$scratch/bin" "$scratch/state"
	chmod 0755 "$scratch/etc"
	mount --bind /etc "$scratch/host-etc"
	local entry base
	for entry in "$scratch/host-etc"/*; do
		[[ -e "$entry" || -L "$entry" ]] || continue
		base="$(basename "$entry")"
		case "$base" in
			passwd | group | sudo.conf | sudoers | sudoers.d | 3fp | gitconfig)
				continue
				;;
			*)
				ln -s "$entry" "$scratch/etc/$base"
				;;
		esac
	done

	grep -v '^3fp-deploy:' "$scratch/host-etc/passwd" > "$scratch/etc/passwd"
	grep -v '^3fp-deploy:' "$scratch/host-etc/group" > "$scratch/etc/group"
	chmod 0644 "$scratch/etc/passwd" "$scratch/etc/group"

	cat > "$scratch/etc/sudoers" <<'EOF'
Defaults env_reset
root ALL=(ALL:ALL) ALL
#includedir /etc/sudoers.d
EOF
	chmod 0440 "$scratch/etc/sudoers"
	mkdir -p "$scratch/etc/sudoers.d" "$scratch/etc/3fp"
	chmod 0755 "$scratch/etc/sudoers.d"
	chmod 0700 "$scratch/etc/3fp"
	printf 'PUBLIC_URL_BASE=https://3fp.org\n' > "$scratch/etc/3fp/build.env"
	printf 'NODE_ENV=production\n' > "$scratch/etc/3fp/production.env"
	chmod 0600 "$scratch/etc/3fp/build.env" "$scratch/etc/3fp/production.env"

	mount --bind "$scratch/etc" /etc
	mount -t tmpfs tmpfs /opt
	mount -t tmpfs tmpfs /var/lib
	mount -t tmpfs tmpfs /run/lock
	mount -t tmpfs tmpfs /usr/local/sbin

	cat > "$scratch/bin/useradd" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
mkdir -p /var/lib/3fp-deploy
chmod 0755 /var/lib/3fp-deploy
if ! grep -q '^3fp-deploy:' /etc/passwd; then
	printf '3fp-deploy:x:0:0:Farin deployer:/var/lib/3fp-deploy:/bin/bash\n' >> /etc/passwd
fi
if ! grep -q '^3fp-deploy:' /etc/group; then
	printf '3fp-deploy:x:0:\n' >> /etc/group
fi
EOF

	cat > "$scratch/bin/visudo" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "\$*" >> '$scratch/state/visudo.log'
exec /usr/sbin/visudo "\$@"
EOF

	cat > "$scratch/bin/docker" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
printf '%s\n' "\$*" >> "\$state_dir/docker.log"

case "\${1:-}" in
	inspect)
		format="\${3:-}"
		target="\${4:-}"
		if [[ -f "\$state_dir/candidate-id" && "\$target" == "\$(cat "\$state_dir/candidate-id")" ]]; then
			if [[ "\$format" == *'supabase_default'* ]]; then
				printf '172.18.0.20\\n'
			else
				touch "\$state_dir/candidate-health-poll-seen"
				cat "\$state_dir/candidate-health"
			fi
			exit 0
		fi
		if [[ "\$target" != '3fp-web' || ! -f "\$state_dir/current-image" ]]; then
			exit 1
		fi
		if [[ "\$format" == '{{.Image}}' ]]; then
			cat "\$state_dir/current-image"
		elif [[ "\$format" == *'org.opencontainers.image.revision'* ]]; then
			img="\$(cat "\$state_dir/current-image")"
			if [[ -f "\$state_dir/image-rev-\$img" ]]; then
				cat "\$state_dir/image-rev-\$img"
			else
				printf '\\n'
			fi
		elif [[ "\$format" == *'supabase_default'* ]]; then
			printf '172.18.0.10\\n'
		else
			touch "\$state_dir/health-poll-seen"
			cat "\$state_dir/container-health"
		fi
		;;
	rm)
		if [[ "\${2:-}" == '-f' && -f "\$state_dir/candidate-id" && "\${3:-}" == "\$(cat "\$state_dir/candidate-id")" ]]; then
			rm -f "\$state_dir/candidate-id" "\$state_dir/candidate-image" "\$state_dir/candidate-health"
		fi
		exit 0
		;;
	compose)
		shift
		while [[ \$# -gt 0 ]]; do
			case "\$1" in
				--project-name | --project-directory | -f | --profile)
					shift 2
					;;
				build)
					service="\${2:-web}"
					touch "\$state_dir/build-in-progress"
					if [[ -f "\$state_dir/build-delay" ]]; then
						sleep "\$(cat "\$state_dir/build-delay")"
					fi
					build_count=\$(( \$(cat "\$state_dir/build-count" 2>/dev/null || echo 0) + 1 ))
					printf '%s\n' "\$build_count" > "\$state_dir/build-count"
					if [[ "\$service" == 'web-candidate' ]]; then
						printf 'sha256:image-%s\n' "\$build_count" > "\$state_dir/candidate-tagged-image"
					else
						printf 'sha256:image-%s\n' "\$build_count" > "\$state_dir/tagged-image"
					fi
					if [[ -n "\${GIT_COMMIT:-}" ]]; then
						printf '%s\n' "\$GIT_COMMIT" > "\$state_dir/image-rev-sha256:image-\$build_count"
					fi
					rm -f "\$state_dir/build-in-progress"
					exit 0
					;;
				ps)
					if [[ -f "\$state_dir/candidate-id" ]]; then
						cat "\$state_dir/candidate-id"
					fi
					exit 0
					;;
				rm)
					rm -f "\$state_dir/candidate-id" "\$state_dir/candidate-image" "\$state_dir/candidate-health"
					exit 0
					;;
				up)
					service="\${!#:-web}"
					if [[ "\$service" == 'web-candidate' ]]; then
						cp "\$state_dir/candidate-tagged-image" "\$state_dir/candidate-image"
						printf 'farin-web-candidate-%s\n' "\$(cat "\$state_dir/build-count" 2>/dev/null || echo 0)" > "\$state_dir/candidate-id"
						cand_health="\$(cat "\$state_dir/candidate-health-mode" 2>/dev/null || echo 'healthy')"
						rm -f "\$state_dir/candidate-health-mode"
						printf '%s\n' "\$cand_health" > "\$state_dir/candidate-health"
						exit 0
					fi
					up_mode="\$(cat "\$state_dir/up-mode" 2>/dev/null || echo 'normal')"
					rm -f "\$state_dir/up-mode"
					if flock -n /run/lock/3fp-farin-release-deploy.lock true 2>/dev/null; then
						printf 'unlocked\n' > "\$state_dir/lock-status"
					else
						printf 'locked\n' > "\$state_dir/lock-status"
					fi
					cp "\$state_dir/tagged-image" "\$state_dir/current-image"
					case "\$up_mode" in
						block-for-signal)
							cp "\$state_dir/current-image" "\$state_dir/cutover-image"
							printf 'starting\n' > "\$state_dir/container-health"
							touch "\$state_dir/cutover-in-progress"
							sleep 0.4
							;;
						starting)
							cp "\$state_dir/current-image" "\$state_dir/cutover-image"
							printf 'starting\n' > "\$state_dir/container-health"
							;;
						*)
							printf 'healthy\n' > "\$state_dir/container-health"
							;;
					esac
					exit 0
					;;
				*)
					shift
					;;
			esac
		done
		;;
	image)
		case "\${2:-}" in
			inspect)
				target="\${5:-}"
				if [[ "\$target" == '3fp-road-id:candidate' && -f "\$state_dir/candidate-tagged-image" ]]; then
					cat "\$state_dir/candidate-tagged-image"
					exit 0
				fi
				if [[ "\$target" == '3fp-road-id:farin' && -f "\$state_dir/tagged-image" ]]; then
					cat "\$state_dir/tagged-image"
					exit 0
				fi
				if [[ "\$target" == '3fp-road-id:rollback' && -f "\$state_dir/rollback-pinned-image" ]]; then
					cat "\$state_dir/rollback-pinned-image"
					exit 0
				fi
				exit 1
				;;
			tag)
				if [[ "\${3:-}" == '3fp-road-id:candidate' && "\${4:-}" == '3fp-road-id:farin' ]]; then
					cp "\$state_dir/candidate-tagged-image" "\$state_dir/tagged-image"
				elif [[ "\${4:-}" == '3fp-road-id:farin' ]]; then
					printf '%s\n' "\$3" > "\$state_dir/tagged-image"
					printf '%s\n' "\$3" >> "\$state_dir/rollback-tags.log"
				elif [[ "\${4:-}" == '3fp-road-id:rollback' ]]; then
					printf '%s\n' "\$3" > "\$state_dir/rollback-pinned-image"
				fi
				exit 0
				;;
			rm)
				if [[ "\${3:-}" == '3fp-road-id:rollback' ]]; then
					rm -f "\$state_dir/rollback-pinned-image"
				elif [[ "\${3:-}" == '3fp-road-id:candidate' ]]; then
					rm -f "\$state_dir/candidate-tagged-image"
				fi
				exit 0
				;;
			prune)
				exit 0
				;;
		esac
		;;
	buildx | builder)
		exit 0
		;;
	exec)
		exit 0
		;;
esac
EOF

	cat > "$scratch/bin/curl" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
dump_file=''
out_file=''
while [[ \$# -gt 0 ]]; do
	case "\$1" in
		--dump-header | -D)
			dump_file="\$2"
			shift 2
			;;
		--output | -o)
			out_file="\$2"
			shift 2
			;;
		--max-time)
			shift 2
			;;
		http*://*)
			shift
			;;
		*)
			shift
			;;
	esac
done

mode="\$(cat "\$state_dir/curl-mode" 2>/dev/null || echo 'single-header')"
if [[ -z "\$dump_file" ]]; then
	[[ -z "\$out_file" ]] || printf '{"ok":true}\n' > "\$out_file"
	exit 0
fi
if [[ -f "\$state_dir/fail-commit" ]] &&
	[[ "\$(git -C /opt/3fp-farin-release rev-parse HEAD 2>/dev/null || true)" == "\$(cat "\$state_dir/fail-commit")" ]]; then
	printf 'curl: (22) The requested URL returned error: 500\n' >&2
	exit 22
fi
case "\$mode" in
	single-header | signal-hup-after-ok)
		if [[ -n "\$dump_file" ]]; then
			cat > "\$dump_file" <<'HEADERS'
HTTP/2 200
content-type: application/json; charset=utf-8
cache-control: no-store
x-content-type-options: nosniff
referrer-policy: strict-origin-when-cross-origin
permissions-policy: camera=(), geolocation=(), microphone=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()
x-dns-prefetch-control: off
x-permitted-cross-domain-policies: none
x-frame-options: SAMEORIGIN
content-security-policy: frame-ancestors 'self'
strict-transport-security: max-age=31536000

HEADERS
		fi
		[[ -z "\$out_file" ]] || printf '{"ok":true}\n' > "\$out_file"
		if [[ "\$mode" == 'signal-hup-after-ok' ]]; then
			printf 'single-header\n' > "\$state_dir/curl-mode"
			kill -HUP "\$PPID"
		fi
		exit 0
		;;
	duplicate-permissions-policy)
		if [[ -n "\$dump_file" ]]; then
			cat > "\$dump_file" <<'HEADERS'
HTTP/2 200
content-type: application/json; charset=utf-8
permissions-policy: accelerometer=(), camera=(self), geolocation=(self), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()
permissions-policy: camera=(), geolocation=(), microphone=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()

HEADERS
		fi
		[[ -z "\$out_file" ]] || printf '{"ok":true}\n' > "\$out_file"
		exit 0
		;;
	http-500)
		printf 'curl: (22) The requested URL returned error: 500\n' >&2
		exit 22
		;;
	*)
		exit 1
		;;
esac
EOF

	cat > "$scratch/bin/mv" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
real_mv='/usr/bin/mv'
if [[ ! -x "\$real_mv" ]]; then
	real_mv='/bin/mv'
fi
dest="\${!#:-}"
src=""
if [[ \$# -ge 2 ]]; then
	src_idx=\$(( \$# - 1 ))
	src="\${!src_idx}"
fi
if [[ "\$dest" == '/var/lib/3fp-farin-release-deploy/last-successful-commit' && "\$src" != *.rollback.* ]]; then
	mv_mode="\$(cat "\$state_dir/mv-mode" 2>/dev/null || echo 'normal')"
	case "\$mv_mode" in
		write-and-fail)
			rm -f "\$state_dir/mv-mode"
			cp "\$src" "\$dest"
			printf 'mv: simulated state rename failure after partial write\n' >&2
			exit 1
			;;
		pause-and-signal-hup)
			rm -f "\$state_dir/mv-mode"
			"\$real_mv" "\$@"
			touch "\$state_dir/commit-mv-renamed"
			sleep 0.12
			kill -HUP "\$PPID" 2>/dev/null || true
			exit 0
			;;
	esac
fi
exec "\$real_mv" "\$@"
EOF

	cat > "$scratch/bin/sleep" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
real_sleep='/usr/bin/sleep'
if [[ ! -x "$real_sleep" ]]; then
	real_sleep='/bin/sleep'
fi
if [[ "${1:-}" == '5' ]]; then
	exec "$real_sleep" 0.01
fi
exec "$real_sleep" "$@"
EOF

	cat > "$scratch/bin/gh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
printf '%s\n' "\$*" >> "\$state_dir/gh.log"
if [[ "\${1:-}" != 'attestation' || "\${2:-}" != 'verify' ]]; then
	printf 'unexpected gh invocation: %s\n' "\$*" >&2
	exit 1
fi
manifest_path="\${3:-}"
if [[ -z "\$manifest_path" || ! -f "\$manifest_path" ]]; then
	printf 'missing manifest file for gh attestation verify\n' >&2
	exit 1
fi
case "\${5:-}" in
*.json | *.jsonl) ;;
*)
	printf 'Error: bundle file extension not supported, must be json or jsonl\n' >&2
	exit 1
	;;
esac
if [[ "\$#" -ne 13 || "\${4:-}" != '--bundle' || "\$(cat -- "\${5:-}")" != '{}' ||
	"\${6:-}" != '--repo' || "\${7:-}" != 'sgerner/3fp-road-id' ||
	"\${8:-}" != '--signer-workflow' || "\${9:-}" != 'sgerner/3fp-road-id/.github/workflows/ci.yml' ||
	"\${10:-}" != '--source-ref' || "\${11:-}" != 'refs/heads/main' ||
	"\${12:-}" != '--source-digest' || ! "\${13:-}" =~ ^[0-9a-f]{40}\$ ]]; then
	printf 'unexpected gh attestation verify flags: %s\n' "\$*" >&2
	exit 1
fi
mode="\$(cat "\$state_dir/gh-mode" 2>/dev/null || echo 'ok')"
if [[ "\$mode" == 'fail' ]]; then
	printf 'gh: no attestations found for subject\n' >&2
	exit 1
fi
printf 'Verification succeeded!\n'
exit 0
EOF

	chmod 0755 "$scratch/bin/useradd" "$scratch/bin/visudo" "$scratch/bin/docker" "$scratch/bin/curl" "$scratch/bin/mv" "$scratch/bin/sleep" "$scratch/bin/gh"
	export PATH="$scratch/bin:$PATH"

	manifest_sha256_for_commit() {
		local repo_dir="$1"
		local commit="$2"
		node "$repo_root/scripts/build-farin-release-manifest.mjs" --repo "$repo_dir" --commit "$commit" --print-sha256
	}

	# 1. Empty stdin without --refresh-script exits 2 with clear stderr message.
	local empty_err='' empty_rc=0
	empty_err="$("$repo_root/ops/farin/install-deployer.sh" < /dev/null 2>&1 >/dev/null)" || empty_rc=$?
	assert_eq "$empty_rc" '2' 'empty stdin exit code (default sibling script)'
	assert_eq "$empty_err" 'Expected one OpenSSH ed25519 or ssh-mldsa44-ed25519 public key on stdin.' 'empty stdin stderr (default sibling script)'

	empty_rc=0
	empty_err="$("$repo_root/ops/farin/install-deployer.sh" "$repo_root/ops/farin/deploy-release.sh" < /dev/null 2>&1 >/dev/null)" || empty_rc=$?
	assert_eq "$empty_rc" '2' 'empty stdin exit code (explicit script)'
	assert_eq "$empty_err" 'Expected one OpenSSH ed25519 or ssh-mldsa44-ed25519 public key on stdin.' 'empty stdin stderr (explicit script)'

	# 2. --refresh-script before initial bootstrap fails cleanly.
	local unbootstrapped_rc=0 unbootstrapped_err=''
	unbootstrapped_err="$("$repo_root/ops/farin/install-deployer.sh" --refresh-script < /dev/null 2>&1 >/dev/null)" || unbootstrapped_rc=$?
	assert_eq "$unbootstrapped_rc" '1' '--refresh-script before bootstrap exit code'
	assert_contains "$unbootstrapped_err" 'not bootstrapped' '--refresh-script before bootstrap stderr'

	# 3. Initial bootstrap installs /usr/local/sbin/deploy-3fp-release, authorized_keys, and sudoers.
	local test_pubkey='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILM+7K9xZ7p9J3p8vY2L1mN4qR6sT8uV0wX2yZ4aB6cD farin-ci-test'
	printf '%s\n' "$test_pubkey" | "$repo_root/ops/farin/install-deployer.sh" >/dev/null

	cmp -s "$repo_root/ops/farin/deploy-release.sh" /usr/local/sbin/deploy-3fp-release ||
		fail 'bootstrap did not copy deploy-release.sh to /usr/local/sbin/deploy-3fp-release'
	assert_eq \
		"$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)" \
		"restrict,command=\"/usr/bin/sudo -n /usr/local/sbin/deploy-3fp-release\" $test_pubkey" \
		'authorized_keys content after bootstrap'
	assert_eq \
		"$(cat /etc/sudoers.d/3fp-deploy)" \
		'3fp-deploy ALL=(root) NOPASSWD: /usr/local/sbin/deploy-3fp-release' \
		'sudoers content after bootstrap'
	assert_contains "$(cat "$scratch/state/visudo.log")" '-cf /etc/sudoers.d/3fp-deploy' 'visudo check on bootstrap'

	# 4. --refresh-script updates /usr/local/sbin/deploy-3fp-release, runs visudo -cf, and preserves authorized_keys.
	local auth_keys_stat_before auth_keys_before
	auth_keys_before="$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)"
	auth_keys_stat_before="$(stat -c '%i:%Y:%s:%a' /var/lib/3fp-deploy/.ssh/authorized_keys)"
	printf '#!/usr/bin/env bash\nexit 99\n' > /usr/local/sbin/deploy-3fp-release
	: > "$scratch/state/visudo.log"

	"$repo_root/ops/farin/install-deployer.sh" --refresh-script < /dev/null >/dev/null
	cmp -s "$repo_root/ops/farin/deploy-release.sh" /usr/local/sbin/deploy-3fp-release ||
		fail '--refresh-script did not update /usr/local/sbin/deploy-3fp-release'
	assert_contains "$(cat "$scratch/state/visudo.log")" '-cf /etc/sudoers.d/3fp-deploy' 'visudo check on --refresh-script'
	assert_eq "$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)" "$auth_keys_before" 'authorized_keys content preserved'
	assert_eq \
		"$(stat -c '%i:%Y:%s:%a' /var/lib/3fp-deploy/.ssh/authorized_keys)" \
		"$auth_keys_stat_before" \
		'authorized_keys inode/mtime/mode preserved'

	# Staging a new key must retain the old restricted key and must not refresh the gatekeeper.
	ssh-keygen -q -t ed25519 -N '' -C 'second-farin-test' -f "$scratch/second-key" >/dev/null
	local second_pubkey second_entry bootstrap_again_rc=0 invalid_key_rc=0
	second_pubkey="$(cat "$scratch/second-key.pub")"
	second_entry="restrict,command=\"/usr/bin/sudo -n /usr/local/sbin/deploy-3fp-release\" $second_pubkey"
	printf '%s\n' "$second_pubkey" | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null
	grep -Fxq -- "$auth_keys_before" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'add-key lost the existing key'
	grep -Fxq -- "$second_entry" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'add-key did not restrict the new key'
	assert_eq "$(stat -c '%a' /var/lib/3fp-deploy/.ssh/authorized_keys)" '600' 'add-key mode'
	cmp -s "$repo_root/ops/farin/deploy-release.sh" /usr/local/sbin/deploy-3fp-release ||
		fail 'add-key changed the installed gatekeeper'
	auth_keys_before="$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)"
	printf '%s\n' "$second_pubkey" | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null
	assert_eq "$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)" "$auth_keys_before" 'add-key is idempotent'
	printf '%s\n' "$second_pubkey" | "$repo_root/ops/farin/install-deployer.sh" >/dev/null 2>&1 || bootstrap_again_rc=$?
	assert_eq "$bootstrap_again_rc" '1' 'bootstrap cannot replace existing keys'
	printf '%s\n' 'ssh-mldsa44-ed25519 AAAA malformed' | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null 2>&1 || invalid_key_rc=$?
	assert_eq "$invalid_key_rc" '2' 'malformed hybrid key rejected'
	assert_eq "$(cat /var/lib/3fp-deploy/.ssh/authorized_keys)" "$auth_keys_before" 'rejected keys preserve authorized_keys'
	if ssh-keygen -q -t mldsa44-ed25519 -N '' -C 'hybrid-farin-test' -f "$scratch/hybrid-key" >/dev/null 2>&1; then
		local hybrid_pubkey hybrid_entry
		hybrid_pubkey="$(cat "$scratch/hybrid-key.pub")"
		hybrid_entry="restrict,command=\"/usr/bin/sudo -n /usr/local/sbin/deploy-3fp-release\" $hybrid_pubkey"
		printf '%s\n' "$hybrid_pubkey" | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null
		grep -Fxq -- "$second_entry" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'hybrid add-key lost the existing key'
		grep -Fxq -- "$hybrid_entry" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'hybrid key was not added with restrictions'
	else
		printf '[SKIP] Hybrid deploy-key test requires OpenSSH 10.6 or newer.\n'
	fi
	ssh-keygen -q -t ed25519 -N '' -C 'parallel-one' -f "$scratch/parallel-one" >/dev/null
	ssh-keygen -q -t ed25519 -N '' -C 'parallel-two' -f "$scratch/parallel-two" >/dev/null
	local parallel_one parallel_two pid_one pid_two
	parallel_one="$(cat "$scratch/parallel-one.pub")"
	parallel_two="$(cat "$scratch/parallel-two.pub")"
	printf '%s\n' "$parallel_one" | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null &
	pid_one=$!
	printf '%s\n' "$parallel_two" | "$repo_root/ops/farin/install-deployer.sh" --add-key >/dev/null &
	pid_two=$!
	wait "$pid_one"
	wait "$pid_two"
	grep -Fq -- "$parallel_one" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'parallel add-key lost first key'
	grep -Fq -- "$parallel_two" /var/lib/3fp-deploy/.ssh/authorized_keys || fail 'parallel add-key lost second key'

	# 5. Prepare local origin bare repository mapped via /etc/gitconfig insteadOf.
	git init --bare --quiet --initial-branch=main "$scratch/origin.git"
	git config --file /etc/gitconfig protocol.file.allow always
	git config --file /etc/gitconfig "url.file://$scratch/origin.git.insteadOf" 'https://github.com/sgerner/3fp-road-id.git'

	mkdir -p "$scratch/work/ops/farin"
	git -C "$scratch/work" init --quiet --initial-branch=main
	git -C "$scratch/work" config user.name 'Farin Test'
	git -C "$scratch/work" config user.email 'farin-test@example.com'
	cp "$repo_root/ops/farin/Dockerfile" "$scratch/work/ops/farin/Dockerfile"
	cp "$repo_root/ops/farin/compose.yaml" "$scratch/work/ops/farin/compose.yaml"
	cp "$repo_root/ops/farin/deploy-release.sh" "$scratch/work/ops/farin/deploy-release.sh"
	printf '{"name":"3fp-road-id","lockfileVersion":3}\n' > "$scratch/work/package-lock.json"
	cat > "$scratch/work/ops/farin/verify-host-headers.sh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
printf 'verify-host-headers %s\n' "\$*" >> "\$state_dir/verify.log"
mode="\$(cat "\$state_dir/verify-mode" 2>/dev/null || echo 'ok')"
if [[ "\$*" == *'--connect-url'* && "\$mode" == 'fail-stage1-headers' ]]; then
	printf 'FAIL: simulated stage 1 header failure\n' >&2
	exit 1
fi
if [[ "\$*" != *'--connect-url'* && "\$mode" == 'fail-stage2-headers' ]]; then
	printf 'FAIL: simulated stage 2 header failure\n' >&2
	exit 1
fi
printf '[PASS] mock verify-host-headers\n'
EOF
	cat > "$scratch/work/ops/farin/verify-farin-ingress.sh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
state_dir='$scratch/state'
printf 'verify-farin-ingress %s\n' "\$*" >> "\$state_dir/verify.log"
mode="\$(cat "\$state_dir/verify-mode" 2>/dev/null || echo 'ok')"
if [[ "\$*" == *'--connect-url'* && "\$mode" == 'fail-stage1-ingress' ]]; then
	printf 'FAIL: simulated stage 1 ingress failure\n' >&2
	exit 1
fi
if [[ "\$*" != *'--connect-url'* && "\$mode" == 'fail-stage2-ingress' ]]; then
	printf 'FAIL: simulated stage 2 ingress failure\n' >&2
	exit 1
fi
printf '[PASS] mock verify-farin-ingress\n'
EOF
	chmod 0644 "$scratch/work/ops/farin/Dockerfile" "$scratch/work/ops/farin/deploy-release.sh" "$scratch/work/ops/farin/compose.yaml" "$scratch/work/ops/farin/verify-host-headers.sh" "$scratch/work/ops/farin/verify-farin-ingress.sh" "$scratch/work/package-lock.json"
	git -C "$scratch/work" add ops/farin/Dockerfile ops/farin/compose.yaml ops/farin/deploy-release.sh ops/farin/verify-host-headers.sh ops/farin/verify-farin-ingress.sh package-lock.json
	git -C "$scratch/work" commit --quiet -m 'v1 release'
	local v1_sha v1_manifest
	v1_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v1_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v1_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main
	git -C "$scratch/work" tag v1.0.0 "$v1_sha"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" refs/tags/v1.0.0

	assert_eq \
		"$(git -C "$scratch/work" ls-files -s ops/farin/deploy-release.sh | awk '{print $1}')" \
		'100644' \
		'deploy-release.sh git mode in test repo'

	# Gatekeeper rejects non-main refs (including refs/tags/*) with exit code 2.
	local tag_ref_rc=0 tag_ref_err=''
	tag_ref_err="$(printf 'refs/tags/v1.0.0\n%s\n%s\n{}\n' "$v1_sha" "$v1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || tag_ref_rc=$?
	assert_eq "$tag_ref_rc" '2' 'gatekeeper rejects tag ref'
	assert_eq "$tag_ref_err" 'Rejected deployment ref.' 'gatekeeper tag ref stderr'

	# Gatekeeper rejects missing/invalid manifest sha256 with exit code 2.
	local bad_manifest_rc=0 bad_manifest_err=''
	bad_manifest_err="$(printf 'refs/heads/main\n%s\nnot-a-sha256\n' "$v1_sha" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || bad_manifest_rc=$?
	assert_eq "$bad_manifest_rc" '2' 'gatekeeper rejects invalid manifest digest'
	assert_eq "$bad_manifest_err" 'Rejected deployment manifest digest.' 'gatekeeper invalid manifest digest stderr'

	# Gatekeeper rejects --post-checkout arguments directly on /usr/local/sbin/deploy-3fp-release.
	local direct_arg_rc=0
	/usr/local/sbin/deploy-3fp-release --post-checkout refs/heads/main "$v1_sha" "$v1_manifest" >/dev/null 2>&1 || direct_arg_rc=$?
	assert_eq "$direct_arg_rc" '2' 'gatekeeper rejects direct --post-checkout arguments'

	# Gatekeeper rejects non-ancestor commit SHA before executing checked-out files.
	local mismatch_rc=0 mismatch_err=''
	local wrong_sha='0000000000000000000000000000000000000000'
	mismatch_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$wrong_sha" "$v1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || mismatch_rc=$?
	assert_eq "$mismatch_rc" '1' 'non-ancestor SHA exit code'
	assert_eq "$mismatch_err" "Commit $wrong_sha is not an ancestor of refs/heads/main." 'non-ancestor SHA stderr'

	# Gatekeeper rejects mismatched manifest digest before checking out files.
	local wrong_manifest='0000000000000000000000000000000000000000000000000000000000000000'
	local manifest_mismatch_rc=0 manifest_mismatch_err=''
	manifest_mismatch_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v1_sha" "$wrong_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || manifest_mismatch_rc=$?
	assert_eq "$manifest_mismatch_rc" '1' 'manifest digest mismatch exit code'
	assert_contains "$manifest_mismatch_err" 'Release manifest digest mismatch' 'manifest digest mismatch stderr'
	if [[ -f /opt/3fp-farin-release/ops/farin/deploy-release.sh ]]; then
		fail 'manifest digest mismatch must abort before checking out repository files'
	fi

	# Gatekeeper rejects failed gh attestation verify before checking out files.
	printf 'fail\n' > "$scratch/state/gh-mode"
	local attest_fail_rc=0 attest_fail_err=''
	attest_fail_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v1_sha" "$v1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || attest_fail_rc=$?
	printf 'ok\n' > "$scratch/state/gh-mode"
	assert_eq "$attest_fail_rc" '1' 'failed attestation verify exit code'
	assert_contains "$attest_fail_err" 'Release manifest attestation verification failed' 'failed attestation verify stderr'
	if [[ -f /opt/3fp-farin-release/ops/farin/deploy-release.sh ]]; then
		fail 'failed attestation verify must abort before checking out repository files'
	fi

	# 6. Deploy v1 through the gatekeeper.
	printf 'single-header\n' > "$scratch/state/curl-mode"
	local v1_out
	v1_out="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v1_sha" "$v1_manifest" | /usr/local/sbin/deploy-3fp-release)"
	assert_eq "$v1_out" "Deployed refs/heads/main at $v1_sha." 'v1 deploy stdout'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v1_sha" 'v1 last-successful-commit'
	assert_eq "$(git -C /opt/3fp-farin-release tag --list)" '' 'gatekeeper fetches without tags'

	# 7. Commit v2 editing ops/farin/deploy-release.sh (mode 100644) and verify v2 --post-checkout executes under flock.
	python3 - "$scratch/work/ops/farin/deploy-release.sh" "$scratch/state/v2-marker" <<'PY'
import pathlib, sys
script_path = pathlib.Path(sys.argv[1])
marker_path = sys.argv[2]
content = script_path.read_text()
needle = 'run_post_checkout() {\n'
assert needle in content
injection = (
    needle
    + f'\tif flock -n /run/lock/3fp-farin-release-deploy.lock true 2>/dev/null; then\n'
    + f'\t\tprintf "unlocked\\n" > "{marker_path}"\n'
    + f'\telse\n'
    + f'\t\tprintf "v2-locked:%s\\n" "$2" > "{marker_path}"\n'
    + f'\tfi\n'
)
script_path.write_text(content.replace(needle, injection, 1))
PY
	chmod 0644 "$scratch/work/ops/farin/deploy-release.sh"
	git -C "$scratch/work" add ops/farin/deploy-release.sh
	git -C "$scratch/work" commit --quiet -m 'v2 post-checkout update'
	local v2_sha v2_manifest
	v2_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v2_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v2_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	local v2_out
	v2_out="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v2_sha" "$v2_manifest" | /usr/local/sbin/deploy-3fp-release)"
	assert_eq "$v2_out" "Deployed refs/heads/main at $v2_sha." 'v2 deploy stdout'
	assert_eq "$(cat "$scratch/state/v2-marker")" "v2-locked:$v2_sha" 'v2 --post-checkout ran under active flock'
	assert_eq "$(cat "$scratch/state/lock-status")" 'locked' 'docker compose up observed active flock'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v2_sha" 'v2 last-successful-commit'

	# Verify gatekeeper skips superseded ancestor commits cleanly with exit 0.
	local superseded_out=''
	superseded_out="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v1_sha" "$v1_manifest" | /usr/local/sbin/deploy-3fp-release)"
	assert_eq "$superseded_out" "Skipping commit $v1_sha; newer commit $v2_sha is already deployed." 'superseded ancestor stdout'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v2_sha" 'last-successful-commit preserved after superseded skip'

	# Verify gatekeeper rejects non-fast-forward history rewrite.
	git -C "$scratch/work" checkout --quiet -b divergent "$v1_sha"
	printf '# divergent\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'divergent commit'
	local divergent_sha divergent_manifest
	divergent_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	divergent_manifest="$(manifest_sha256_for_commit "$scratch/work" "$divergent_sha")"
	git -C "$scratch/work" push --quiet --force "$scratch/origin.git" divergent:main
	local non_ff_rc=0 non_ff_err=''
	non_ff_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$divergent_sha" "$divergent_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || non_ff_rc=$?
	assert_eq "$non_ff_rc" '1' 'non-fast-forward exit code'
	assert_eq "$non_ff_err" 'New deployment is not a fast-forward from the last successful version.' 'non-fast-forward stderr'
	git -C "$scratch/work" checkout --quiet main
	git -C "$scratch/work" push --quiet --force "$scratch/origin.git" main

	# 8. Duplicate permissions-policy headers fail --post-checkout with Caddy remediation WITHOUT rolling back 3fp-web.
	printf '# v3\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'v3 release'
	local v3_sha v3_manifest
	v3_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v3_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v3_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/rollback-tags.log"
	printf 'duplicate-permissions-policy\n' > "$scratch/state/curl-mode"
	local dup_rc=0 dup_err=''
	dup_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v3_sha" "$v3_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || dup_rc=$?
	assert_eq "$dup_rc" '1' 'duplicate permissions-policy exit code'
	assert_contains "$dup_err" 'Duplicate permissions-policy headers' 'duplicate permissions-policy remediation message'
	assert_contains "$dup_err" '/root/wazi2/ops/caddy-config/Caddyfile' 'duplicate permissions-policy Caddyfile path'
	if [[ -f "$scratch/state/rollback-tags.log" ]]; then
		fail 'duplicate permissions-policy must not roll back 3fp-web image'
	fi
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v2_sha" 'last-successful-commit not advanced on duplicate headers'

	# After reloading Caddy (single permissions-policy header), re-running v3 succeeds.
	printf 'single-header\n' > "$scratch/state/curl-mode"
	local v3_out
	v3_out="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v3_sha" "$v3_manifest" | /usr/local/sbin/deploy-3fp-release)"
	assert_eq "$v3_out" "Deployed refs/heads/main at $v3_sha." 'v3 deploy stdout after Caddy reload'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v3_sha" 'v3 last-successful-commit'

	# 9. Genuine https://3fp.org/api/health failure still triggers image rollback.
	local v3_image v3_prior_rollback
	v3_image="$(cat "$scratch/state/current-image")"
	v3_prior_rollback="$(cat "$scratch/state/rollback-pinned-image")"
	printf '# v4\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'v4 release'
	local v4_sha v4_manifest
	v4_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v4_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v4_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	: > "$scratch/state/docker.log"
	printf 'http-500\n' > "$scratch/state/curl-mode"
	local fail_rc=0 fail_err=''
	fail_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v4_sha" "$v4_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || fail_rc=$?
	assert_eq "$fail_rc" '1' 'HTTP 500 health check exit code'
	assert_contains "$fail_err" 'Deployment health check failed; restoring the previous image.' 'HTTP 500 rollback message'
	assert_eq "$(cat "$scratch/state/rollback-tags.log")" "$v3_image" 'rollback restored v3 image'
	assert_eq "$(cat "$scratch/state/current-image")" "$v3_image" '3fp-web running restored v3 image'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v3_prior_rollback" 'HTTP 500 rollback restored prior 3fp-road-id:rollback tag'
	assert_contains "$(cat "$scratch/state/docker.log")" "image rm sha256:image-$(cat "$scratch/state/build-count")" 'HTTP 500 rollback removed failed image'
	assert_contains "$(cat "$scratch/state/docker.log")" 'image prune --force --filter label=org.3fp.service=web' 'HTTP 500 rollback pruned labeled dangling images'
	assert_contains "$(cat "$scratch/state/docker.log")" 'buildx prune --force --max-used-space=4gb' 'HTTP 500 rollback pruned BuildKit cache'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v3_sha" 'last-successful-commit stayed at v3 on HTTP 500'

	# 10. SIGHUP during docker compose up -d cutover restores previous image and preserves last-successful-commit.
	printf '# v5\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'v5 release'
	local v5_sha v5_manifest
	v5_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v5_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v5_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/rollback-tags.log" "$scratch/state/cutover-in-progress" "$scratch/state/cutover-image"
	: > "$scratch/state/docker.log"
	printf 'single-header\n' > "$scratch/state/curl-mode"
	printf 'block-for-signal\n' > "$scratch/state/up-mode"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$v5_sha" "$v5_manifest" > "$scratch/state/deploy-stdin"
	/usr/local/sbin/deploy-3fp-release < "$scratch/state/deploy-stdin" > "$scratch/state/deploy-stdout" 2> "$scratch/state/deploy-stderr" &
	local cutover_pid=$!
	for _ in {1..250}; do
		[[ -f "$scratch/state/cutover-in-progress" ]] && break
		sleep 0.02
	done
	[[ -f "$scratch/state/cutover-in-progress" ]] || fail 'cutover signal test did not enter docker compose up'
	if [[ "$(cat "$scratch/state/cutover-image")" == "$v3_image" ]]; then
		fail 'cutover signal test did not switch to newly built image before SIGHUP'
	fi
	kill -HUP "$cutover_pid"
	local hup_rc=0
	wait "$cutover_pid" || hup_rc=$?
	assert_eq "$hup_rc" '129' 'SIGHUP during cutover exit code'
	assert_contains "$(cat "$scratch/state/deploy-stderr")" 'Deployment interrupted by SIGHUP; restoring the previous image.' 'SIGHUP rollback message'
	assert_eq "$(cat "$scratch/state/rollback-tags.log")" "$v3_image" 'SIGHUP rollback tagged v3 image'
	assert_eq "$(cat "$scratch/state/current-image")" "$v3_image" 'SIGHUP rollback restored v3 image on 3fp-web'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v3_prior_rollback" 'SIGHUP rollback restored prior 3fp-road-id:rollback tag'
	assert_contains "$(cat "$scratch/state/docker.log")" "image rm $(cat "$scratch/state/cutover-image")" 'SIGHUP rollback removed interrupted image'
	assert_contains "$(cat "$scratch/state/docker.log")" 'image prune --force --filter label=org.3fp.service=web' 'SIGHUP rollback pruned labeled dangling images'
	assert_eq "$(cat "$scratch/state/lock-status")" 'locked' 'SIGHUP rollback ran under active flock'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v3_sha" 'last-successful-commit stayed at v3 after SIGHUP'
	flock -n /run/lock/3fp-farin-release-deploy.lock true || fail 'deploy lock not released after SIGHUP rollback'

	# 11. SIGTERM during health polling restores previous image, preserves last-successful-commit, and allows clean retry.
	rm -f "$scratch/state/rollback-tags.log" "$scratch/state/health-poll-seen" "$scratch/state/cutover-image"
	: > "$scratch/state/docker.log"
	printf 'starting\n' > "$scratch/state/up-mode"
	/usr/local/sbin/deploy-3fp-release < "$scratch/state/deploy-stdin" > "$scratch/state/deploy-stdout" 2> "$scratch/state/deploy-stderr" &
	local poll_pid=$!
	for _ in {1..250}; do
		[[ -f "$scratch/state/health-poll-seen" ]] && break
		sleep 0.02
	done
	[[ -f "$scratch/state/health-poll-seen" ]] || fail 'health polling signal test did not enter polling loop'
	if [[ "$(cat "$scratch/state/current-image")" == "$v3_image" ]]; then
		fail 'health polling signal test did not have new image running before SIGTERM'
	fi
	kill -TERM "$poll_pid"
	local term_rc=0
	wait "$poll_pid" || term_rc=$?
	assert_eq "$term_rc" '143' 'SIGTERM during health polling exit code'
	assert_contains "$(cat "$scratch/state/deploy-stderr")" 'Deployment interrupted by SIGTERM; restoring the previous image.' 'SIGTERM rollback message'
	assert_eq "$(cat "$scratch/state/rollback-tags.log")" "$v3_image" 'SIGTERM rollback tagged v3 image'
	assert_eq "$(cat "$scratch/state/current-image")" "$v3_image" 'SIGTERM rollback restored v3 image on 3fp-web'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v3_prior_rollback" 'SIGTERM rollback restored prior 3fp-road-id:rollback tag'
	assert_contains "$(cat "$scratch/state/docker.log")" "image rm $(cat "$scratch/state/cutover-image")" 'SIGTERM rollback removed interrupted image'
	assert_contains "$(cat "$scratch/state/docker.log")" 'image prune --force --filter label=org.3fp.service=web' 'SIGTERM rollback pruned labeled dangling images'
	assert_eq "$(cat "$scratch/state/lock-status")" 'locked' 'SIGTERM rollback ran under active flock'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v3_sha" 'last-successful-commit stayed at v3 after SIGTERM'
	flock -n /run/lock/3fp-farin-release-deploy.lock true || fail 'deploy lock not released after SIGTERM rollback'

	# 12. SIGINT with closed stdout/stderr pipes (severed SSH stream) still completes rollback cleanly.
	rm -f "$scratch/state/rollback-tags.log" "$scratch/state/health-poll-seen" "$scratch/state/cutover-image"
	: > "$scratch/state/docker.log"
	printf 'starting\n' > "$scratch/state/up-mode"
	local int_rc
	int_rc="$(
		python3 - "$scratch/state" "$v3_image" <<'PY'
import os, pathlib, signal, subprocess, sys, time

state_dir = pathlib.Path(sys.argv[1])
previous_image = sys.argv[2]
r_fd, w_fd = os.pipe()
with (state_dir / 'deploy-stdin').open('rb') as stdin_file:
    proc = subprocess.Popen(
        ['/usr/local/sbin/deploy-3fp-release'],
        stdin=stdin_file,
        stdout=w_fd,
        stderr=w_fd,
    )
os.close(w_fd)

poll_seen = state_dir / 'health-poll-seen'
for _ in range(250):
    if poll_seen.exists():
        break
    time.sleep(0.02)
assert poll_seen.exists(), 'SIGINT test did not enter polling loop'
assert (state_dir / 'current-image').read_text().strip() != previous_image
os.close(r_fd)
os.kill(proc.pid, signal.SIGINT)
print(proc.wait())
PY
	)"
	assert_eq "$int_rc" '130' 'SIGINT broken-pipe exit code'
	assert_eq "$(cat "$scratch/state/rollback-tags.log")" "$v3_image" 'SIGINT broken-pipe rollback tagged v3 image'
	assert_eq "$(cat "$scratch/state/current-image")" "$v3_image" 'SIGINT broken-pipe rollback restored v3 image'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v3_prior_rollback" 'SIGINT broken-pipe rollback restored prior 3fp-road-id:rollback tag'
	assert_contains "$(cat "$scratch/state/docker.log")" "image rm $(cat "$scratch/state/cutover-image")" 'SIGINT broken-pipe rollback removed interrupted image'
	assert_contains "$(cat "$scratch/state/docker.log")" 'image prune --force --filter label=org.3fp.service=web' 'SIGINT broken-pipe rollback pruned labeled dangling images'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v3_sha" 'last-successful-commit stayed at v3 after SIGINT'
	flock -n /run/lock/3fp-farin-release-deploy.lock true || fail 'deploy lock not released after SIGINT rollback'

	# Retrying v5 after interrupted deploys succeeds cleanly.
	local v5_out
	v5_out="$(/usr/local/sbin/deploy-3fp-release < "$scratch/state/deploy-stdin")"
	assert_eq "$v5_out" "Deployed refs/heads/main at $v5_sha." 'v5 retry deploy stdout'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v5_sha" 'v5 retry last-successful-commit'

	# Sync latest repo deploy-release.sh into test origin for v6/v7 success-boundary tests.
	local v5_image v5_prior_rollback
	v5_image="$(cat "$scratch/state/current-image")"
	v5_prior_rollback="$(cat "$scratch/state/rollback-pinned-image")"
	cp "$repo_root/ops/farin/deploy-release.sh" "$scratch/work/ops/farin/deploy-release.sh"
	chmod 0644 "$scratch/work/ops/farin/deploy-release.sh"
	printf '# v6\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" add ops/farin/deploy-release.sh ops/farin/compose.yaml
	git -C "$scratch/work" commit --quiet -m 'v6 success-boundary release'
	local v6_sha v6_manifest
	v6_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v6_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v6_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	# 13. Pre-commit SIGHUP right after public /api/health probe succeeds rolls back image, checkout, and state consistently.
	rm -f "$scratch/state/rollback-tags.log"
	: > "$scratch/state/docker.log"
	printf 'signal-hup-after-ok\n' > "$scratch/state/curl-mode"
	local pre_commit_rc=0 pre_commit_err=''
	pre_commit_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v6_sha" "$v6_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || pre_commit_rc=$?
	assert_eq "$pre_commit_rc" '129' 'pre-commit SIGHUP exit code'
	assert_contains "$pre_commit_err" 'Deployment interrupted by SIGHUP; restoring the previous image.' 'pre-commit SIGHUP rollback message'
	assert_eq "$(cat "$scratch/state/current-image")" "$v5_image" 'pre-commit SIGHUP restored v5 image on 3fp-web'
	assert_eq "$(cat "$scratch/state/tagged-image")" "$v5_image" 'pre-commit SIGHUP restored 3fp-road-id:farin to v5'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v5_prior_rollback" 'pre-commit SIGHUP restored prior 3fp-road-id:rollback'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$v5_sha" 'pre-commit SIGHUP restored checkout HEAD to v5'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v5_sha" 'pre-commit SIGHUP kept last-successful-commit at v5'
	flock -n /run/lock/3fp-farin-release-deploy.lock true || fail 'deploy lock not released after pre-commit SIGHUP'

	# 14. Post-mv SIGHUP + closed pipes at the success boundary does NOT roll back and keeps image, checkout, and state at v6.
	rm -f "$scratch/state/rollback-tags.log" "$scratch/state/commit-mv-renamed"
	: > "$scratch/state/docker.log"
	printf 'single-header\n' > "$scratch/state/curl-mode"
	printf 'pause-and-signal-hup\n' > "$scratch/state/mv-mode"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$v6_sha" "$v6_manifest" > "$scratch/state/v6-stdin"
	local post_mv_rc
	post_mv_rc="$(
		python3 - "$scratch/state" <<'PY'
import os, pathlib, signal, subprocess, sys, time

state_dir = pathlib.Path(sys.argv[1])
r_fd, w_fd = os.pipe()
with (state_dir / 'v6-stdin').open('rb') as stdin_file:
    proc = subprocess.Popen(
        ['/usr/local/sbin/deploy-3fp-release'],
        stdin=stdin_file,
        stdout=w_fd,
        stderr=w_fd,
    )
os.close(w_fd)

mv_marker = state_dir / 'commit-mv-renamed'
for _ in range(250):
    if mv_marker.exists():
        break
    time.sleep(0.02)
assert mv_marker.exists(), 'post-mv boundary test did not reach state rename'
os.close(r_fd)
os.kill(proc.pid, signal.SIGHUP)
print(proc.wait())
PY
	)"
	assert_eq "$post_mv_rc" '0' 'post-mv SIGHUP boundary exit code'
	if [[ -f "$scratch/state/rollback-tags.log" ]]; then
		fail 'post-mv SIGHUP must not roll back 3fp-web image after last-successful-commit is updated'
	fi
	local v6_image
	v6_image="sha256:image-$(cat "$scratch/state/build-count")"
	assert_eq "$(cat "$scratch/state/current-image")" "$v6_image" 'post-mv SIGHUP kept v6 image running on 3fp-web'
	assert_eq "$(cat "$scratch/state/tagged-image")" "$v6_image" 'post-mv SIGHUP kept 3fp-road-id:farin at v6'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v5_image" 'post-mv SIGHUP kept v5 as 3fp-road-id:rollback'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$v6_sha" 'post-mv SIGHUP kept checkout HEAD at v6'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v6_sha" 'post-mv SIGHUP kept last-successful-commit at v6'
	flock -n /run/lock/3fp-farin-release-deploy.lock true || fail 'deploy lock not released after post-mv SIGHUP'

	# 15. Failed state rename after partial write restores last-successful-commit, checkout, and image back to v6.
	printf '# v7\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'v7 failed-state-commit release'
	local v7_sha v7_manifest
	v7_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	v7_manifest="$(manifest_sha256_for_commit "$scratch/work" "$v7_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/rollback-tags.log"
	: > "$scratch/state/docker.log"
	printf 'write-and-fail\n' > "$scratch/state/mv-mode"
	local mv_fail_rc=0 mv_fail_err=''
	mv_fail_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$v7_sha" "$v7_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || mv_fail_rc=$?
	assert_eq "$mv_fail_rc" '1' 'failed state rename exit code'
	assert_contains "$mv_fail_err" 'Failed to record deployed commit state; restoring the previous image.' 'failed state rename rollback message'
	assert_contains "$mv_fail_err" "Restored deployment state file to $v6_sha." 'failed state rename state restore message'
	assert_contains "$mv_fail_err" 'Rollback succeeded; restored container passed health verification.' 'failed state rename rollback health verification'
	assert_eq "$(cat "$scratch/state/current-image")" "$v6_image" 'failed state rename restored v6 image on 3fp-web'
	assert_eq "$(cat "$scratch/state/tagged-image")" "$v6_image" 'failed state rename restored 3fp-road-id:farin to v6'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$v5_image" 'failed state rename restored 3fp-road-id:rollback to v5'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$v6_sha" 'failed state rename restored checkout HEAD to v6'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$v6_sha" 'failed state rename restored last-successful-commit to v6'
	assert_eq "$(ls -A /var/lib/3fp-farin-release-deploy)" 'last-successful-commit' 'failed state rename cleaned up temporary state files'

	# 16. Four-commit burst with out-of-order CI completion serializes on flock (1800s) and skips older ancestors cleanly.
	local b1_sha b2_sha b3_sha b4_sha b1_manifest b2_manifest b3_manifest b4_manifest
	printf '# burst-1\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'burst 1 release'
	b1_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	b1_manifest="$(manifest_sha256_for_commit "$scratch/work" "$b1_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	printf '# burst-2\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'burst 2 release'
	b2_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	b2_manifest="$(manifest_sha256_for_commit "$scratch/work" "$b2_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	printf '# burst-3\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'burst 3 release'
	b3_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	b3_manifest="$(manifest_sha256_for_commit "$scratch/work" "$b3_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	printf '# burst-4\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'burst 4 release'
	b4_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	b4_manifest="$(manifest_sha256_for_commit "$scratch/work" "$b4_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/build-in-progress" "$scratch/state/fail-commit"
	printf '0.12\n' > "$scratch/state/build-delay"
	printf 'single-header\n' > "$scratch/state/curl-mode"
	local builds_before_burst
	builds_before_burst="$(cat "$scratch/state/build-count")"

	printf 'refs/heads/main\n%s\n%s\n{}\n' "$b4_sha" "$b4_manifest" > "$scratch/state/b4-stdin"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$b2_sha" "$b2_manifest" > "$scratch/state/b2-stdin"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$b1_sha" "$b1_manifest" > "$scratch/state/b1-stdin"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$b3_sha" "$b3_manifest" > "$scratch/state/b3-stdin"

	/usr/local/sbin/deploy-3fp-release < "$scratch/state/b4-stdin" > "$scratch/state/b4-out" 2> "$scratch/state/b4-err" &
	local b4_pid=$!
	for _ in {1..250}; do
		[[ -f "$scratch/state/build-in-progress" ]] && break
		sleep 0.01
	done
	[[ -f "$scratch/state/build-in-progress" ]] || fail 'four-commit burst test did not enter b4 build under flock'

	/usr/local/sbin/deploy-3fp-release < "$scratch/state/b2-stdin" > "$scratch/state/b2-out" 2> "$scratch/state/b2-err" &
	local b2_pid=$!
	/usr/local/sbin/deploy-3fp-release < "$scratch/state/b1-stdin" > "$scratch/state/b1-out" 2> "$scratch/state/b1-err" &
	local b1_pid=$!
	/usr/local/sbin/deploy-3fp-release < "$scratch/state/b3-stdin" > "$scratch/state/b3-out" 2> "$scratch/state/b3-err" &
	local b3_pid=$!

	local b4_rc=0 b2_rc=0 b1_rc=0 b3_rc=0
	wait "$b4_pid" || b4_rc=$?
	wait "$b2_pid" || b2_rc=$?
	wait "$b1_pid" || b1_rc=$?
	wait "$b3_pid" || b3_rc=$?

	assert_eq "$b4_rc" '0' 'four-commit burst tip b4 exit code'
	assert_eq "$b2_rc" '0' 'four-commit burst queued b2 exit code'
	assert_eq "$b1_rc" '0' 'four-commit burst queued b1 exit code'
	assert_eq "$b3_rc" '0' 'four-commit burst queued b3 exit code'
	assert_eq "$(cat "$scratch/state/b4-out")" "Deployed refs/heads/main at $b4_sha." 'four-commit burst tip b4 stdout'
	assert_eq "$(cat "$scratch/state/b2-out")" "Skipping commit $b2_sha; newer commit $b4_sha is already deployed." 'four-commit burst b2 skip stdout'
	assert_eq "$(cat "$scratch/state/b1-out")" "Skipping commit $b1_sha; newer commit $b4_sha is already deployed." 'four-commit burst b1 skip stdout'
	assert_eq "$(cat "$scratch/state/b3-out")" "Skipping commit $b3_sha; newer commit $b4_sha is already deployed." 'four-commit burst b3 skip stdout'
	assert_eq "$(cat "$scratch/state/build-count")" "$((builds_before_burst + 1))" 'four-commit out-of-order burst built only tip b4'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$b4_sha" 'four-commit burst converged last-successful-commit to b4'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$b4_sha" 'four-commit burst converged checkout HEAD to b4'

	# 17. Queued intermediate healthy commit deploys and persists as rollback target when subsequent commit fails /api/health.
	local b4_image m1_sha m2_sha m1_manifest m2_manifest
	b4_image="$(cat "$scratch/state/current-image")"

	printf '# intermediate-healthy\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'intermediate healthy release'
	m1_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	m1_manifest="$(manifest_sha256_for_commit "$scratch/work" "$m1_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	printf '# subsequent-broken\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'subsequent broken release'
	m2_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	m2_manifest="$(manifest_sha256_for_commit "$scratch/work" "$m2_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/build-in-progress" "$scratch/state/rollback-tags.log"
	printf '0.12\n' > "$scratch/state/build-delay"
	printf '%s\n' "$m2_sha" > "$scratch/state/fail-commit"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$m1_sha" "$m1_manifest" > "$scratch/state/m1-stdin"
	printf 'refs/heads/main\n%s\n%s\n{}\n' "$m2_sha" "$m2_manifest" > "$scratch/state/m2-stdin"

	/usr/local/sbin/deploy-3fp-release < "$scratch/state/m1-stdin" > "$scratch/state/m1-out" 2> "$scratch/state/m1-err" &
	local m1_pid=$!
	for _ in {1..250}; do
		[[ -f "$scratch/state/build-in-progress" ]] && break
		sleep 0.01
	done
	[[ -f "$scratch/state/build-in-progress" ]] || fail 'intermediate rollback test did not enter m1 build under flock'

	/usr/local/sbin/deploy-3fp-release < "$scratch/state/m2-stdin" > "$scratch/state/m2-out" 2> "$scratch/state/m2-err" &
	local m2_pid=$!

	local m1_rc=0 m2_rc=0
	wait "$m1_pid" || m1_rc=$?
	wait "$m2_pid" || m2_rc=$?
	rm -f "$scratch/state/build-delay" "$scratch/state/fail-commit"

	assert_eq "$m1_rc" '0' 'queued intermediate healthy m1 exit code'
	assert_eq "$(cat "$scratch/state/m1-out")" "Deployed refs/heads/main at $m1_sha." 'queued intermediate healthy m1 stdout'
	assert_eq "$m2_rc" '1' 'queued broken m2 exit code'
	assert_contains "$(cat "$scratch/state/m2-err")" 'Deployment health check failed; restoring the previous image.' 'queued broken m2 rollback stderr'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$m1_sha" 'rollback preserved intermediate m1 last-successful-commit'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$m1_sha" 'rollback preserved intermediate m1 checkout HEAD'
	local m1_image
	m1_image="sha256:image-$(( $(cat "$scratch/state/build-count") - 1 ))"
	assert_eq "$(cat "$scratch/state/current-image")" "$m1_image" 'rollback restored intermediate m1 image on 3fp-web'
	assert_eq "$(cat "$scratch/state/tagged-image")" "$m1_image" 'rollback restored intermediate m1 image on 3fp-road-id:farin'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$b4_image" 'rollback preserved b4 as prior 3fp-road-id:rollback tag'

	# 18. Stage 1 candidate verification failure aborts before touching 3fp-web, cleans up web-candidate, and restores checkout.
	printf '# stage1-fail\n' >> "$scratch/work/ops/farin/compose.yaml"
	git -C "$scratch/work" commit --quiet -am 'stage 1 regression'
	local s1_sha s1_manifest
	s1_sha="$(git -C "$scratch/work" rev-parse HEAD)"
	s1_manifest="$(manifest_sha256_for_commit "$scratch/work" "$s1_sha")"
	git -C "$scratch/work" push --quiet "$scratch/origin.git" main

	rm -f "$scratch/state/rollback-tags.log"
	: > "$scratch/state/docker.log"
	: > "$scratch/state/verify.log"
	printf 'fail-stage1-ingress\n' > "$scratch/state/verify-mode"
	local s1_rc=0 s1_err=''
	s1_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$s1_sha" "$s1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || s1_rc=$?
	assert_eq "$s1_rc" '1' 'Stage 1 candidate ingress failure exit code'
	assert_contains "$s1_err" 'Candidate route and ingress verification failed; aborting before cutover.' 'Stage 1 candidate abort message'
	if [[ -f "$scratch/state/rollback-tags.log" ]]; then
		fail 'Stage 1 candidate failure must not roll back or touch 3fp-web'
	fi
	if grep -Fq 'up -d --no-deps web' "$scratch/state/docker.log"; then
		fail 'Stage 1 candidate failure must not run compose up -d --no-deps web'
	fi
	if [[ -f "$scratch/state/candidate-id" || -f "$scratch/state/candidate-tagged-image" ]]; then
		fail 'Stage 1 candidate failure must stop/remove web-candidate and remove candidate image tag'
	fi
	assert_contains "$(cat "$scratch/state/verify.log")" '--connect-url http://172.18.0.20:3000' 'Stage 1 probed candidate IP'
	assert_contains "$(cat "$scratch/state/verify.log")" '--check-container farin-web-candidate-' 'Stage 1 passed candidate container ID'
	assert_eq "$(cat "$scratch/state/current-image")" "$m1_image" 'Stage 1 candidate failure left m1 image running on 3fp-web'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$b4_image" 'Stage 1 candidate failure restored b4 on 3fp-road-id:rollback'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$m1_sha" 'Stage 1 candidate failure restored checkout HEAD to m1'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$m1_sha" 'Stage 1 candidate failure kept last-successful-commit at m1'

	# 18b. Candidate HTTP healthcheck failure aborts before Stage 1 and before touching 3fp-web.
	rm -f "$scratch/state/rollback-tags.log"
	: > "$scratch/state/docker.log"
	: > "$scratch/state/verify.log"
	printf 'ok\n' > "$scratch/state/verify-mode"
	printf 'unhealthy\n' > "$scratch/state/candidate-health-mode"
	local cand_health_rc=0 cand_health_err=''
	cand_health_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$s1_sha" "$s1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || cand_health_rc=$?
	assert_eq "$cand_health_rc" '1' 'Candidate health failure exit code'
	assert_contains "$cand_health_err" 'Candidate container health check failed; aborting before cutover.' 'Candidate health abort message'
	if grep -Fq 'up -d --no-deps web' "$scratch/state/docker.log"; then
		fail 'Candidate health failure must not run compose up -d --no-deps web'
	fi
	assert_eq "$(cat "$scratch/state/verify.log")" '' 'Candidate health failure skipped Stage 1 verification'
	assert_eq "$(cat "$scratch/state/current-image")" "$m1_image" 'Candidate health failure left m1 running on 3fp-web'
	assert_eq "$(git -C /opt/3fp-farin-release rev-parse HEAD)" "$m1_sha" 'Candidate health failure restored checkout HEAD to m1'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$m1_sha" 'Candidate health failure kept last-successful-commit at m1'

	# 19. Stage 2 public failure leaves 3fp-web running without advancing state, and retry preserves committed rollback lineage.
	rm -f "$scratch/state/rollback-tags.log"
	printf 'fail-stage2-ingress\n' > "$scratch/state/verify-mode"
	local s2_rc=0 s2_err=''
	s2_err="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$s1_sha" "$s1_manifest" | /usr/local/sbin/deploy-3fp-release 2>&1 >/dev/null)" || s2_rc=$?
	assert_eq "$s2_rc" '1' 'Stage 2 ingress failure exit code'
	assert_contains "$s2_err" 'Leaving 3fp-web running without rollback or advancing last-successful-commit' 'Stage 2 remediation message'
	if [[ -f "$scratch/state/rollback-tags.log" ]]; then
		fail 'Stage 2 failure must not roll back 3fp-web image'
	fi
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$m1_sha" 'Stage 2 failure kept last-successful-commit at m1'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$m1_image" 'Stage 2 failure kept m1 on 3fp-road-id:rollback'

	printf 'ok\n' > "$scratch/state/verify-mode"
	local s2_retry_out=''
	s2_retry_out="$(printf 'refs/heads/main\n%s\n%s\n{}\n' "$s1_sha" "$s1_manifest" | /usr/local/sbin/deploy-3fp-release)"
	assert_eq "$s2_retry_out" "Deployed refs/heads/main at $s1_sha." 'Stage 2 retry stdout'
	assert_eq "$(cat /var/lib/3fp-farin-release-deploy/last-successful-commit)" "$s1_sha" 'Stage 2 retry promoted last-successful-commit'
	assert_eq "$(cat "$scratch/state/rollback-pinned-image")" "$m1_image" 'Stage 2 retry preserved committed m1 image on 3fp-road-id:rollback'
}

if [[ "${1:-}" == '--inside-namespace' ]]; then
	run_namespace_suite "$2"
	exit 0
fi

run_static_checks

scratch_dir="$(mktemp -d)"
used_sudo=false
cleanup_scratch() {
	if [[ -z "${scratch_dir:-}" || ! -e "$scratch_dir" ]]; then
		return 0
	fi
	if ! rm -rf "$scratch_dir" 2>/dev/null && [[ "$used_sudo" == 'true' ]]; then
		sudo -n rm -rf "$scratch_dir"
	fi
}
trap cleanup_scratch EXIT

namespace_mode="${FARIN_TEST_NAMESPACE_MODE:-auto}"
case "$namespace_mode" in
	auto | user | sudo | root) ;;
	*)
		fail "Unsupported FARIN_TEST_NAMESPACE_MODE: $namespace_mode"
		;;
esac

if [[ "$EUID" -eq 0 && ( "$namespace_mode" == 'auto' || "$namespace_mode" == 'root' ) ]]; then
	unshare --mount --propagation private /usr/bin/bash "$0" --inside-namespace "$scratch_dir"
elif [[ "$namespace_mode" == 'auto' || "$namespace_mode" == 'user' ]] &&
	unshare --user --map-root-user --mount --propagation private true 2>/dev/null; then
	unshare --user --map-root-user --mount --propagation private /usr/bin/bash "$0" --inside-namespace "$scratch_dir"
elif [[ "$namespace_mode" == 'auto' || "$namespace_mode" == 'sudo' ]] &&
	sudo -n true 2>/dev/null; then
	used_sudo=true
	chmod 0755 "$scratch_dir"
	sudo -n unshare --mount --propagation private /usr/bin/bash "$0" --inside-namespace "$scratch_dir"
else
	fail "Cannot create an isolated mount namespace for mode '$namespace_mode' (need unprivileged userns or passwordless sudo)."
fi

printf 'Farin deployer syntax and isolated namespace tests passed.\n'
