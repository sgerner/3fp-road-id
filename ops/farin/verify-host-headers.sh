#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
	cat >&2 <<'EOF'
Usage:
  verify-host-headers.sh [https://3fp.org https://www.3fp.org] [--resolve-ip <ip>] [--cacert <pem>]
  verify-host-headers.sh --connect-url http://127.0.0.1:3000 [--hosts 3fp.org,www.3fp.org] [--forwarded-proto https]

Verifies across every target host (defaulting to both https://3fp.org and https://www.3fp.org) that:
  1. Widget-frame paths (/ride/widget/frame [200], /ride/widget/frame?near=85281&radius=25 [200],
     /ride/widget/frame?c=eyJ0aCI6ImRhcmsifQ [200], /ride/widget/frame/subpath-check [404])
     return their exact expected status, omit X-Frame-Options, and emit Content-Security-Policy: frame-ancestors *.
  2. Ordinary, sibling, and redirect routes (/api/health [200], / [200], /ride/widget [200],
     /ride/widget/framework [404], /3feetpls [301 -> Location: /roadid/3feetpls])
     return their exact expected status (and redirect Location) while retaining
     X-Frame-Options: SAMEORIGIN and Content-Security-Policy: frame-ancestors 'self'.
  3. Shared security headers (Permissions-Policy, X-Content-Type-Options, Referrer-Policy,
     X-DNS-Prefetch-Control, X-Permitted-Cross-Domain-Policies, and Strict-Transport-Security over HTTPS)
     are emitted once without Caddy proxy duplication.
EOF
	exit 2
}

connect_url=''
hosts_csv='3fp.org,www.3fp.org'
forwarded_proto='https'
resolve_ip=''
cacert_path=''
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
		--resolve-ip)
			[[ $# -ge 2 ]] || usage
			resolve_ip="$2"
			shift 2
			;;
		--cacert)
			[[ $# -ge 2 ]] || usage
			cacert_path="$2"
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

failure_count=0

record_failure() {
	failure_count=$((failure_count + 1))
	printf 'FAIL: %s\n' "$*" >&2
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

header_values_joined() {
	local file="$1"
	local header_name="$2"
	local joined
	joined="$(header_value "$file" "$header_name" | paste -sd '|' -)"
	if [[ -z "$joined" ]]; then
		printf '<none>'
	else
		printf '%s' "$joined"
	fi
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

extract_final_header_block() {
	local raw_file="$1"
	local out_file="$2"
	awk '
		/^HTTP\// {
			block = $0 "\n"
			in_block = 1
			next
		}
		in_block {
			line = $0
			sub(/\r$/, "", line)
			if (line == "") {
				in_block = 0
			} else {
				block = block line "\n"
			}
		}
		END {
			printf "%s", block
		}
	' "$raw_file" > "$out_file"
}

headers_raw_tmp="$(mktemp)"
headers_tmp="$(mktemp)"
cleanup() {
	rm -f -- "$headers_raw_tmp" "$headers_tmp"
}
trap cleanup EXIT

fetch_headers() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	: > "$headers_raw_tmp"
	: > "$headers_tmp"

	local -a curl_args=(
		--silent
		--show-error
		--max-time 15
		--dump-header "$headers_raw_tmp"
		--output /dev/null
	)
	if [[ -n "$cacert_path" ]]; then
		curl_args+=(--cacert "$cacert_path")
	fi
	if [[ "$use_host_override" == 'true' ]]; then
		curl_args+=(
			--header "Host: ${host_label}"
			--header "X-Forwarded-Host: ${host_label}"
		)
		if [[ -n "$forwarded_proto" ]]; then
			curl_args+=(--header "X-Forwarded-Proto: ${forwarded_proto}")
		fi
	elif [[ -n "$resolve_ip" ]]; then
		local host_only="${host_label%%:*}"
		local port_only='443'
		if [[ "$host_label" == *:* ]]; then
			port_only="${host_label##*:}"
		elif [[ "$base_url" == http://* ]]; then
			port_only='80'
		fi
		curl_args+=(--resolve "${host_only}:${port_only}:${resolve_ip}")
	fi

	if ! curl "${curl_args[@]}" "${base_url}${route_path}"; then
		record_failure "${host_label}${route_path}: curl request failed against ${base_url}${route_path}"
		return 1
	fi

	extract_final_header_block "$headers_raw_tmp" "$headers_tmp"

	local status_code
	status_code="$(http_status "$headers_tmp")"
	if [[ -z "$status_code" ]]; then
		record_failure "${host_label}${route_path}: missing HTTP status line"
		return 1
	fi
	return 0
}

check_shared_headers() {
	local label="$1"
	local expect_hsts="$2"
	local route_ok=0

	local pp_count xcto_count rp_count xdpc_count xpcdp_count hsts_count
	pp_count="$(header_count "$headers_tmp" 'permissions-policy')"
	xcto_count="$(header_count "$headers_tmp" 'x-content-type-options')"
	rp_count="$(header_count "$headers_tmp" 'referrer-policy')"
	xdpc_count="$(header_count "$headers_tmp" 'x-dns-prefetch-control')"
	xpcdp_count="$(header_count "$headers_tmp" 'x-permitted-cross-domain-policies')"
	hsts_count="$(header_count "$headers_tmp" 'strict-transport-security')"

	if [[ "$pp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 permissions-policy header, got ${pp_count}"
		route_ok=1
	fi
	if [[ "$xcto_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 x-content-type-options header (no Caddy security_headers duplication), got ${xcto_count}"
		route_ok=1
	elif [[ "$(header_value "$headers_tmp" 'x-content-type-options' | tr '[:upper:]' '[:lower:]')" != 'nosniff' ]]; then
		record_failure "${label}: expected x-content-type-options: nosniff"
		route_ok=1
	fi
	if [[ "$rp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 referrer-policy header (no Caddy security_headers duplication), got ${rp_count}"
		route_ok=1
	fi
	if [[ "$xdpc_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 x-dns-prefetch-control header, got ${xdpc_count}"
		route_ok=1
	fi
	if [[ "$xpcdp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 x-permitted-cross-domain-policies header, got ${xpcdp_count}"
		route_ok=1
	fi

	if [[ "$expect_hsts" == 'true' ]]; then
		if [[ "$hsts_count" -ne 1 ]]; then
			record_failure "${label}: expected 1 strict-transport-security header (no Caddy security_headers duplication), got ${hsts_count}"
			route_ok=1
		elif [[ "$(header_value "$headers_tmp" 'strict-transport-security')" != *'max-age=31536000'* ]]; then
			record_failure "${label}: expected strict-transport-security to include max-age=31536000"
			route_ok=1
		fi
	fi

	return "$route_ok"
}

emit_route_evidence() {
	local outcome="$1"
	local kind="$2"
	local label="$3"
	local status_code loc_count loc_vals loc_suffix xfo_count xfo_vals csp_count csp_vals xcto_count rp_count pp_count xdpc_count xpcdp_count hsts_count
	status_code="$(http_status "$headers_tmp")"
	loc_count="$(header_count "$headers_tmp" 'location')"
	loc_suffix=''
	if [[ "$loc_count" -gt 0 ]]; then
		loc_vals="$(header_values_joined "$headers_tmp" 'location')"
		loc_suffix=" loc=${loc_count}(${loc_vals})"
	fi
	xfo_count="$(header_count "$headers_tmp" 'x-frame-options')"
	xfo_vals="$(header_values_joined "$headers_tmp" 'x-frame-options')"
	csp_count="$(header_count "$headers_tmp" 'content-security-policy')"
	csp_vals="$(header_values_joined "$headers_tmp" 'content-security-policy')"
	xcto_count="$(header_count "$headers_tmp" 'x-content-type-options')"
	rp_count="$(header_count "$headers_tmp" 'referrer-policy')"
	pp_count="$(header_count "$headers_tmp" 'permissions-policy')"
	xdpc_count="$(header_count "$headers_tmp" 'x-dns-prefetch-control')"
	xpcdp_count="$(header_count "$headers_tmp" 'x-permitted-cross-domain-policies')"
	hsts_count="$(header_count "$headers_tmp" 'strict-transport-security')"

	printf '[%s] %-12s %-46s status=%s%s xfo=%s(%s) csp=%s(%s) shared[xcto=%s,rp=%s,pp=%s,xdpc=%s,xpcdp=%s,hsts=%s]\n' \
		"$outcome" "$kind" "$label" "$status_code" "$loc_suffix" \
		"$xfo_count" "$xfo_vals" "$csp_count" "$csp_vals" \
		"$xcto_count" "$rp_count" "$pp_count" "$xdpc_count" "$xpcdp_count" "$hsts_count"
}

verify_widget_frame_route() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	local expect_hsts="$5"
	local expected_status="$6"
	local label="${host_label}${route_path}"
	local route_failed=0

	if ! fetch_headers "$host_label" "$base_url" "$route_path" "$use_host_override"; then
		printf '[FAIL] %-12s %-46s request_failed\n' 'widget-frame' "$label"
		return 0
	fi

	local status_code loc_count
	status_code="$(http_status "$headers_tmp")"
	if [[ "$status_code" != "$expected_status" ]]; then
		record_failure "${label}: expected HTTP ${expected_status}, got ${status_code}"
		route_failed=1
	fi
	loc_count="$(header_count "$headers_tmp" 'location')"
	if [[ "$loc_count" -ne 0 ]]; then
		record_failure "${label}: expected 0 location headers on widget frame route, got ${loc_count} ($(header_values_joined "$headers_tmp" 'location'))"
		route_failed=1
	fi

	if ! check_shared_headers "$label" "$expect_hsts"; then
		route_failed=1
	fi

	local xfo_count csp_count csp_val
	xfo_count="$(header_count "$headers_tmp" 'x-frame-options')"
	csp_count="$(header_count "$headers_tmp" 'content-security-policy')"
	csp_val="$(header_value "$headers_tmp" 'content-security-policy')"

	if [[ "$xfo_count" -ne 0 ]]; then
		record_failure "${label}: expected 0 x-frame-options headers on widget frame path, got ${xfo_count} ($(header_values_joined "$headers_tmp" 'x-frame-options'))"
		route_failed=1
	fi
	if [[ "$csp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 content-security-policy header on widget frame path, got ${csp_count}"
		route_failed=1
	else
		if [[ "$csp_val" != *'frame-ancestors *'* ]]; then
			record_failure "${label}: expected content-security-policy to include 'frame-ancestors *', got '${csp_val}'"
			route_failed=1
		fi
		if [[ "$csp_val" == *"frame-ancestors 'self'"* ]]; then
			record_failure "${label}: widget frame path must not include frame-ancestors 'self', got '${csp_val}'"
			route_failed=1
		fi
	fi

	if [[ "$route_failed" -eq 0 ]]; then
		emit_route_evidence 'PASS' 'widget-frame' "$label"
	else
		emit_route_evidence 'FAIL' 'widget-frame' "$label"
	fi
}

verify_ordinary_route() {
	local host_label="$1"
	local base_url="$2"
	local route_path="$3"
	local use_host_override="$4"
	local expect_hsts="$5"
	local expected_status="$6"
	local expected_location="${7:-}"
	local label="${host_label}${route_path}"
	local route_failed=0

	if ! fetch_headers "$host_label" "$base_url" "$route_path" "$use_host_override"; then
		printf '[FAIL] %-12s %-46s request_failed\n' 'ordinary' "$label"
		return 0
	fi

	local status_code loc_count loc_val
	status_code="$(http_status "$headers_tmp")"
	if [[ "$status_code" != "$expected_status" ]]; then
		record_failure "${label}: expected HTTP ${expected_status}, got ${status_code}"
		route_failed=1
	fi

	loc_count="$(header_count "$headers_tmp" 'location')"
	if [[ -n "$expected_location" ]]; then
		loc_val="$(header_value "$headers_tmp" 'location' | head -n 1)"
		if [[ "$loc_count" -ne 1 ]]; then
			record_failure "${label}: expected 1 location header (${expected_location}), got ${loc_count} ($(header_values_joined "$headers_tmp" 'location'))"
			route_failed=1
		elif [[ "$loc_val" != "$expected_location" ]]; then
			record_failure "${label}: expected location: ${expected_location}, got '${loc_val}'"
			route_failed=1
		fi
	elif [[ "$loc_count" -ne 0 ]]; then
		record_failure "${label}: expected 0 location headers, got ${loc_count} ($(header_values_joined "$headers_tmp" 'location'))"
		route_failed=1
	fi

	if ! check_shared_headers "$label" "$expect_hsts"; then
		route_failed=1
	fi

	local xfo_count xfo_val csp_count csp_val
	xfo_count="$(header_count "$headers_tmp" 'x-frame-options')"
	xfo_val="$(header_value "$headers_tmp" 'x-frame-options' | head -n 1 | tr '[:lower:]' '[:upper:]')"
	csp_count="$(header_count "$headers_tmp" 'content-security-policy')"
	csp_val="$(header_value "$headers_tmp" 'content-security-policy')"

	if [[ "$xfo_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 x-frame-options header on ordinary route, got ${xfo_count} ($(header_values_joined "$headers_tmp" 'x-frame-options'))"
		route_failed=1
	elif [[ "$xfo_val" != 'SAMEORIGIN' ]]; then
		record_failure "${label}: expected x-frame-options: SAMEORIGIN on ordinary route, got '${xfo_val}'"
		route_failed=1
	fi
	if [[ "$csp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 content-security-policy header on ordinary route, got ${csp_count}"
		route_failed=1
	else
		if [[ "$csp_val" != *"frame-ancestors 'self'"* ]]; then
			record_failure "${label}: expected content-security-policy to include frame-ancestors 'self', got '${csp_val}'"
			route_failed=1
		fi
		if [[ "$csp_val" == *'frame-ancestors *'* ]]; then
			record_failure "${label}: ordinary route must not allow frame-ancestors *, got '${csp_val}'"
			route_failed=1
		fi
	fi

	if [[ "$route_failed" -eq 0 ]]; then
		emit_route_evidence 'PASS' 'ordinary' "$label"
	else
		emit_route_evidence 'FAIL' 'ordinary' "$label"
	fi
}

verify_host_target() {
	local host_label="$1"
	local base_url="$2"
	local use_host_override="$3"
	local expect_hsts="$4"

	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame' "$use_host_override" "$expect_hsts" '200'
	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame?near=85281&radius=25' "$use_host_override" "$expect_hsts" '200'
	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame?c=eyJ0aCI6ImRhcmsifQ' "$use_host_override" "$expect_hsts" '200'
	verify_widget_frame_route "$host_label" "$base_url" '/ride/widget/frame/subpath-check' "$use_host_override" "$expect_hsts" '404'

	verify_ordinary_route "$host_label" "$base_url" '/api/health' "$use_host_override" "$expect_hsts" '200' ''
	verify_ordinary_route "$host_label" "$base_url" '/' "$use_host_override" "$expect_hsts" '200' ''
	verify_ordinary_route "$host_label" "$base_url" '/ride/widget' "$use_host_override" "$expect_hsts" '200' ''
	verify_ordinary_route "$host_label" "$base_url" '/ride/widget/framework' "$use_host_override" "$expect_hsts" '404' ''
	verify_ordinary_route "$host_label" "$base_url" '/3feetpls' "$use_host_override" "$expect_hsts" '301' '/roadid/3feetpls'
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
	if [[ "$failure_count" -gt 0 ]]; then
		printf 'Header verification failed with %d error(s) across hosts (%s) via %s.\n' "$failure_count" "$hosts_csv" "$connect_url" >&2
		exit 1
	fi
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
	if [[ "$failure_count" -gt 0 ]]; then
		printf 'Header verification failed with %d error(s) across %s.\n' "$failure_count" "${target_urls[*]}" >&2
		exit 1
	fi
	printf 'Verified widget-frame exception and ordinary-route protections across %s.\n' "${target_urls[*]}"
fi
