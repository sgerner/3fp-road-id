#!/usr/bin/env bash
set -Eeuo pipefail

readonly repository_url='https://github.com/sgerner/3fp-road-id.git'
readonly repository_path='/opt/3fp-farin-release'
readonly compose_directory="$repository_path/ops/farin"
readonly compose_file="$compose_directory/compose.yaml"
readonly state_directory='/var/lib/3fp-farin-release-deploy'
readonly state_file="$state_directory/last-successful-commit"
readonly public_health_url='https://3fp.org/api/health'
readonly health_max_attempts=90
readonly local_health_attempts=10
readonly local_health_delay_seconds=2
readonly public_health_attempts=12
readonly public_health_delay_seconds=5
readonly public_verify_attempts=5
readonly public_verify_delay_seconds=5
readonly public_origin_ip='45.142.194.24'
readonly lock_wait_seconds=1800
readonly image_name='3fp-road-id:farin'
readonly candidate_image_name='3fp-road-id:candidate'
readonly candidate_service_name='web-candidate'
readonly rollback_image_name='3fp-road-id:rollback'
readonly build_env_file=/etc/3fp/build.env
readonly production_env_file=/etc/3fp/production.env
readonly attestation_repo='sgerner/3fp-road-id'
readonly attestation_signer_workflow='sgerner/3fp-road-id/.github/workflows/ci.yml'
readonly manifest_schema='3fp.farin.release-manifest.v1'
readonly manifest_bundle_limit=65536
# Bump whenever gatekeeper-stage code changes (the functions pinned by
# src/lib/server/farinDeploy.test.js). The installed /usr/local/sbin/deploy-3fp-release
# then refuses commits whose revision differs until it is refreshed.
readonly gatekeeper_revision=1

target_commit=''
previous_commit=''
previous_image=''
prior_rollback_image=''
built_image=''
candidate_container_id=''
had_previous_state_file=false
state_tmp=''
health_headers=''
manifest_file=''
manifest_bundle_file=''
checkout_modified=false
rollback_tag_pinned=false
build_started=false
candidate_started=false
cutover_started=false
deploy_succeeded=false
rollback_in_progress=false
health_sleep_pid=''
compose=(
	docker compose
	--project-name farin
	--project-directory "$compose_directory"
	-f "$compose_file"
)

validate_deploy_ref_and_commit() {
	local ref="$1"
	local commit="$2"
	case "$ref" in
		refs/heads/main) ;;
		*)
			printf 'Rejected deployment ref.\n' >&2
			exit 2
			;;
	esac
	if ! git check-ref-format "$ref" >/dev/null 2>&1; then
		printf 'Rejected deployment ref.\n' >&2
		exit 2
	fi
	if [[ ! "$commit" =~ ^[a-f0-9]{40}$ ]]; then
		printf 'Rejected deployment commit.\n' >&2
		exit 2
	fi
}

validate_deploy_inputs() {
	local ref="$1"
	local commit="$2"
	local manifest_sha256="${3:-}"
	validate_deploy_ref_and_commit "$ref" "$commit"
	if [[ ! "$manifest_sha256" =~ ^[a-f0-9]{64}$ ]]; then
		printf 'Rejected deployment manifest digest.\n' >&2
		exit 2
	fi
}

acquire_deploy_lock() {
	exec 9>/run/lock/3fp-farin-release-deploy.lock
	if ! flock -w "$lock_wait_seconds" 9; then
		printf 'A Farin 3fp deployment is already running.\n' >&2
		exit 1
	fi
}

stop_health_sleep() {
	if [[ -n "$health_sleep_pid" ]]; then
		kill "$health_sleep_pid" 2>/dev/null || true
		wait "$health_sleep_pid" 2>/dev/null || true
		health_sleep_pid=''
	fi
}

cleanup_health_headers() {
	if [[ -n "$health_headers" ]]; then
		rm -f -- "$health_headers" >/dev/null 2>&1 || true
		health_headers=''
	fi
}

cleanup_manifest_file() {
	if [[ -n "$manifest_file" ]]; then
		rm -f -- "$manifest_file" >/dev/null 2>&1 || true
		manifest_file=''
	fi
	if [[ -n "$manifest_bundle_file" ]]; then
		rm -f -- "$manifest_bundle_file" >/dev/null 2>&1 || true
		manifest_bundle_file=''
	fi
}

sha256_stdin() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum | awk '{print $1}'
	else
		shasum -a 256 | awk '{print $1}'
	fi
}

verify_release_manifest_attestation() {
	local commit="$1"
	local expected_manifest_sha256="$2"
	local manifest_bundle="$3"

	if ! command -v gh >/dev/null 2>&1; then
		printf 'GitHub CLI (gh) is required on Farin to verify release manifest attestations.\n' >&2
		exit 1
	fi

	local tree_sha=''
	tree_sha="$(git -C "$repository_path" rev-parse --verify --quiet "${commit}^{tree}" 2>/dev/null || true)"
	if [[ ! "$tree_sha" =~ ^[a-f0-9]{40}$ ]]; then
		printf 'Failed to resolve Git tree for commit %s.\n' "$commit" >&2
		exit 1
	fi

	local rel_path blob_sha
	local dockerfile_sha=''
	local compose_sha=''
	local deploy_script_sha=''
	local package_lock_sha=''
	for rel_path in \
		'ops/farin/Dockerfile' \
		'ops/farin/compose.yaml' \
		'ops/farin/deploy-release.sh' \
		'package-lock.json'; do
		if ! git -C "$repository_path" cat-file -e "${commit}:${rel_path}" 2>/dev/null; then
			printf 'Required release manifest file %s is missing from commit %s.\n' "$rel_path" "$commit" >&2
			exit 1
		fi
		blob_sha="$(git -C "$repository_path" show "${commit}:${rel_path}" | sha256_stdin)"
		if [[ ! "$blob_sha" =~ ^[a-f0-9]{64}$ ]]; then
			printf 'Failed to hash %s from commit %s.\n' "$rel_path" "$commit" >&2
			exit 1
		fi
		case "$rel_path" in
			'ops/farin/Dockerfile') dockerfile_sha="$blob_sha" ;;
			'ops/farin/compose.yaml') compose_sha="$blob_sha" ;;
			'ops/farin/deploy-release.sh') deploy_script_sha="$blob_sha" ;;
			'package-lock.json') package_lock_sha="$blob_sha" ;;
		esac
	done

	manifest_file="$(mktemp)"
	printf '{"commit":"%s","files":{"ops/farin/Dockerfile":"%s","ops/farin/compose.yaml":"%s","ops/farin/deploy-release.sh":"%s","package-lock.json":"%s"},"repository":"%s","schema":"%s","tree":"%s"}\n' \
		"$commit" \
		"$dockerfile_sha" \
		"$compose_sha" \
		"$deploy_script_sha" \
		"$package_lock_sha" \
		"$attestation_repo" \
		"$manifest_schema" \
		"$tree_sha" > "$manifest_file"

	local computed_manifest_sha256=''
	computed_manifest_sha256="$(sha256_stdin < "$manifest_file")"
	if [[ "$computed_manifest_sha256" != "$expected_manifest_sha256" ]]; then
		printf 'Release manifest digest mismatch for commit %s (expected %s, computed %s).\n' \
			"$commit" "$expected_manifest_sha256" "$computed_manifest_sha256" >&2
		cleanup_manifest_file
		exit 1
	fi

	local verify_output=''
	manifest_bundle_file="$(mktemp --suffix=.json)"
	printf '%s\n' "$manifest_bundle" > "$manifest_bundle_file"
	if ! verify_output="$(
		gh attestation verify "$manifest_file" \
			--bundle "$manifest_bundle_file" \
			--repo "$attestation_repo" \
			--signer-workflow "$attestation_signer_workflow" \
			--source-ref refs/heads/main \
			--source-digest "$commit" 2>&1
	)"; then
		if [[ -n "$verify_output" ]]; then
			printf '%s\n' "$verify_output" >&2
		fi
		printf 'Release manifest attestation verification failed for commit %s.\n' "$commit" >&2
		cleanup_manifest_file
		exit 1
	fi

	cleanup_manifest_file
}

verify_gatekeeper_is_current() {
	local commit="$1"
	local target_revision=''
	local staged_script="$state_directory/deploy-release.next.sh"
	target_revision="$(
		git -C "$repository_path" show "${commit}:ops/farin/deploy-release.sh" |
			sed -n 's/^readonly gatekeeper_revision=\([0-9][0-9]*\)$/\1/p' |
			head -n 1
	)"
	if [[ "${target_revision:-0}" == "$gatekeeper_revision" ]]; then
		return 0
	fi

	install -d -m 0755 "$state_directory"
	git -C "$repository_path" show "${commit}:ops/farin/deploy-release.sh" > "$staged_script"
	chmod 0600 "$staged_script"
	printf 'Stale Farin gatekeeper: installed /usr/local/sbin/deploy-3fp-release is revision %s but commit %s requires revision %s.\n' \
		"$gatekeeper_revision" "$commit" "${target_revision:-0}" >&2
	printf 'Nothing was deployed. Refresh the gatekeeper, then re-run the deploy:\n' >&2
	printf '  sudo /opt/3fp-farin-release/ops/farin/install-deployer.sh --refresh-script %s\n' "$staged_script" >&2
	exit 3
}

prune_docker_artifacts() {
	docker image prune --force --filter label=org.3fp.service=web || true
	if ! docker buildx prune --force --max-used-space=4gb; then
		docker builder prune --force --keep-storage=4gb || true
	fi
}

restore_prior_rollback_tag() {
	if [[ -n "$prior_rollback_image" ]]; then
		docker image tag "$prior_rollback_image" "$rollback_image_name" || true
	elif [[ "$rollback_tag_pinned" == 'true' ]]; then
		docker image rm "$rollback_image_name" >/dev/null 2>&1 || true
	fi
	rollback_tag_pinned=false
}

cleanup_candidate_container() {
	if [[ "$candidate_started" != 'true' && -z "$candidate_container_id" ]]; then
		return 0
	fi
	"${compose[@]}" --profile candidate rm -f -s "$candidate_service_name" >/dev/null 2>&1 || true
	if [[ -n "$candidate_container_id" ]]; then
		docker rm -f "$candidate_container_id" >/dev/null 2>&1 || true
	fi
	candidate_container_id=''
	candidate_started=false
}

cleanup_pre_cutover_build() {
	cleanup_candidate_container
	if [[ "$build_started" != 'true' && "$rollback_tag_pinned" != 'true' ]]; then
		return 0
	fi
	local candidate_image_id="$built_image"
	if [[ "$build_started" == 'true' && -z "$candidate_image_id" ]]; then
		candidate_image_id="$(docker image inspect --format '{{.Id}}' "$candidate_image_name" 2>/dev/null || true)"
	fi
	local current_farin_image=''
	if [[ "$build_started" == 'true' ]]; then
		current_farin_image="$(docker image inspect --format '{{.Id}}' "$image_name" 2>/dev/null || true)"
	fi
	if [[ -n "$previous_image" ]]; then
		if [[ "$current_farin_image" != "$previous_image" ]]; then
			docker image tag "$previous_image" "$image_name" >/dev/null 2>&1 || true
		fi
	elif [[ -n "$current_farin_image" ]]; then
		docker image rm "$image_name" >/dev/null 2>&1 || true
	fi
	restore_prior_rollback_tag
	docker image rm "$candidate_image_name" >/dev/null 2>&1 || true
	if [[ -n "$candidate_image_id" && "$candidate_image_id" != "$previous_image" && "$candidate_image_id" != "$prior_rollback_image" ]]; then
		docker image rm "$candidate_image_id" >/dev/null 2>&1 || true
	fi
	if [[ -n "$current_farin_image" && "$current_farin_image" != "$candidate_image_id" && "$current_farin_image" != "$previous_image" && "$current_farin_image" != "$prior_rollback_image" ]]; then
		docker image rm "$current_farin_image" || true
	fi
	if [[ "$build_started" == 'true' ]]; then
		prune_docker_artifacts
	fi
}

restore_previous_checkout() {
	if [[ -z "$previous_commit" ]]; then
		return 0
	fi
	if ! git -C "$repository_path" checkout --quiet --detach --force "$previous_commit" >/dev/null; then
		printf 'Failed to restore deployment checkout to %s.\n' "$previous_commit" >&2
		return 1
	fi
	if ! git -C "$repository_path" clean -fdx >/dev/null; then
		printf 'Failed to clean deployment checkout at %s.\n' "$previous_commit" >&2
		return 1
	fi
	return 0
}

restore_previous_state() {
	if [[ -n "$state_tmp" ]]; then
		rm -f "$state_tmp" >/dev/null 2>&1 || true
		state_tmp=''
	fi
	if [[ "$had_previous_state_file" == 'true' ]]; then
		local current_state=''
		if [[ -f "$state_file" && ! -L "$state_file" ]]; then
			current_state="$(cat "$state_file" 2>/dev/null || true)"
		fi
		if [[ "$current_state" == "$previous_commit" ]]; then
			return 0
		fi
		if [[ "$EUID" -eq 0 ]]; then
			install -d -o root -g root -m 0755 "$state_directory" || {
				printf 'Failed to restore deployment state file to %s.\n' "$previous_commit" >&2
				return 1
			}
		else
			install -d -m 0755 "$state_directory" || {
				printf 'Failed to restore deployment state file to %s.\n' "$previous_commit" >&2
				return 1
			}
		fi
		local rollback_state_tmp="$state_file.rollback.$$"
		if printf '%s\n' "$previous_commit" > "$rollback_state_tmp" &&
			chmod 0644 "$rollback_state_tmp" &&
			mv -f "$rollback_state_tmp" "$state_file"; then
			printf 'Restored deployment state file to %s.\n' "$previous_commit" >&2
			return 0
		fi
		rm -f "$rollback_state_tmp" >/dev/null 2>&1 || true
		printf 'Failed to restore deployment state file to %s.\n' "$previous_commit" >&2
		return 1
	fi
	if [[ -e "$state_file" || -L "$state_file" ]]; then
		if ! rm -f "$state_file" >/dev/null 2>&1; then
			printf 'Failed to remove uncommitted deployment state file.\n' >&2
			return 1
		fi
		printf 'Removed uncommitted deployment state file.\n' >&2
	fi
	return 0
}

commit_deployment_state() {
	if [[ "$EUID" -eq 0 ]]; then
		install -d -o root -g root -m 0755 "$state_directory" || return 1
	else
		install -d -m 0755 "$state_directory" || return 1
	fi
	state_tmp="$state_file.$$"
	printf '%s\n' "$target_commit" > "$state_tmp" || return 1
	chmod 0644 "$state_tmp" || return 1
	trap '' PIPE HUP INT TERM
	if ! mv -f "$state_tmp" "$state_file"; then
		return 1
	fi
	deploy_succeeded=true
	state_tmp=''
	return 0
}

env_file_has_nonempty_var() {
	local env_file="$1"
	local key="$2"
	awk -v target="$key" '
		{
			line = $0
			sub(/\r$/, "", line)
			if (line ~ /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/) {
				rest = line
				sub(/^[[:space:]]*(export[[:space:]]+)?/, "", rest)
				eq = index(rest, "=")
				k = substr(rest, 1, eq - 1)
				sub(/[[:space:]]+$/, "", k)
				if (k == target) {
					v = substr(rest, eq + 1)
					sub(/^[[:space:]]+/, "", v)
					if (substr(v, 1, 1) == "\"") {
						sub(/^"/, "", v)
						sub(/"[[:space:]]*(#.*)?$/, "", v)
					} else if (substr(v, 1, 1) == "'"'"'") {
						sub(/^'"'"'/, "", v)
						sub(/'"'"'[[:space:]]*(#.*)?$/, "", v)
					} else {
						sub(/[[:space:]]*#.*$/, "", v)
						sub(/[[:space:]]+$/, "", v)
					}
					has_nonempty = (length(v) > 0) ? 1 : 0
				}
			}
		}
		END { exit(has_nonempty ? 0 : 1) }
	' "$env_file"
}

extract_nonempty_env_var_line() {
	local env_file="$1"
	local key="$2"
	awk -v target="$key" '
		{
			line = $0
			sub(/\r$/, "", line)
			if (line ~ /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/) {
				rest = line
				sub(/^[[:space:]]*(export[[:space:]]+)?/, "", rest)
				eq = index(rest, "=")
				k = substr(rest, 1, eq - 1)
				sub(/[[:space:]]+$/, "", k)
				if (k == target) {
					v = substr(rest, eq + 1)
					sub(/^[[:space:]]+/, "", v)
					unquoted = v
					if (substr(unquoted, 1, 1) == "\"") {
						sub(/^"/, "", unquoted)
						sub(/"[[:space:]]*(#.*)?$/, "", unquoted)
					} else if (substr(unquoted, 1, 1) == "'"'"'") {
						sub(/^'"'"'/, "", unquoted)
						sub(/'"'"'[[:space:]]*(#.*)?$/, "", unquoted)
					} else {
						sub(/[[:space:]]*#.*$/, "", unquoted)
						sub(/[[:space:]]+$/, "", unquoted)
					}
					if (length(unquoted) > 0) {
						found = rest
					} else {
						found = ""
					}
				}
			}
		}
		END {
			if (length(found) > 0) {
				print found
			}
		}
	' "$env_file"
}

migrate_turnstile_env_to_production() {
	local src_build_env="$1"
	local dst_prod_env="$2"
	if ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?TURNSTILE_(ENABLED|SECRET_KEY)[[:space:]]*=' "$src_build_env"; then
		return 0
	fi

	local -a lines_to_append=()
	local -a keys_to_replace=()
	local key val_line
	for key in TURNSTILE_ENABLED TURNSTILE_SECRET_KEY; do
		val_line="$(extract_nonempty_env_var_line "$src_build_env" "$key")"
		if [[ -n "$val_line" ]] && ! env_file_has_nonempty_var "$dst_prod_env" "$key"; then
			lines_to_append+=("$val_line")
			keys_to_replace+=("$key")
		fi
	done

	local prod_tmp=''
	local build_tmp=''
	if ((${#lines_to_append[@]} > 0)); then
		prod_tmp="$(mktemp "$(dirname "$dst_prod_env")/.production.env.migrate.XXXXXX")"
		chmod 0600 "$prod_tmp"
		if [[ "$EUID" -eq 0 ]]; then
			chown root:root "$prod_tmp"
		fi
		local strip_pattern=''
		local k
		for k in "${keys_to_replace[@]}"; do
			if [[ -n "$strip_pattern" ]]; then
				strip_pattern+="|"
			fi
			strip_pattern+="$k"
		done
		if ! awk -v keys="$strip_pattern" '
			{
				line = $0
				sub(/\r$/, "", line)
				if (line ~ ("^[[:space:]]*(export[[:space:]]+)?(" keys ")[[:space:]]*=")) {
					next
				}
				print
			}
		' "$dst_prod_env" > "$prod_tmp"; then
			rm -f "$prod_tmp" >/dev/null 2>&1 || true
			return 1
		fi
		local line
		for line in "${lines_to_append[@]}"; do
			if ! printf '%s\n' "$line" >> "$prod_tmp"; then
				rm -f "$prod_tmp" >/dev/null 2>&1 || true
				return 1
			fi
		done
		if ! mv -f "$prod_tmp" "$dst_prod_env"; then
			rm -f "$prod_tmp" >/dev/null 2>&1 || true
			return 1
		fi
	fi

	build_tmp="$(mktemp "$(dirname "$src_build_env")/.build.env.migrate.XXXXXX")"
	chmod 0600 "$build_tmp"
	if [[ "$EUID" -eq 0 ]]; then
		chown root:root "$build_tmp"
	fi
	if ! awk '
		{
			line = $0
			sub(/\r$/, "", line)
			if (line ~ /^[[:space:]]*(export[[:space:]]+)?TURNSTILE_(ENABLED|SECRET_KEY)[[:space:]]*=/) {
				next
			}
			print
		}
	' "$src_build_env" > "$build_tmp"; then
		rm -f "$build_tmp" >/dev/null 2>&1 || true
		return 1
	fi
	if ! mv -f "$build_tmp" "$src_build_env"; then
		rm -f "$build_tmp" >/dev/null 2>&1 || true
		return 1
	fi
	return 0
}

compute_public_env_sha256() {
	local env_file="$1"
	local public_lines
	public_lines="$(
		awk '
			{
				sub(/\r$/, "")
				if ($0 ~ /^[[:space:]]*(export[[:space:]]+)?PUBLIC_[A-Za-z0-9_]+[[:space:]]*=/) {
					print
				}
			}
		' "$env_file"
	)"
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s\n' "$public_lines" | sha256sum | awk '{print $1}'
	else
		printf '%s\n' "$public_lines" | shasum -a 256 | awk '{print $1}'
	fi
}

sync_3fp_microsite_config() {
	if ! grep -Eq "^[[:space:]]*(export[[:space:]]+)?SUPABASE_SERVICE_ROLE_KEY[[:space:]]*[:=][[:space:]]*(\"[^\"]*[^\"[:space:]][^\"]*\"|'[^']*[^'[:space:]][^']*'|[^[:space:]#\"']+)" "$production_env_file"; then
		return 0
	fi
	if [[ ! -f "$repository_path/scripts/publish-3fp-site.mjs" ]]; then
		return 0
	fi
	{
		cat "$build_env_file"
		printf '\n'
		cat "$production_env_file"
	} | docker run --rm -i \
		--network supabase_default \
		-v "$repository_path/scripts:/app/scripts:ro" \
		-v "$repository_path/src:/app/src:ro" \
		--entrypoint node \
		"$image_name" \
		-- /app/scripts/publish-3fp-site.mjs --env-file - --allow-missing-group
}

wait_for_container_health() {
	local container_target="$1"
	local healthy=false
	local health=''
	local attempt
	for ((attempt = 1; attempt <= health_max_attempts; attempt++)); do
		health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_target" 2>/dev/null || true)"
		if [[ "$health" == 'healthy' ]]; then
			healthy=true
			break
		fi
		if [[ "$health" == 'unhealthy' || "$health" == 'exited' || "$health" == 'dead' ]]; then
			break
		fi
		if ((attempt < health_max_attempts)); then
			sleep 2 >/dev/null 2>&1 9>&- &
			health_sleep_pid=$!
			wait "$health_sleep_pid" || true
			health_sleep_pid=''
		fi
	done
	[[ "$healthy" == 'true' ]]
}

verify_health() {
	local dump_headers_file="${1:-}"
	if ! wait_for_container_health 3fp-web; then
		return 1
	fi

	local local_healthy=false
	local attempt
	for ((attempt = 1; attempt <= local_health_attempts; attempt++)); do
		if docker exec 3fp-web node -e 'fetch("http://127.0.0.1:3000/api/health", { signal: AbortSignal.timeout(10000) }).then(async (response) => { if (response.status !== 200) { process.exitCode = 1; return; } const data = await response.json(); if (!data || data.ok !== true) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });'; then
			local_healthy=true
			break
		fi
		if ((attempt < local_health_attempts)); then
			printf 'Local health check attempt %d/%d failed; retrying in %ss.\n' \
				"$attempt" "$local_health_attempts" "$local_health_delay_seconds" >&2 || true
			sleep "$local_health_delay_seconds" >/dev/null 2>&1 9>&- &
			health_sleep_pid=$!
			wait "$health_sleep_pid" || true
			health_sleep_pid=''
		fi
	done
	if [[ "$local_healthy" != 'true' ]]; then
		return 1
	fi

	local -a curl_args=(
		--fail
		--silent
		--show-error
		--max-time 15
		--output /dev/null
	)
	if [[ -n "$dump_headers_file" ]]; then
		curl_args+=(--dump-header "$dump_headers_file")
	fi
	local public_healthy=false
	for ((attempt = 1; attempt <= public_health_attempts; attempt++)); do
		if [[ -n "$dump_headers_file" ]]; then
			: > "$dump_headers_file"
		fi
		if curl "${curl_args[@]}" "$public_health_url"; then
			public_healthy=true
			break
		fi
		if ((attempt < public_health_attempts)); then
			printf 'Public health check attempt %d/%d failed; retrying in %ss.\n' \
				"$attempt" "$public_health_attempts" "$public_health_delay_seconds" >&2 || true
			sleep "$public_health_delay_seconds" >/dev/null 2>&1 9>&- &
			health_sleep_pid=$!
			wait "$health_sleep_pid" || true
			health_sleep_pid=''
		fi
	done
	if [[ "$public_healthy" != 'true' ]]; then
		return 1
	fi
	return 0
}

verify_container_release() {
	local container_target="${1:-3fp-web}"
	if [[ ! -f "$compose_directory/verify-host-headers.sh" || ! -f "$compose_directory/verify-farin-ingress.sh" ]]; then
		printf 'Farin verification scripts are missing from %s.\n' "$compose_directory" >&2
		return 1
	fi

	local container_ip=''
	container_ip="$(docker inspect --format '{{with index .NetworkSettings.Networks "supabase_default"}}{{.IPAddress}}{{end}}' "$container_target" 2>/dev/null || true)"
	if [[ -z "$container_ip" ]]; then
		printf 'Failed to resolve %s IP address on supabase_default.\n' "$container_target" >&2
		return 1
	fi

	local container_connect_url=''
	if [[ "$container_ip" == *:* ]]; then
		container_connect_url="http://[${container_ip}]:3000"
	else
		container_connect_url="http://${container_ip}:3000"
	fi

	if ! bash "$compose_directory/verify-host-headers.sh" \
		--connect-url "$container_connect_url" \
		--hosts '3fp.org,www.3fp.org' \
		--forwarded-proto https >&2; then
		return 1
	fi

	if ! bash "$compose_directory/verify-farin-ingress.sh" \
		--connect-url "$container_connect_url" \
		--hosts '3fp.org,www.3fp.org' \
		--forwarded-proto https \
		--check-container "$container_target" \
		--skip-header-matrix >&2; then
		return 1
	fi

	return 0
}

run_public_verification_with_retries() {
	local label="$1"
	shift
	local attempt
	for ((attempt = 1; attempt <= public_verify_attempts; attempt++)); do
		if "$@" >&2; then
			return 0
		fi
		if ((attempt < public_verify_attempts)); then
			printf '%s attempt %d/%d failed; retrying in %ss.\n' \
				"$label" "$attempt" "$public_verify_attempts" "$public_verify_delay_seconds" >&2 || true
			sleep "$public_verify_delay_seconds" >/dev/null 2>&1 9>&- &
			health_sleep_pid=$!
			wait "$health_sleep_pid" || true
			health_sleep_pid=''
		fi
	done
	printf '%s failed after %d attempts. Leaving 3fp-web running without rollback or advancing last-successful-commit; inspect Caddy (/root/wazi2/ops/caddy-config/Caddyfile) and Cloudflare edge routing.\n' \
		"$label" "$public_verify_attempts" >&2 || true
	return 1
}

verify_public_release() {
	if ! run_public_verification_with_retries 'Public host header verification' \
		bash "$compose_directory/verify-host-headers.sh" https://3fp.org https://www.3fp.org; then
		return 1
	fi

	if ! run_public_verification_with_retries 'Public Farin ingress verification' \
		bash "$compose_directory/verify-farin-ingress.sh" https://3fp.org https://www.3fp.org --origin-ip "$public_origin_ip" --skip-header-matrix; then
		return 1
	fi

	return 0
}

rollback() {
	local reason="${1:-Deployment health check failed}"
	local exit_code="${2:-1}"
	if ((exit_code == 0)); then
		exit_code=1
	fi
	rollback_in_progress=true
	trap - EXIT HUP INT TERM ERR
	trap '' PIPE HUP INT TERM
	set +e +o pipefail

	stop_health_sleep
	cleanup_health_headers
	cleanup_manifest_file
	cleanup_candidate_container
	docker image rm "$candidate_image_name" >/dev/null 2>&1 || true
	exec </dev/null
	local intro_message="${reason}; restoring the previous image."
	if [[ -z "$previous_image" ]]; then
		intro_message="${reason}; no previous image is available, removing unverified 3fp-web container."
	fi
	if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf '%s\n' "$intro_message" >&3); then
		exec 2>/dev/null
	fi
	if ! (exec 3>&1; printf '\n' >&3) 2>/dev/null; then
		exec >/dev/null
	fi

	local failed_image="$built_image"
	if [[ -z "$failed_image" ]]; then
		failed_image="$(docker image inspect --format '{{.Id}}' "$image_name" 2>/dev/null || true)"
	fi

	local state_restored=true
	if ! restore_previous_state; then
		state_restored=false
	fi

	local checkout_restored=true
	if [[ -n "$previous_commit" ]]; then
		if restore_previous_checkout; then
			printf 'Restored deployment checkout to %s.\n' "$previous_commit" >&2
		else
			checkout_restored=false
		fi
	fi

	if [[ -z "$previous_image" ]]; then
		docker rm -f 3fp-web >/dev/null 2>&1 || true
		restore_prior_rollback_tag
		if [[ -n "$failed_image" && "$failed_image" != "$prior_rollback_image" ]]; then
			docker image rm "$failed_image" || true
		fi
		prune_docker_artifacts
		exit "$exit_code"
	fi

	if ! docker image tag "$previous_image" "$image_name" 2>/dev/null; then
		if [[ "$rollback_tag_pinned" == 'true' ]] && docker image tag "$rollback_image_name" "$image_name"; then
			:
		else
			printf 'Rollback failed: could not retag previous image %s.\n' "$previous_image" >&2
			exit "$exit_code"
		fi
	fi
	if ! "${compose[@]}" up -d --no-deps web; then
		printf 'Rollback failed: docker compose could not recreate 3fp-web.\n' >&2
		restore_prior_rollback_tag
		if [[ -n "$failed_image" && "$failed_image" != "$previous_image" && "$failed_image" != "$prior_rollback_image" ]]; then
			docker image rm "$failed_image" || true
		fi
		prune_docker_artifacts
		exit "$exit_code"
	fi

	restore_prior_rollback_tag
	if [[ -n "$failed_image" && "$failed_image" != "$previous_image" && "$failed_image" != "$prior_rollback_image" ]]; then
		docker image rm "$failed_image" || true
	fi
	prune_docker_artifacts

	if verify_health; then
		if [[ "$checkout_restored" == 'true' && "$state_restored" == 'true' ]]; then
			printf 'Rollback succeeded; restored container passed health verification.\n' >&2
		elif [[ "$checkout_restored" != 'true' && "$state_restored" != 'true' ]]; then
			printf 'Restored container passed health verification, but checkout and state restore failed.\n' >&2
		elif [[ "$checkout_restored" != 'true' ]]; then
			printf 'Restored container passed health verification, but checkout restore failed.\n' >&2
		else
			printf 'Restored container passed health verification, but state restore failed.\n' >&2
		fi
	else
		printf 'Rollback health verification failed; manual intervention is required.\n' >&2
	fi
	exit "$exit_code"
}

on_exit() {
	local exit_code=$?
	trap - EXIT HUP INT TERM ERR
	trap '' PIPE HUP INT TERM
	set +e +o pipefail

	stop_health_sleep
	cleanup_health_headers
	cleanup_manifest_file
	if [[ "$deploy_succeeded" == 'true' ]]; then
		exit "$exit_code"
	fi
	if [[ "$cutover_started" == 'true' && "$rollback_in_progress" != 'true' ]]; then
		rollback 'Deployment aborted unexpectedly during cutover' "${exit_code:-1}"
	fi
	cleanup_candidate_container
	if [[ "$checkout_modified" == 'true' ]]; then
		exec </dev/null
		if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf 'Deployment exited before cutover; reverting checkout.\n' >&3); then
			exec 2>/dev/null
		fi
		if ! (exec 3>&1; printf '\n' >&3) 2>/dev/null; then
			exec >/dev/null
		fi
		restore_previous_checkout || true
	fi
	cleanup_pre_cutover_build
	exit "$exit_code"
}

on_signal() {
	local signal_name="$1"
	local exit_code="$2"
	trap - EXIT HUP INT TERM ERR
	trap '' PIPE HUP INT TERM
	set +e +o pipefail

	stop_health_sleep
	cleanup_health_headers
	cleanup_manifest_file
	if [[ "$deploy_succeeded" == 'true' ]]; then
		exit 0
	fi
	if [[ "$cutover_started" == 'true' ]]; then
		rollback "Deployment interrupted by SIG${signal_name}" "$exit_code"
	fi
	cleanup_candidate_container
	if [[ "$checkout_modified" == 'true' ]]; then
		exec </dev/null
		if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf 'Deployment interrupted by SIG%s before cutover; reverting checkout.\n' "$signal_name" >&3); then
			exec 2>/dev/null
		fi
		if ! (exec 3>&1; printf '\n' >&3) 2>/dev/null; then
			exec >/dev/null
		fi
		restore_previous_checkout || true
	fi
	cleanup_pre_cutover_build
	exit "$exit_code"
}

trap 'on_exit' EXIT
trap ':' PIPE
trap 'on_signal HUP 129' HUP
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM

run_gatekeeper() {
	local deploy_ref=''
	local expected_commit=''
	local expected_manifest_sha256=''
	local manifest_bundle=''
	local bundle_read=false
	local fetched_commit=''
	IFS= read -r deploy_ref || true
	IFS= read -r expected_commit || true
	IFS= read -r expected_manifest_sha256 || true
	if LC_ALL=C IFS= read -r -n "$((manifest_bundle_limit + 1))" manifest_bundle; then
		bundle_read=true
	fi
	exec </dev/null
	validate_deploy_inputs "$deploy_ref" "$expected_commit" "$expected_manifest_sha256"
	if [[ "$bundle_read" != 'true' || -z "$manifest_bundle" || ${#manifest_bundle} -gt $manifest_bundle_limit ]]; then
		printf 'Rejected deployment attestation bundle.\n' >&2
		exit 2
	fi

	acquire_deploy_lock

	if [[ ! -d "$repository_path/.git" ]]; then
		if [[ -e "$repository_path" ]] && [[ -n "$(find "$repository_path" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
			printf 'Deployment checkout path exists and is not empty.\n' >&2
			exit 1
		fi
		git clone --quiet --no-checkout --no-tags "$repository_url" "$repository_path"
	fi

	git -C "$repository_path" remote set-url origin "$repository_url"
	git -C "$repository_path" fetch --quiet --force --prune --no-tags origin refs/heads/main
	fetched_commit="$(git -C "$repository_path" rev-parse --verify 'FETCH_HEAD^{commit}')"
	if ! git -C "$repository_path" rev-parse --verify --quiet "${expected_commit}^{commit}" >/dev/null ||
		! git -C "$repository_path" merge-base --is-ancestor "$expected_commit" "$fetched_commit"; then
		printf 'Commit %s is not an ancestor of %s.\n' "$expected_commit" "$deploy_ref" >&2
		exit 1
	fi

	if [[ -f "$state_file" ]]; then
		previous_commit="$(cat "$state_file")"
		if [[ ! "$previous_commit" =~ ^[a-f0-9]{40}$ ]]; then
			printf 'Stored deployment commit is invalid; refusing automatic deploy.\n' >&2
			exit 1
		fi
		had_previous_state_file=true
		if ! git -C "$repository_path" rev-parse --verify --quiet "${previous_commit}^{commit}" >/dev/null ||
			! git -C "$repository_path" merge-base --is-ancestor "$previous_commit" "$fetched_commit"; then
			printf 'New deployment is not a fast-forward from the last successful version.\n' >&2
			exit 1
		fi
		if [[ "$previous_commit" == "$expected_commit" ]]; then
			printf 'Commit %s is already deployed.\n' "$expected_commit"
			exit 0
		fi
		if git -C "$repository_path" merge-base --is-ancestor "$expected_commit" "$previous_commit"; then
			printf 'Skipping commit %s; newer commit %s is already deployed.\n' "$expected_commit" "$previous_commit"
			exit 0
		fi
		if ! git -C "$repository_path" merge-base --is-ancestor "$previous_commit" "$expected_commit"; then
			printf 'New deployment is not a fast-forward from the last successful version.\n' >&2
			exit 1
		fi
	fi

	verify_release_manifest_attestation "$expected_commit" "$expected_manifest_sha256" "$manifest_bundle"
	verify_gatekeeper_is_current "$expected_commit"

	target_commit="$expected_commit"
	checkout_modified=true
	git -C "$repository_path" checkout --detach --force "$target_commit" >/dev/null
	git -C "$repository_path" clean -fdx >/dev/null
	if [[ -n "$(git -C "$repository_path" status --porcelain --untracked-files=all)" ]]; then
		printf 'Deployment checkout is not clean after checkout.\n' >&2
		exit 1
	fi
	if [[ ! -f "$repository_path/ops/farin/deploy-release.sh" ]]; then
		printf 'Checked-out deployment script is missing.\n' >&2
		exit 1
	fi

	exec /usr/bin/bash "$repository_path/ops/farin/deploy-release.sh" --post-checkout "$deploy_ref" "$target_commit" "$expected_manifest_sha256"
}

run_post_checkout() {
	local deploy_ref="$1"
	target_commit="$2"
	local manifest_sha256="${3:-}"
	exec </dev/null
	if [[ -n "$manifest_sha256" ]]; then
		validate_deploy_inputs "$deploy_ref" "$target_commit" "$manifest_sha256"
	else
		validate_deploy_ref_and_commit "$deploy_ref" "$target_commit"
		manifest_sha256='unknown'
	fi

	if ! { true >&9; } 2>/dev/null; then
		acquire_deploy_lock
	fi

	if [[ -f "$state_file" ]]; then
		previous_commit="$(cat "$state_file")"
		if [[ ! "$previous_commit" =~ ^[a-f0-9]{40}$ ]]; then
			printf 'Stored deployment commit is invalid; refusing automatic deploy.\n' >&2
			exit 1
		fi
		had_previous_state_file=true
		if [[ "$previous_commit" != "$target_commit" ]]; then
			checkout_modified=true
		fi
	fi

	if [[ ! -d "$repository_path/.git" ]] ||
		[[ "$(git -C "$repository_path" rev-parse --verify HEAD)" != "$target_commit" ]]; then
		checkout_modified=false
		printf 'Checked-out repository HEAD does not match target commit.\n' >&2
		exit 1
	fi
	if [[ ! -f "$compose_file" || ! -r "$build_env_file" || ! -r "$production_env_file" ]]; then
		printf 'Farin deployment files or environment files are missing.\n' >&2
		exit 1
	fi

	migrate_turnstile_env_to_production "$build_env_file" "$production_env_file"

	local running_image=''
	local running_revision=''
	running_image="$(docker inspect --format '{{.Image}}' 3fp-web 2>/dev/null || true)"
	prior_rollback_image="$(docker image inspect --format '{{.Id}}' "$rollback_image_name" 2>/dev/null || true)"
	if [[ -n "$running_image" ]]; then
		running_revision="$(docker inspect --format '{{if .Config.Labels}}{{index .Config.Labels "org.opencontainers.image.revision"}}{{end}}' 3fp-web 2>/dev/null || true)"
		if [[ -n "$previous_commit" && -n "$running_revision" && "$running_revision" != 'unknown' && "$running_revision" != '<no value>' && "$running_revision" != "$previous_commit" ]]; then
			previous_image="$prior_rollback_image"
		else
			previous_image="$running_image"
		fi
	else
		previous_image="$prior_rollback_image"
	fi
	if [[ -n "$previous_image" && "$previous_image" != "$prior_rollback_image" ]]; then
		docker image tag "$previous_image" "$rollback_image_name"
		rollback_tag_pinned=true
	fi

	local build_created public_env_sha256
	build_created="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
	public_env_sha256="$(compute_public_env_sha256 "$build_env_file")"
	build_started=true
	PUBLIC_ENV_SHA256="$public_env_sha256" GIT_COMMIT="$target_commit" BUILD_CREATED="$build_created" MANIFEST_SHA256="$manifest_sha256" "${compose[@]}" --profile candidate build "$candidate_service_name"
	built_image="$(docker image inspect --format '{{.Id}}' "$candidate_image_name" 2>/dev/null || true)"

	candidate_started=true
	if ! "${compose[@]}" --profile candidate up -d --no-deps --force-recreate "$candidate_service_name"; then
		printf 'Candidate container startup failed; aborting before cutover.\n' >&2
		exit 1
	fi
	candidate_container_id="$("${compose[@]}" --profile candidate ps -q "$candidate_service_name" 2>/dev/null | head -n 1 || true)"
	if [[ -z "$candidate_container_id" ]]; then
		printf 'Failed to resolve web-candidate container ID; aborting before cutover.\n' >&2
		exit 1
	fi

	if ! wait_for_container_health "$candidate_container_id"; then
		printf 'Candidate container health check failed; aborting before cutover.\n' >&2
		exit 1
	fi

	if ! verify_container_release "$candidate_container_id"; then
		printf 'Candidate route and ingress verification failed; aborting before cutover.\n' >&2
		exit 1
	fi

	cleanup_candidate_container
	docker image tag "$candidate_image_name" "$image_name"
	docker image rm "$candidate_image_name" >/dev/null 2>&1 || true

	cutover_started=true
	if ! "${compose[@]}" up -d --no-deps web; then
		rollback 'Container cutover failed' 1
	fi

	health_headers="$(mktemp)"
	if ! verify_health "$health_headers"; then
		rollback 'Deployment health check failed' 1
	fi

	local permissions_policy_count
	permissions_policy_count="$(grep -Eic '^permissions-policy[[:space:]]*:' "$health_headers" || true)"
	cleanup_health_headers
	if ((permissions_policy_count > 1)); then
		cutover_started=false
		checkout_modified=false
		build_started=false
		rollback_tag_pinned=false
		printf 'Duplicate permissions-policy headers detected on https://3fp.org/api/health; remove "import security_headers" from the 3fp.org, www.3fp.org block in /root/wazi2/ops/caddy-config/Caddyfile (see ops/farin/Caddyfile.fragment) and reload Caddy. Leaving 3fp-web running without rollback.\n' >&2 || true
		exit 1
	fi

	if ! sync_3fp_microsite_config; then
		rollback 'Failed to sync 3-feet-please site config' 1
	fi

	if ! verify_public_release; then
		cutover_started=false
		checkout_modified=false
		build_started=false
		rollback_tag_pinned=false
		exit 1
	fi

	if ! commit_deployment_state; then
		rollback 'Failed to record deployed commit state' 1
	fi
	if [[ -n "$prior_rollback_image" && "$prior_rollback_image" != "$previous_image" && "$prior_rollback_image" != "$built_image" ]]; then
		docker image rm "$prior_rollback_image" || true
	fi
	prune_docker_artifacts
	printf 'Deployed %s at %s.\n' "$deploy_ref" "$target_commit" 2>/dev/null || true
}

if [[ $# -eq 0 ]]; then
	run_gatekeeper
elif [[ ($# -eq 3 || $# -eq 4) && "$1" == '--post-checkout' && "${BASH_SOURCE[0]}" != '/usr/local/sbin/deploy-3fp-release' ]]; then
	{
		run_post_checkout "$2" "$3" "${4:-}"
		exit 0
	}
else
	printf 'Usage: deploy-3fp-release (reads deploy ref, commit, manifest sha256, and attestation bundle from stdin)\n' >&2
	exit 2
fi
