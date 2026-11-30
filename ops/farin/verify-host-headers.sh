#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
	cat >&2 <<'EOF'
Usage:
  verify-host-headers.sh [https://3fp.org https://www.3fp.org]
  verify-host-headers.sh --connect-url http://127.0.0.1:3000 [--hosts 3fp.org,www.3fp.org] [--forwarded-proto https]

Verifies across every target host (defaulting to both https://3fp.org and https://www.3fp.org) that:
  1. Widget-frame paths (/ride/widget/frame, /ride/widget/frame?c=eyJ0aCI6ImRhcmsifQ, /ride/widget/frame/subpath-check)
     omit X-Frame-Options and emit Content-Security-Policy: frame-ancestors *.
  2. Ordinary, sibling, and redirect routes (/api/health, /, /ride/widget, /ride/widget/framework, /3feetpls)
     retain X-Frame-Options: SAMEORIGIN and Content-Security-Policy: frame-ancestors 'self'.
  3. Shared security headers (Permissions-Policy, X-Content-Type-Options, Referrer-Policy,
     and Strict-Transport-Security over HTTPS) are emitted once without Caddy proxy duplication.
EOF
	exit 2
}

connect_url=''
hosts_csv='3fp.org,www.3fp.org'
forwarded_proto='https'
declare -a target_urls=()

while [[ $# -gt 0 ]]; do
	case "$1" in
		--connect-url)
			[[ $# -ge 2 ]] || usage
			connect_url="${2%/}"
			shift 2
			;;
		--hosts)
			[[ $# -ge 2 ]] || usage
			hosts_csv="$2"
			shift 2
			;;
		--forwarded-proto)
			[[ $# -ge 2 ]] || usage
			forwarded_proto="$2"
			shift 2
			;;
		-h | --help)
			usage
			;;
		-*)
			usage
			;;
		*)
			target_urls+=("${1%/}")
			shift
			;;
	esac
done

fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}

header_count() {
	local file="$1"
	local header_name="$2"
	grep -Eic "^${header_name}[[:space:]]*:" "$file" || true
}

header_value() {
	local file="$1"
	local header_name="$2"
	awk -v target="$(printf '%s' "$header_name" | tr '[:upper:]' '[:lower:]')" '
		{
			line = $0
			sub(/\r$/, "", line)
			colon = index(line, ":")
			if (colon > 0) {
				name = tolower(substr(line, 1, colon - 1))
				gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
				if (name == target) {
					val = substr(line, colon + 1)
					gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
					print val
				}
			}
		}
	' "$file"
}

http_status() {
	local file="$1"
	awk '
		/^HTTP\// {
			code = $2
		}
		END {
			print code
		}
	' "$file"
}

headers_tmp="$(mktemp)"
cleanup() {
	rm -f -- "$headers_tmp"
}
trap cleanup EXIT

fetch_headers() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	: > "$headers_tmp"

	local -a curl_args=(
		--silent
		--show-error
		--max-time 15
		--dump-header "$headers_tmp"
		--output /dev/null
	)
	if [[ "$use_host_override" == 'true' ]]; then
		curl_args+=(
			--header "Host: ${host_label}"
			--header "X-Forwarded-Host: ${host_label}"
		)
		if [[ -n "$forwarded_proto" ]]; then
			curl_args+=(--header "X-Forwarded-Proto: ${forwarded_proto}")
		fi
	fi

	if ! curl "${curl_args[@]}" "${base_url}${route_path}"; then
		fail "${host_label}${route_path}: curl request failed against ${base_url}${route_path}"
	fi

	local status_code
	status_code="$(http_status "$headers_tmp")"
	if [[ -z "$status_code" ]]; then
		fail "${host_label}${route_path}: missing HTTP status line"
	fi
}

assert_shared_headers() {
	local label="$1"
	local expect_hsts="$2"

	local pp_count xcto_count rp_count hsts_count
	pp_count="$(header_count "$headers_tmp" 'permissions-policy')"
	xcto_count="$(header_count "$headers_tmp" 'x-content-type-options')"
	rp_count="$(header_count "$headers_tmp" 'referrer-policy')"
	hsts_count="$(header_count "$headers_tmp" 'strict-transport-security')"

	[[ "$pp_count" -eq 1 ]] ||
		fail "${label}: expected exactly 1 permissions-policy header (no Caddy security_headers duplication), got ${pp_count}"
	[[ "$xcto_count" -eq 1 ]] ||
		fail "${label}: expected exactly 1 x-content-type-options header (no Caddy security_headers duplication), got ${xcto_count}"
	[[ "$(header_value "$headers_tmp" 'x-content-type-options' | tr '[:upper:]' '[:lower:]')" == 'nosniff' ]] ||
		fail "${label}: expected x-content-type-options: nosniff"
	[[ "$rp_count" -eq 1 ]] ||
		fail "${label}: expected exactly 1 referrer-policy header (no Caddy security_headers duplication), got ${rp_count}"

	if [[ "$expect_hsts" == 'true' ]]; then
		[[ "$hsts_count" -eq 1 ]] ||
			fail "${label}: expected exactly 1 strict-transport-security header (no Caddy security_headers duplication), got ${hsts_count}"
		[[ "$(header_value "$headers_tmp" 'strict-transport-security')" == *'max-age=31536000'* ]] ||
			fail "${label}: expected strict-transport-security to include max-age=31536000"
	fi
}

verify_widget_frame_route() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	local expect_hsts="$5"
	local require_200="$6"
	local label="${host_label}${route_path}"

	fetch_headers "$host_label" "$base_url" "$route_path" "$use_host_override"

	local status_code
	status_code="$(http_status "$headers_tmp")"
	if [[ "$require_200" == 'true' && "$status_code" != '200' ]]; then
		fail "${label}: expected HTTP 200, got ${status_code}"
	fi

	assert_shared_headers "$label" "$expect_hsts"

	local xfo_count csp_count csp_val
	xfo_count="$(header_count "$headers_tmp" 'x-frame-options')"
	csp_count="$(header_count "$headers_tmp" 'content-security-policy')"
	csp_val="$(header_value "$headers_tmp" 'content-security-policy')"

	[[ "$xfo_count" -eq 0 ]] ||
		fail "${label}: expected 0 x-frame-options headers on widget frame path, got ${xfo_count} ($(header_value "$headers_tmp" 'x-frame-options'))"
	[[ "$csp_count" -eq 1 ]] ||
		fail "${label}: expected 1 content-security-policy header on widget frame path, got ${csp_count}"
	[[ "$csp_val" == *'frame-ancestors *'* ]] ||
		fail "${label}: expected content-security-policy to include 'frame-ancestors *', got '${csp_val}'"
	[[ "$csp_val" != *"frame-ancestors 'self'"* ]] ||
		fail "${label}: widget frame path must not include frame-ancestors 'self', got '${csp_val}'"
}

verify_ordinary_route() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	local expect_hsts="$5"
	local require_200="$6"
	local label="${host_label}${route_path}"

	fetch_headers "$host_label" "$base_url" "$route_path" "$use_host_override"

	local status_code
	status_code="$(http_status "$headers_tmp")"
	if [[ "$require_200" == 'true' && "$status_code" != '200' ]]; then
		fail "${label}: expected HTTP 200, got ${status_code}"
	fi

	assert_shared_headers "$label" "$expect_hsts"

	local xfo_count xfo_val csp_count csp_val
	xfo_count="$(header_count "$headers_tmp" 'x-frame-options')"
	xfo_val="$(header_value "$headers_tmp" 'x-frame-options' | tr '[:lower:]' '[:upper:]')"
	csp_count="$(header_count "$headers_tmp" 'content-security-policy')"
	csp_val="$(header_value "$headers_tmp" 'content-security-policy')"

	[[ "$xfo_count" -eq 1 ]] ||
		fail "${label}: expected 1 x-frame-options header on ordinary route, got ${xfo_count}"
	[[ "$xfo_val" == 'SAMEORIGIN' ]] ||
		fail "${label}: expected x-frame-options: SAMEORIGIN on ordinary route, got '${xfo_val}'"
	[[ "$csp_count" -eq 1 ]] ||
		fail "${label}: expected 1 content-security-policy header on ordinary route, got ${csp_count}"
	[[ "$csp_val" == *"frame-ancestors 'self'"* ]] ||
		fail "${label}: expected content-security-policy to include frame-ancestors 'self', got '${csp_val}'"
	[[ "$csp_val" != *'frame-ancestors *'* ]] ||
		fail "${label}: ordinary route must not allow frame-ancestors *, got '${csp_val}'"
}

verify_host_target() {
	local host_label="$1"
	local base_url="$2"
	local use_host_override="$3"
	local expect_hsts="$4"

	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame' "$use_host_override" "$expect_hsts" 'true'
	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame?c=eyJ0aCI6ImRhcmsifQ' "$use_host_override" "$expect_hsts" 'true'
	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame/subpath-check' "$use_host_override" "$expect_hsts" 'false'

	verify_ordinary_route "$host_label" "$base_url" '/api/health' "$use_host_override" "$expect_hsts" 'true'
	verify_ordinary_route "$host_label" "$base_url" '/' "$use_host_override" "$expect_hsts" 'false'
	verify_ordinary_route "$host_label" "$base_url" '/ride/widget' "$use_host_override" "$expect_hsts" 'false'
	verify_ordinary_route "$host_label" "$base_url" '/ride/widget/framework' "$use_host_override" "$expect_hsts" 'false'
	verify_ordinary_route "$host_label" "$base_url" '/3feetpls' "$use_host_override" "$expect_hsts" 'false'
}

if [[ -n "$connect_url" ]]; then
	[[ ${#target_urls[@]} -eq 0 ]] || usage
	IFS=',' read -r -a host_list <<< "$hosts_csv"
	[[ ${#host_list[@]} -gt 0 ]] || usage
	expect_hsts='false'
	if [[ "$connect_url" == https://* || "${forwarded_proto,,}" == 'https' ]]; then
		expect_hsts='true'
	fi
	for raw_host in "${host_list[@]}"; do
		host_trimmed="${raw_host#"${raw_host%%[![:space:]]*}"}"
		host_trimmed="${host_trimmed%"${host_trimmed##*[![:space:]]}"}"
		[[ -n "$host_trimmed" ]] || continue
		verify_host_target "$host_trimmed" "$connect_url" 'true' "$expect_hsts"
	done
	printf 'Verified widget-frame exception and ordinary-route protections across hosts (%s) via %s.\n' "$hosts_csv" "$connect_url"
else
	if [[ ${#target_urls[@]} -eq 0 ]]; then
		target_urls=('https://3fp.org' 'https://www.3fp.org')
	fi
	for target_url in "${target_urls[@]}"; do
		host_label="${target_url#http://}"
		host_label="${host_label#https://}"
		host_label="${host_label%%/*}"
		expect_hsts='false'
		if [[ "$target_url" == https://* ]]; then
			expect_hsts='true'
		fi
		verify_host_target "$host_label" "$target_url" 'false' "$expect_hsts"
	done
	printf 'Verified widget-frame exception and ordinary-route protections across %s.\n' "${target_urls[*]}"
fi
