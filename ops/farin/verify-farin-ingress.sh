#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
verify_headers_script="$script_dir/verify-host-headers.sh"

usage() {
	cat >&2 <<'EOF'
Usage:
  verify-farin-ingress.sh [https://3fp.org https://www.3fp.org] [--origin-ip <ip> [--expect-origin-denied]] [--check-container [3fp-web]] [--verify-rate-limit] [--skip-header-matrix] [--cacert <pem>]
  verify-farin-ingress.sh --connect-url http://127.0.0.1:3000 [--hosts 3fp.org,www.3fp.org] [--forwarded-proto https] [--check-container [3fp-web]] [--verify-rate-limit] [--skip-header-matrix]

Verifies the Farin Cloudflare -> Caddy -> 3fp-web (ADDRESS_HEADER=x-forwarded-for, XFF_DEPTH=2) ingress path:
  1. Dual-host security, framing, and route status checks via ops/farin/verify-host-headers.sh.
  2. Container environment (ADDRESS_HEADER=x-forwarded-for, XFF_DEPTH=2) and zero-header loopback
     probes (/api/health and /api/location/region) when --check-container or --connect-url is used.
  3. Edge /api/health and /api/location/region attribution across all target hosts plus rejection of
     client-spoofed X-Forwarded-For, X-Real-IP, CF-IPCountry, and CF-Region-Code headers.
  4. Direct-to-Caddy Cloudflare-bypass spoof rejection (--origin-ip <ip> or --connect-url), confirming
     untrusted peers spoofing CF-Connecting-IP and CF-* headers fail hasTrustedProxyHeaders
     (source != "request_header", stateCode != "ZZ").
     External probes use --expect-origin-denied to require HTTP 403 on both direct requests.
  5. HTML email-link integrity checks on / and /learn/safe-passing-laws, failing if responses
     return non-200 or include Cloudflare email obfuscation (/cdn-cgi/l/email-protection or
     __cf_email__).
  6. Optional rate-limit bucket isolation and anti-spoofing (--verify-rate-limit) using zero-side-effect
     invalid '[]' POST payloads to /api/donations/create-payment-intent (400 x 12 -> 429 on #13).
     Run --origin-ip 45.142.194.24 --verify-rate-limit from Farin itself so the exhausted 10-minute
     bucket pins to Farin's IP while external Cloudflare visitors remain isolated.
EOF
	exit 2
}

connect_url=''
hosts_csv='3fp.org,www.3fp.org'
forwarded_proto='https'
origin_ip=''
expect_origin_denied=false
check_container=''
verify_rate_limit='false'
skip_header_matrix='false'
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
		--expect-origin-denied)
			expect_origin_denied=true
			shift
			;;
		--origin-ip)
			[[ $# -ge 2 ]] || usage
			origin_ip="$2"
			shift 2
			;;
		--check-container)
			if [[ $# -ge 2 && "$2" != -* && "$2" != http://* && "$2" != https://* ]]; then
				check_container="$2"
				shift 2
			else
				check_container='3fp-web'
				shift
			fi
			;;
		--verify-rate-limit)
			verify_rate_limit='true'
			shift
			;;
		--skip-header-matrix)
			skip_header_matrix='true'
			shift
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

if [[ "$expect_origin_denied" == true ]]; then
	[[ -n "$origin_ip" && "$verify_rate_limit" == false ]] || usage
fi

failure_count=0

record_failure() {
	failure_count=$((failure_count + 1))
	printf 'FAIL: %s\n' "$*" >&2
}

headers_raw_tmp="$(mktemp)"
headers_tmp="$(mktemp)"
body_tmp="$(mktemp)"
cleanup() {
	rm -f -- "$headers_raw_tmp" "$headers_tmp" "$body_tmp"
}
trap cleanup EXIT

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

perform_request() {
	local method="$1"
	local url="$2"
	local resolve_spec="$3"
	local body_payload="$4"
	shift 4
	local -a extra_headers=("$@")

	: > "$headers_raw_tmp"
	: > "$headers_tmp"
	: > "$body_tmp"

	local -a curl_args=(
		--silent
		--show-error
		--max-time 15
		--request "$method"
		--dump-header "$headers_raw_tmp"
		--output "$body_tmp"
	)
	if [[ -n "$cacert_path" ]]; then
		curl_args+=(--cacert "$cacert_path")
	fi
	if [[ -n "$resolve_spec" ]]; then
		curl_args+=(--resolve "$resolve_spec")
	fi
	local hdr
	for hdr in "${extra_headers[@]}"; do
		curl_args+=(--header "$hdr")
	done
	if [[ -n "$body_payload" ]]; then
		curl_args+=(--data "$body_payload")
	fi

	if ! curl "${curl_args[@]}" "$url"; then
		record_failure "${method} ${url}: curl request failed"
		return 1
	fi

	extract_final_header_block "$headers_raw_tmp" "$headers_tmp"
	local status_code
	status_code="$(http_status "$headers_tmp")"
	if [[ -z "$status_code" ]]; then
		record_failure "${method} ${url}: missing HTTP status line"
		return 1
	fi
	return 0
}

parse_json_health() {
	local file="$1"
	node -e '
		const fs = require("node:fs");
		try {
			const parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
			if (parsed && typeof parsed === "object" && parsed.ok === true) {
				process.exit(0);
			}
		} catch {}
		process.exit(1);
	' "$file"
}

parse_json_region() {
	local file="$1"
	node -e '
		const fs = require("node:fs");
		try {
			const parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(1);
			const { stateCode, source } = parsed;
			const validState = stateCode === null || (typeof stateCode === "string" && /^[A-Z]{2}$/.test(stateCode));
			const validSource = source === null || source === "request_header" || source === "ip_lookup";
			if (!validState || !validSource) process.exit(1);
			process.stdout.write((stateCode ?? "null") + "|" + (source ?? "null") + "\n");
			process.exit(0);
		} catch {
			process.exit(1);
		}
	' "$file"
}

build_resolve_spec() {
	local host_label="$1"
	local base_url="$2"
	local target_ip="$3"
	local host_only="${host_label%%:*}"
	local port_only='443'
	if [[ "$host_label" == *:* ]]; then
		port_only="${host_label##*:}"
	elif [[ "$base_url" == http://* ]]; then
		port_only='80'
	fi
	printf '%s:%s:%s' "$host_only" "$port_only" "$target_ip"
}

verify_container_loopback() {
	local container_name="$1"
	local env_dump
	if ! env_dump="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container_name" 2>/dev/null)"; then
		record_failure "container ${container_name}: docker inspect failed"
		return 0
	fi
	if ! grep -Fxq 'ADDRESS_HEADER=x-forwarded-for' <<< "$env_dump"; then
		record_failure "container ${container_name}: missing ADDRESS_HEADER=x-forwarded-for"
	fi
	if ! grep -Fxq 'XFF_DEPTH=2' <<< "$env_dump"; then
		record_failure "container ${container_name}: missing XFF_DEPTH=2"
	fi

	if docker exec "$container_name" node -e '
		(async () => {
			const healthRes = await fetch("http://127.0.0.1:3000/api/health", {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(10000)
			});
			if (healthRes.status !== 200) process.exit(1);
			const healthBody = await healthRes.json();
			if (!healthBody || healthBody.ok !== true) process.exit(1);

			const regionRes = await fetch("http://127.0.0.1:3000/api/location/region", {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(10000)
			});
			if (regionRes.status !== 200) process.exit(1);
			const regionBody = await regionRes.json();
			if (!regionBody || regionBody.stateCode !== null || regionBody.source !== null) process.exit(1);
		})().catch(() => process.exit(1));
	'; then
		printf '[PASS] %-16s container=%s ADDRESS_HEADER=x-forwarded-for XFF_DEPTH=2 loopback_health=200 loopback_region=null\n' \
			'container-probe' "$container_name"
	else
		record_failure "container ${container_name}: loopback /api/health or /api/location/region check failed"
	fi
}

verify_health_endpoint() {
	local kind="$1"
	local label="$2"
	local url="$3"
	local resolve_spec="$4"
	shift 4
	if ! perform_request 'GET' "$url" "$resolve_spec" '' 'Accept: application/json' "$@"; then
		return 0
	fi
	local status_code pp_count cc_val
	status_code="$(http_status "$headers_tmp")"
	pp_count="$(header_count "$headers_tmp" 'permissions-policy')"
	cc_val="$(header_value "$headers_tmp" 'cache-control' | head -n 1 | tr '[:upper:]' '[:lower:]')"
	local failed=0
	if [[ "$status_code" != '200' ]]; then
		record_failure "${label}: expected HTTP 200 on /api/health, got ${status_code}"
		failed=1
	fi
	if ! parse_json_health "$body_tmp"; then
		record_failure "${label}: expected {\"ok\":true} JSON body on /api/health"
		failed=1
	fi
	if [[ "$pp_count" -ne 1 ]]; then
		record_failure "${label}: expected 1 permissions-policy header on /api/health, got ${pp_count}"
		failed=1
	fi
	if [[ "$cc_val" != *'no-store'* ]]; then
		record_failure "${label}: expected cache-control to include no-store on /api/health, got '${cc_val}'"
		failed=1
	fi
	if [[ "$failed" -eq 0 ]]; then
		printf '[PASS] %-16s %-42s status=%s permissions-policy=%s cache-control=%s\n' \
			"$kind" "$label" "$status_code" "$pp_count" "$cc_val"
	fi
}

verify_html_email_integrity() {
	local kind="$1"
	local label="$2"
	local url="$3"
	local resolve_spec="$4"
	shift 4
	if ! perform_request 'GET' "$url" "$resolve_spec" '' 'Accept: text/html' "$@"; then
		return 0
	fi
	local status_code
	status_code="$(http_status "$headers_tmp")"
	local failed=0
	if [[ "$status_code" != '200' ]]; then
		record_failure "${label}: expected HTTP 200 for HTML email integrity check, got ${status_code}"
		failed=1
	fi
	if grep -Fq '/cdn-cgi/l/email-protection' "$body_tmp"; then
		record_failure "${label}: HTML response contains Cloudflare /cdn-cgi/l/email-protection obfuscation"
		failed=1
	fi
	if grep -Fq '__cf_email__' "$body_tmp"; then
		record_failure "${label}: HTML response contains Cloudflare __cf_email__ obfuscation"
		failed=1
	fi
	if [[ "$failed" -eq 0 ]]; then
		printf '[PASS] %-16s %-42s status=%s cf-email-obfuscation=none\n' \
			"$kind" "$label" "$status_code"
	fi
}

if [[ -n "$connect_url" ]]; then
	[[ ${#target_urls[@]} -eq 0 && -z "$origin_ip" ]] || usage
	IFS=',' read -r -a host_list <<< "$hosts_csv"
	[[ ${#host_list[@]} -gt 0 ]] || usage

	if [[ "$skip_header_matrix" != 'true' ]]; then
		if ! bash "$verify_headers_script" --connect-url "$connect_url" --hosts "$hosts_csv" --forwarded-proto "$forwarded_proto"; then
			record_failure "verify-host-headers.sh failed via ${connect_url}"
		fi
	fi

	if [[ -n "$check_container" ]]; then
		verify_container_loopback "$check_container"
	fi

	# Loopback zero-header health & region checks
	verify_health_endpoint 'loopback-health' "${connect_url}/api/health" "${connect_url}/api/health" ''
	if perform_request 'GET' "${connect_url}/api/location/region" '' '' 'Accept: application/json'; then
		region_pair="$(parse_json_region "$body_tmp" || true)"
		if [[ "$(http_status "$headers_tmp")" != '200' || "$region_pair" != 'null|null' ]]; then
			record_failure "${connect_url}/api/location/region: expected 200 null|null on loopback, got status=$(http_status "$headers_tmp") body=${region_pair:-invalid}"
		else
			printf '[PASS] %-16s %-42s stateCode=null source=null\n' 'loopback-region' "${connect_url}/api/location/region"
		fi
	fi

	for raw_host in "${host_list[@]}"; do
		host_trimmed="${raw_host#"${raw_host%%[![:space:]]*}"}"
		host_trimmed="${host_trimmed%"${host_trimmed##*[![:space:]]}"}"
		[[ -n "$host_trimmed" ]] || continue

		verify_health_endpoint \
			'proxied-health' \
			"${host_trimmed}/api/health" \
			"${connect_url}/api/health" \
			'' \
			"Host: ${host_trimmed}" \
			"X-Forwarded-Host: ${host_trimmed}" \
			"X-Forwarded-Proto: ${forwarded_proto}" \
			'X-Forwarded-For: 203.0.113.201, 172.70.42.10' \
			'X-Real-IP: 203.0.113.201'

		for html_path in '/' '/learn/safe-passing-laws'; do
			verify_html_email_integrity \
				'proxied-email-html' \
				"${host_trimmed}${html_path}" \
				"${connect_url}${html_path}" \
				'' \
				"Host: ${host_trimmed}" \
				"X-Forwarded-Host: ${host_trimmed}" \
				"X-Forwarded-Proto: ${forwarded_proto}" \
				'X-Forwarded-For: 203.0.113.201, 172.70.42.10' \
				'X-Real-IP: 203.0.113.201'
		done

		# Trusted Cloudflare -> Caddy US visitor attribution
		if perform_request 'GET' "${connect_url}/api/location/region" '' '' \
			'Accept: application/json' \
			"Host: ${host_trimmed}" \
			"X-Forwarded-Proto: ${forwarded_proto}" \
			'X-Forwarded-For: 203.0.113.201, 172.70.42.10' \
			'X-Real-IP: 203.0.113.201' \
			'CF-IPCountry: US' \
			'CF-Region-Code: AZ'; then
			region_pair="$(parse_json_region "$body_tmp" || true)"
			if [[ "$(http_status "$headers_tmp")" != '200' || "$region_pair" != 'AZ|request_header' ]]; then
				record_failure "${host_trimmed}/api/location/region: expected AZ|request_header for trusted Cloudflare hop, got ${region_pair:-invalid}"
			else
				printf '[PASS] %-16s %-42s stateCode=AZ source=request_header\n' 'edge-region' "${host_trimmed}/api/location/region"
			fi
		fi

		# Direct-to-Caddy untrusted peer spoofing CF-* + X-Real-IP + leftmost X-Forwarded-For
		if perform_request 'GET' "${connect_url}/api/location/region" '' '' \
			'Accept: application/json' \
			"Host: ${host_trimmed}" \
			"X-Forwarded-Proto: ${forwarded_proto}" \
			'X-Forwarded-For: 203.0.113.13, 198.51.100.249' \
			'X-Real-IP: 203.0.113.13' \
			'CF-Connecting-IP: 203.0.113.13' \
			'CF-IPCountry: US' \
			'CF-Region-Code: ZZ'; then
			region_pair="$(parse_json_region "$body_tmp" || true)"
			state_part="${region_pair%%|*}"
			source_part="${region_pair#*|}"
			if [[ "$(http_status "$headers_tmp")" != '200' || -z "$region_pair" || "$state_part" == 'ZZ' || "$source_part" == 'request_header' ]]; then
				record_failure "${host_trimmed}/api/location/region: untrusted direct hop accepted spoofed headers (${region_pair:-invalid})"
			else
				printf '[PASS] %-16s %-42s spoof_rejected stateCode=%s source=%s\n' \
					'direct-bypass' "${host_trimmed}/api/location/region" "$state_part" "$source_part"
			fi
		fi
	done

	if [[ "$verify_rate_limit" == 'true' ]]; then
		rate_failed=0
		for visitor_idx in $(seq 201 213); do
			visitor_ip="203.0.113.${visitor_idx}"
			if ! perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
				'Content-Type: application/json' \
				"X-Forwarded-For: ${visitor_ip}, 172.70.42.10" \
				"X-Real-IP: ${visitor_ip}"; then
				rate_failed=1
				break
			fi
			if [[ "$(http_status "$headers_tmp")" != '400' ]]; then
				record_failure "rate-limit isolation: expected HTTP 400 for ${visitor_ip}, got $(http_status "$headers_tmp")"
				rate_failed=1
				break
			fi
		done

		for _ in $(seq 2 12); do
			perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
				'Content-Type: application/json' \
				'X-Forwarded-For: 203.0.113.201, 172.70.42.10' \
				'X-Real-IP: 203.0.113.201' >/dev/null || rate_failed=1
		done
		if perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
			'Content-Type: application/json' \
			'X-Forwarded-For: 198.51.100.77, 203.0.113.201, 172.70.42.10' \
			'X-Real-IP: 203.0.113.201'; then
			if [[ "$(http_status "$headers_tmp")" != '429' ]]; then
				record_failure "rate-limit spoofed XFF: expected HTTP 429 on 13th request for 203.0.113.201, got $(http_status "$headers_tmp")"
				rate_failed=1
			fi
		else
			rate_failed=1
		fi

		if perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
			'Content-Type: application/json' \
			'X-Forwarded-For: 203.0.113.202, 172.70.42.10' \
			'X-Real-IP: 203.0.113.202'; then
			if [[ "$(http_status "$headers_tmp")" != '400' ]]; then
				record_failure "rate-limit neighbor isolation: expected HTTP 400 for 203.0.113.202, got $(http_status "$headers_tmp")"
				rate_failed=1
			fi
		else
			rate_failed=1
		fi

		for attempt in $(seq 1 12); do
			perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
				'Content-Type: application/json' \
				"X-Forwarded-For: 192.0.2.${attempt}, 198.51.100.241" \
				"X-Real-IP: 192.0.2.${attempt}" \
				"CF-Connecting-IP: 192.0.2.${attempt}" >/dev/null || rate_failed=1
		done
		if perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
			'Content-Type: application/json' \
			'X-Forwarded-For: 192.0.2.99, 198.51.100.241' \
			'X-Real-IP: 192.0.2.99' \
			'CF-Connecting-IP: 192.0.2.99'; then
			if [[ "$(http_status "$headers_tmp")" != '429' ]]; then
				record_failure "direct-bypass rate limit: expected HTTP 429 on 13th request for 198.51.100.241, got $(http_status "$headers_tmp")"
				rate_failed=1
			fi
		else
			rate_failed=1
		fi

		if perform_request 'POST' "${connect_url}/api/donations/create-payment-intent" '' '[]' \
			'Content-Type: application/json' \
			'X-Forwarded-For: 192.0.2.99, 198.51.100.242' \
			'X-Real-IP: 198.51.100.242'; then
			if [[ "$(http_status "$headers_tmp")" != '400' ]]; then
				record_failure "direct-bypass neighbor isolation: expected HTTP 400 for 198.51.100.242, got $(http_status "$headers_tmp")"
				rate_failed=1
			fi
		else
			rate_failed=1
		fi

		if [[ "$rate_failed" -eq 0 ]]; then
			printf '[PASS] %-16s 13-visitor isolation + spoofed XFF/X-Real-IP/CF-Connecting-IP pinning verified\n' 'rate-limit'
		fi
	fi

	if [[ "$failure_count" -gt 0 ]]; then
		printf 'Farin ingress verification failed with %d error(s) via %s.\n' "$failure_count" "$connect_url" >&2
		exit 1
	fi
	printf 'Verified Farin trusted-proxy ingress, spoof rejection, and host headers via %s.\n' "$connect_url"
	exit 0
fi

if [[ ${#target_urls[@]} -eq 0 ]]; then
	target_urls=('https://3fp.org' 'https://www.3fp.org')
fi

if [[ "$skip_header_matrix" != 'true' ]]; then
	declare -a header_args=("${target_urls[@]}")
	if [[ -n "$cacert_path" ]]; then
		header_args+=(--cacert "$cacert_path")
	fi
	if ! bash "$verify_headers_script" "${header_args[@]}"; then
		record_failure "verify-host-headers.sh failed across ${target_urls[*]}"
	fi
fi

if [[ -n "$check_container" ]]; then
	verify_container_loopback "$check_container"
fi

for target_url in "${target_urls[@]}"; do
	host_label="${target_url#http://}"
	host_label="${host_label#https://}"
	host_label="${host_label%%/*}"

	verify_health_endpoint 'edge-health' "${host_label}/api/health" "${target_url}/api/health" ''

	for html_path in '/' '/learn/safe-passing-laws'; do
		verify_html_email_integrity \
			'edge-email-html' \
			"${host_label}${html_path}" \
			"${target_url}${html_path}" \
			''
	done

	if perform_request 'GET' "${target_url}/api/location/region" '' '' 'Accept: application/json'; then
		region_pair="$(parse_json_region "$body_tmp" || true)"
		state_part="${region_pair%%|*}"
		source_part="${region_pair#*|}"
		if [[ "$(http_status "$headers_tmp")" != '200' || -z "$region_pair" ]]; then
			record_failure "${host_label}/api/location/region: expected HTTP 200 valid JSON, got status=$(http_status "$headers_tmp")"
		else
			printf '[PASS] %-16s %-42s stateCode=%s source=%s\n' \
				'edge-region' "${host_label}/api/location/region" "$state_part" "$source_part"
		fi
	fi

	if perform_request 'GET' "${target_url}/api/location/region" '' '' \
		'Accept: application/json' \
		'X-Forwarded-For: 198.51.100.13' \
		'X-Real-IP: 198.51.100.13' \
		'CF-IPCountry: US' \
		'CF-Region-Code: ZZ'; then
		status_code="$(http_status "$headers_tmp")"
		region_pair="$(parse_json_region "$body_tmp" || true)"
		state_part="${region_pair%%|*}"
		source_part="${region_pair#*|}"
		if [[ "$status_code" != '200' ]]; then
			record_failure "${host_label}/api/location/region: edge anti-spoof probe expected HTTP 200, got status=${status_code}"
		elif [[ -z "$region_pair" ]]; then
			record_failure "${host_label}/api/location/region: edge anti-spoof probe returned invalid JSON"
		elif [[ "$state_part" == 'ZZ' ]]; then
			record_failure "${host_label}/api/location/region: edge path accepted spoofed CF-Region-Code=ZZ (${region_pair})"
		else
			printf '[PASS] %-16s %-42s spoof_ignored stateCode=%s source=%s\n' \
				'edge-anti-spoof' "${host_label}/api/location/region" "$state_part" "$source_part"
		fi
	fi

	if [[ -n "$origin_ip" ]]; then
		resolve_spec="$(build_resolve_spec "$host_label" "$target_url" "$origin_ip")"
		if [[ "$expect_origin_denied" == true ]]; then
			for endpoint in /api/health /api/location/region; do
				# Keep Cloudflare-specific headers off health so a rejection of
				# spoofed CF headers alone cannot make both probes pass.
				direct_headers=('X-Forwarded-For: 203.0.113.13, 172.70.42.10' 'X-Real-IP: 203.0.113.13')
				if [[ "$endpoint" == /api/location/region ]]; then
					direct_headers+=('CF-Connecting-IP: 203.0.113.13' 'CF-IPCountry: US' 'CF-Region-Code: ZZ')
				fi
				if perform_request GET "${target_url}${endpoint}" "$resolve_spec" '' "${direct_headers[@]}"; then
					status="$(http_status "$headers_tmp")"
					if [[ "$status" != 403 ]]; then
						record_failure "${host_label}@${origin_ip}${endpoint}: expected HTTP 403, got ${status}"
					else
						printf '[PASS] direct-denied %s@%s%s status=403\n' "$host_label" "$origin_ip" "$endpoint"
					fi
				fi
			done
			continue
		fi
		verify_health_endpoint \
			'direct-health' \
			"${host_label}@${origin_ip}/api/health" \
			"${target_url}/api/health" \
			"$resolve_spec" \
			'X-Forwarded-For: 203.0.113.13, 172.70.42.10' \
			'X-Real-IP: 203.0.113.13'

		if perform_request 'GET' "${target_url}/api/location/region" "$resolve_spec" '' \
			'Accept: application/json' \
			'X-Forwarded-For: 203.0.113.13, 172.70.42.10' \
			'X-Real-IP: 203.0.113.13' \
			'CF-Connecting-IP: 203.0.113.13' \
			'CF-IPCountry: US' \
			'CF-Region-Code: ZZ'; then
			region_pair="$(parse_json_region "$body_tmp" || true)"
			state_part="${region_pair%%|*}"
			source_part="${region_pair#*|}"
			if [[ "$(http_status "$headers_tmp")" != '200' || -z "$region_pair" || "$state_part" == 'ZZ' || "$source_part" == 'request_header' ]]; then
				record_failure "${host_label}@${origin_ip}/api/location/region: direct origin bypass trusted spoofed headers (${region_pair:-invalid})"
			else
				printf '[PASS] %-16s %-42s spoof_rejected stateCode=%s source=%s\n' \
					'direct-bypass' "${host_label}@${origin_ip}/api/location/region" "$state_part" "$source_part"
			fi
		fi
	fi
done

if [[ "$verify_rate_limit" == 'true' ]]; then
	primary_url="${target_urls[0]}"
	primary_host="${primary_url#http://}"
	primary_host="${primary_host#https://}"
	primary_host="${primary_host%%/*}"
	rate_resolve_spec=''
	rate_label="${primary_host}"
	if [[ -n "$origin_ip" ]]; then
		rate_resolve_spec="$(build_resolve_spec "$primary_host" "$primary_url" "$origin_ip")"
		rate_label="${primary_host}@${origin_ip}"
	fi

	rate_failed=0
	for attempt in $(seq 1 12); do
		rate_attempt_headers=(
			'Content-Type: application/json'
			"X-Forwarded-For: 192.0.2.${attempt}, 172.70.42.10"
			"X-Real-IP: 192.0.2.${attempt}"
		)
		if [[ -n "$rate_resolve_spec" ]]; then
			rate_attempt_headers+=("CF-Connecting-IP: 192.0.2.${attempt}")
		fi
		if ! perform_request 'POST' "${primary_url}/api/donations/create-payment-intent" "$rate_resolve_spec" '[]' \
			"${rate_attempt_headers[@]}"; then
			rate_failed=1
			break
		fi
		status_code="$(http_status "$headers_tmp")"
		if [[ "$status_code" != '400' ]]; then
			record_failure "${rate_label}: expected HTTP 400 on invalid create-payment-intent attempt ${attempt}/12, got ${status_code}"
			rate_failed=1
			break
		fi
	done

	if [[ "$rate_failed" -eq 0 ]]; then
		rate_limit_headers=(
			'Content-Type: application/json'
			'X-Forwarded-For: 192.0.2.99, 172.70.42.10'
			'X-Real-IP: 192.0.2.99'
		)
		if [[ -n "$rate_resolve_spec" ]]; then
			rate_limit_headers+=('CF-Connecting-IP: 192.0.2.99')
		fi
		if perform_request 'POST' "${primary_url}/api/donations/create-payment-intent" "$rate_resolve_spec" '[]' \
			"${rate_limit_headers[@]}"; then
			status_code="$(http_status "$headers_tmp")"
			retry_after="$(header_value "$headers_tmp" 'retry-after' | head -n 1)"
			if [[ "$status_code" != '429' || -z "$retry_after" ]]; then
				record_failure "${rate_label}: expected HTTP 429 with Retry-After on attempt 13/13, got status=${status_code} retry-after='${retry_after}'"
			else
				printf '[PASS] %-16s %-42s status=429 retry-after=%ss (rotating spoofed headers pinned)\n' \
					'rate-limit' "${rate_label}/api/donations/create-payment-intent" "$retry_after"
			fi
		fi
	fi
fi

if [[ "$failure_count" -gt 0 ]]; then
	printf 'Farin ingress verification failed with %d error(s) across %s.\n' "$failure_count" "${target_urls[*]}" >&2
	exit 1
fi
printf 'Verified Farin trusted-proxy ingress, spoof rejection, and host headers across %s.\n' "${target_urls[*]}"
