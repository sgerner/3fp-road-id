#!/usr/bin/env bash
set -Eeuo pipefail

repository_url='https://github.com/sgerner/3fp-road-id.git'
repository_path='/opt/3fp-farin-release'
state_directory='/var/lib/3fp-farin-release-deploy'
lock_file='/run/lock/3fp-farin-release-deploy.lock'
build_env_file='/etc/3fp/build.env'
production_env_file='/etc/3fp/production.env'
public_health_url='https://3fp.org/api/health'
health_max_attempts=90
health_poll_seconds=2
if [[ "$EUID" -ne 0 ]]; then
	repository_url="${FARIN_DEPLOY_REPO_URL:-$repository_url}"
	repository_path="${FARIN_DEPLOY_REPO_PATH:-$repository_path}"
	state_directory="${FARIN_DEPLOY_STATE_DIR:-$state_directory}"
	lock_file="${FARIN_DEPLOY_LOCK_FILE:-$lock_file}"
	build_env_file="${FARIN_DEPLOY_BUILD_ENV_FILE:-$build_env_file}"
	production_env_file="${FARIN_DEPLOY_PRODUCTION_ENV_FILE:-$production_env_file}"
	public_health_url="${FARIN_DEPLOY_PUBLIC_HEALTH_URL:-$public_health_url}"
	health_max_attempts="${FARIN_DEPLOY_HEALTH_ATTEMPTS:-$health_max_attempts}"
	health_poll_seconds="${FARIN_DEPLOY_HEALTH_POLL_SECONDS:-$health_poll_seconds}"
fi
readonly repository_url
readonly repository_path
readonly compose_directory="$repository_path/ops/farin"
readonly compose_file="$compose_directory/compose.yaml"
readonly state_directory
readonly state_file="$state_directory/last-successful-commit"
readonly lock_file
readonly build_env_file
readonly production_env_file
readonly public_health_url
readonly health_max_attempts
readonly health_poll_seconds
readonly image_name='3fp-road-id:farin'
readonly rollback_image_name='3fp-road-id:farin-rollback'

if [[ ! "$health_max_attempts" =~ ^[1-9][0-9]*$ ]] || [[ ! "$health_poll_seconds" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
	printf 'Invalid deployment health poll configuration.\n' >&2
	exit 2
fi

previous_commit=''
previous_image=''
had_previous_state_file=false
state_tmp=''
checkout_modified=false
rollback_tag_pinned=false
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

stop_health_sleep() {
	if [[ -n "$health_sleep_pid" ]]; then
		kill "$health_sleep_pid" 2>/dev/null || true
		wait "$health_sleep_pid" 2>/dev/null || true
		health_sleep_pid=''
	fi
}

cleanup_rollback_tag() {
	if [[ "$rollback_tag_pinned" == 'true' ]]; then
		docker image rm "$rollback_image_name" >/dev/null 2>&1 || true
		rollback_tag_pinned=false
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
	mv -f "$state_tmp" "$state_file" || return 1
	state_tmp=''
	deploy_succeeded=true
	return 0
}

verify_health() {
	local healthy=false
	local health=''
	local attempt
	for ((attempt = 1; attempt <= health_max_attempts; attempt++)); do
		health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 3fp-web 2>/dev/null || true)"
		if [[ "$health" == 'healthy' ]]; then
			healthy=true
			break
		fi
		if [[ "$health" == 'unhealthy' || "$health" == 'exited' || "$health" == 'dead' ]]; then
			break
		fi
		if ((attempt < health_max_attempts)); then
			sleep "$health_poll_seconds" >/dev/null 2>&1 9>&- &
			health_sleep_pid=$!
			wait "$health_sleep_pid" || true
			health_sleep_pid=''
		fi
	done
	if [[ "$healthy" != 'true' ]]; then
		return 1
	fi

	if ! docker exec 3fp-web node -e 'fetch("http://127.0.0.1:3000/api/health", { signal: AbortSignal.timeout(10000) }).then((response) => { if (!response.ok) process.exitCode = 1; return response.body?.cancel(); }).catch(() => { process.exitCode = 1; });'; then
		return 1
	fi
	if ! curl --fail --silent --show-error --max-time 20 --output /dev/null "$public_health_url"; then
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
	exec </dev/null
	if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf '%s; restoring previous release.\n' "$reason" >&3); then
		exec 2>/dev/null
	fi
	if ! (exec 3>&1; printf '\n' >&3) 2>/dev/null; then
		exec >/dev/null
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
		printf 'No previous image is available; removing unverified 3fp-web container.\n' >&2
		docker rm -f 3fp-web >/dev/null 2>&1 || true
		cleanup_rollback_tag
		exit 1
	fi

	local restore_source="$previous_image"
	if [[ "$rollback_tag_pinned" == 'true' ]]; then
		restore_source="$rollback_image_name"
	fi
	printf 'Restoring previous image %s.\n' "$previous_image" >&2
	if ! docker image tag "$restore_source" "$image_name"; then
		printf 'Rollback failed: could not retag previous image %s.\n' "$previous_image" >&2
		cleanup_rollback_tag
		exit "$exit_code"
	fi
	if ! "${compose[@]}" up -d --no-deps web; then
		printf 'Rollback failed: docker compose could not recreate 3fp-web.\n' >&2
		cleanup_rollback_tag
		exit "$exit_code"
	fi
	cleanup_rollback_tag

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
	if [[ "$deploy_succeeded" == 'true' ]]; then
		cleanup_rollback_tag
		exit "$exit_code"
	fi
	if [[ "$cutover_started" == 'true' && "$rollback_in_progress" != 'true' ]]; then
		rollback 'Deployment aborted unexpectedly during cutover' "${exit_code:-1}"
	fi
	if [[ "$checkout_modified" == 'true' ]]; then
		exec </dev/null
		if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf 'Deployment exited before cutover; reverting checkout.\n' >&3); then
			exec 2>/dev/null
		fi
		restore_previous_checkout || true
	fi
	cleanup_rollback_tag
	exit "$exit_code"
}

on_signal() {
	local signal_name="$1"
	local exit_code="$2"
	trap - EXIT HUP INT TERM ERR
	trap '' PIPE HUP INT TERM
	set +e +o pipefail

	stop_health_sleep
	if [[ "$deploy_succeeded" == 'true' ]]; then
		cleanup_rollback_tag
		exit 0
	fi
	if [[ "$cutover_started" == 'true' ]]; then
		rollback "Deployment interrupted by SIG${signal_name}" "$exit_code"
	fi
	if [[ "$checkout_modified" == 'true' ]]; then
		exec </dev/null
		if [[ ! -e /dev/fd/2 ]] || ! (exec 3>&2 2>/dev/null; printf 'Deployment interrupted by SIG%s before cutover; reverting checkout.\n' "$signal_name" >&3); then
			exec 2>/dev/null
		fi
		restore_previous_checkout || true
	fi
	cleanup_rollback_tag
	exit "$exit_code"
}

trap 'on_exit' EXIT
trap ':' PIPE
trap 'on_signal HUP 129' HUP
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM

deploy_ref=''
expected_commit=''
IFS= read -r deploy_ref || true
IFS= read -r expected_commit || true
exec </dev/null
case "$deploy_ref" in
	refs/heads/main) ;;
	refs/tags/*) ;;
	*)
		printf 'Rejected deployment ref.\n' >&2
		exit 2
		;;
esac
git check-ref-format "$deploy_ref" >/dev/null
if [[ ! "$expected_commit" =~ ^[a-f0-9]{40}$ ]]; then
	printf 'Rejected deployment commit.\n' >&2
	exit 2
fi

exec 9>"$lock_file"
if ! flock -n 9; then
	printf 'A Farin 3fp deployment is already running.\n' >&2
	exit 1
fi

if [[ ! -d "$repository_path/.git" ]]; then
	if [[ -e "$repository_path" ]] && [[ -n "$(find "$repository_path" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
		printf 'Deployment checkout path exists and is not empty.\n' >&2
		exit 1
	fi
	git clone --quiet --no-checkout "$repository_url" "$repository_path"
fi

git -C "$repository_path" remote set-url origin "$repository_url"
git -C "$repository_path" fetch --quiet --force --prune --tags origin "$deploy_ref"
target_commit="$(git -C "$repository_path" rev-parse --verify 'FETCH_HEAD^{commit}')"
if [[ "$target_commit" != "$expected_commit" ]]; then
	printf 'Fetched ref does not match the commit that passed CI.\n' >&2
	exit 1
fi
if [[ -f "$state_file" ]]; then
	previous_commit="$(cat "$state_file")"
	if [[ ! "$previous_commit" =~ ^[a-f0-9]{40}$ ]]; then
		printf 'Stored deployment commit is invalid; refusing automatic deploy.\n' >&2
		exit 1
	fi
	had_previous_state_file=true
	if [[ "$previous_commit" != "$target_commit" ]] &&
		! git -C "$repository_path" merge-base --is-ancestor "$previous_commit" "$target_commit"; then
		printf 'New deployment is not a fast-forward from the last successful version.\n' >&2
		exit 1
	fi
fi
if [[ "$previous_commit" == "$target_commit" ]]; then
	printf 'Commit %s is already deployed.\n' "$target_commit"
	exit 0
fi

checkout_modified=true
git -C "$repository_path" checkout --detach --force "$target_commit" >/dev/null
git -C "$repository_path" clean -fdx >/dev/null
if [[ -n "$(git -C "$repository_path" status --porcelain --untracked-files=all)" ]]; then
	printf 'Deployment checkout is not clean after checkout.\n' >&2
	exit 1
fi
if [[ ! -f "$compose_file" || ! -r "$build_env_file" || ! -r "$production_env_file" ]]; then
	printf 'Farin deployment files or environment files are missing.\n' >&2
	exit 1
fi

previous_image="$(docker inspect --format '{{.Image}}' 3fp-web 2>/dev/null || true)"
if [[ -n "$previous_image" ]]; then
	docker image tag "$previous_image" "$rollback_image_name"
	rollback_tag_pinned=true
fi

"${compose[@]}" build web
cutover_started=true
if ! "${compose[@]}" up -d --no-deps web; then
	rollback 'Container cutover failed' 1
fi

if ! verify_health; then
	rollback 'Deployment health check failed' 1
fi

trap '' PIPE HUP INT TERM
if ! commit_deployment_state; then
	rollback 'Failed to record deployed commit state' 1
fi
cleanup_rollback_tag
if (exec 3>&1; printf 'Deployed %s at %s.\n' "$deploy_ref" "$target_commit" >&3) 2>/dev/null; then
	:
fi
