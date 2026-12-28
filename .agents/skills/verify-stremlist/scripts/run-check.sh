#!/usr/bin/env bash
set -uo pipefail

if (( $# < 4 )) || [[ ! $2 =~ ^[1-9][0-9]*$ ]] || [[ ! $3 =~ ^(-|[1-9][0-9]{0,4}(,[1-9][0-9]{0,4})*)$ ]]; then
	printf 'Usage: %s NEW_EVIDENCE_DIR TIMEOUT_SECONDS SERVER_PORTS_OR_DASH COMMAND [ARGS...]\n' "$0" >&2
	exit 2
fi

run_dir=$1
timeout_seconds=$2
server_ports=$3
cleanup_grace_seconds=10
shift 3
if [[ $server_ports != - ]]; then
	IFS=, read -r -a ports <<< "$server_ports"
	for port in "${ports[@]}"; do
		if (( port > 65535 )); then
			printf 'Invalid server port %s; require 1 through 65535.\n' "$port" >&2
			exit 2
		fi
	done
fi
mkdir "$run_dir" || exit 2
pwd > "$run_dir/cwd"
printf '%q ' "$@" > "$run_dir/command"
printf '\n' >> "$run_dir/command"
printf '%s\n' "$$" > "$run_dir/supervisor-pid"
printf '%s\n' "$server_ports" > "$run_dir/server-ports"

lock_dir=${VERIFY_PORT_LOCK_DIR:-/tmp/stremlist-verify-ports-$(id -u)}
port_wait_seconds=${VERIFY_PORT_WAIT:-900}
locked_ports=0

# macOS has no `ss`. Both forms give: listen address, then the owner.
list_listeners() {
	if command -v ss > /dev/null; then
		ss -ltnp | awk 'NR > 1 { print $4, $6 }'
	else
		local found
		# Exit 1 without a message means "no listener".
		found=$(lsof -w -nP -iTCP -sTCP:LISTEN 2> "$run_dir/lsof-error") || [[ $? == 1 && ! -s "$run_dir/lsof-error" ]] || return 1
		printf '%s\n' "$found" | awk 'NR > 1 { print $9, "pid=" $2 ",command=" $1 }'
	fi
}

capture_listeners() {
	list_listeners > "$run_dir/listeners-$1" || return 1
	awk -v ports="$server_ports" 'BEGIN { split(ports, p, ","); for (i in p) wanted[p[i]] = 1 } { n = split($1, address, ":"); if (wanted[address[n]]) print }' \
		"$run_dir/listeners-$1" > "$run_dir/server-listeners-$1"
}

close_locks() {
	local fd
	for (( fd=20; fd<20+locked_ports; fd++ )); do eval "exec $fd>&-"; done
}

release_ports() {
	close_locks
	locked_ports=0
}

# One lock for each port, so that two waiting runs do not start together. The
# lock belongs to an open file of this shell: it ends with the shell, and a
# lock file on disk means nothing. Perl does it because macOS has no `flock`.
lock_ports() {
	local port lock fd
	[[ $server_ports != - ]] || return 0
	for port in $(printf '%s\n' "${ports[@]}" | sort -nu); do
		lock=$lock_dir/$port
		fd=$((20 + locked_ports))
		eval "exec $fd>>\"\$lock\"" || return 1
		locked_ports=$((locked_ports + 1))
		if ! perl -e 'open my $f, ">>&=", $ARGV[0] or exit 1; exit !flock $f, 6' "$fd"; then
			port_owner="another run-check.sh, $(cat "$lock")"
			release_ports
			return 1
		fi
		printf 'pid=%s in %s\n' "$$" "$PWD" > "$lock"
	done
}

refuse() {
	release_ports
	printf 'BLOCKED: %s; command was not started.\n' "$1" | tee "$run_dir/cleanup" >&2
	printf '%s\n' "${2:-2}" > "$run_dir/exit"
	exit "${2:-2}"
}

# The path in /tmp is predictable. In a directory of another user, a lock could
# be a link to one of our files.
prepare_lock_dir() {
	mkdir -p "$lock_dir" && [[ ! -L $lock_dir && -O $lock_dir ]] && chmod 700 "$lock_dir"
}

wait_started=$SECONDS
announced=
trap release_ports EXIT
trap 'refuse "interrupted before the start" 129' HUP
trap 'refuse "interrupted before the start" 130' INT
trap 'refuse "interrupted before the start" 143' TERM
[[ $server_ports == - ]] || prepare_lock_dir || refuse "lock directory $lock_dir is not a directory of this user"
while true; do
	port_owner=
	if lock_ports; then
		capture_listeners before || refuse 'server-port preflight failed, listeners cannot be read'
		[[ -s "$run_dir/server-listeners-before" ]] || break
		port_owner=$(tr '\n' ' ' < "$run_dir/server-listeners-before")
		release_ports
	fi
	if (( SECONDS - wait_started >= port_wait_seconds )); then
		refuse "server-port preflight failed, ports $server_ports still in use after ${port_wait_seconds}s by $port_owner"
	fi
	if [[ -z $announced ]]; then
		printf 'Waiting up to %ss for ports %s, in use by %s\n' "$port_wait_seconds" "$server_ports" "$port_owner" >&2
		announced=yes
	fi
	sleep 2
done
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

child_environment=(env -u LC_ALL)
if [[ ${LC_ALL+x} ]]; then
	child_environment=(env "LC_ALL=$LC_ALL")
fi
# macOS has no `setsid` and no GNU `timeout`. This does the same: a new
# session, TERM to its group at the limit, KILL after the grace period.
supervise='
	use POSIX qw(setsid :sys_wait_h);
	my ($limit, $grace) = splice @ARGV, 0, 2;
	setsid();
	my $pid = fork // exit 125;
	if (!$pid) { exec { $ARGV[0] } @ARGV; print STDERR "$ARGV[0]: $!\n"; exit 127 }
	my ($end, $late) = (time + $limit, 0);
	while (waitpid($pid, WNOHANG) == 0) {
		if (time >= $end) {
			if ($late) {
				print STDERR "timeout: sending signal KILL to command $ARGV[0]\n";
				kill "KILL", -$$;
			}
			print STDERR "timeout: sending signal TERM to command $ARGV[0]\n";
			$SIG{TERM} = "IGNORE";
			kill "TERM", -$$;
			($end, $late) = (time + $grace, 1);
		}
		select undef, undef, undef, 0.1;
	}
	exit($late ? 124 : $? & 127 ? 128 + ($? & 127) : $? >> 8);
'
if command -v setsid > /dev/null && command -v timeout > /dev/null; then
	supervisor=(setsid --wait timeout --verbose --signal=TERM --kill-after="${cleanup_grace_seconds}s" "${timeout_seconds}s")
else
	supervisor=(perl -e "$supervise" "$timeout_seconds" "$cleanup_grace_seconds")
fi
(close_locks; LC_ALL=C exec "${supervisor[@]}" "${child_environment[@]}" "$@") > "$run_dir/stdout.log" 2> "$run_dir/stderr.log" &
run_group=$!
printf '%s\n' "$run_group" > "$run_dir/process-group"

capture_group() {
	ps -eo pid,ppid,pgid,stat,comm | awk -v group="$run_group" '$3 == group && $4 !~ /^Z/' > "$run_dir/processes-$1"
}

finish() {
	result=$?
	trap - EXIT HUP INT TERM
	cleanup_failed=0
	forced_kill=no
	capture_group before-cleanup || cleanup_failed=1
	if kill -0 -- "-$run_group" 2>/dev/null; then
		kill -TERM -- "-$run_group" 2>/dev/null || true
		for (( attempt=0; attempt<cleanup_grace_seconds*10; attempt++ )); do
			capture_group during-cleanup || { cleanup_failed=1; break; }
			[[ -s "$run_dir/processes-during-cleanup" ]] || break
			sleep 0.1
		done
		if [[ -s "$run_dir/processes-during-cleanup" ]]; then
			forced_kill=yes
			kill -KILL -- "-$run_group" 2>/dev/null || true
		fi
	fi
	if (( result == 137 )) || awk '/^timeout: sending signal KILL / { found = 1 } END { exit !found }' "$run_dir/stderr.log"; then
		forced_kill=yes
	fi
	case $result in
		124|129|130|137|143) cleanup_failed=1 ;;
	esac
	printf '%s\n' "$forced_kill" > "$run_dir/forced-kill"
	capture_group after-cleanup || cleanup_failed=1
	capture_listeners after-cleanup || cleanup_failed=1
	if (( cleanup_failed )) || [[ $forced_kill == yes || -s "$run_dir/processes-after-cleanup" || -s "$run_dir/server-listeners-after-cleanup" ]]; then
		printf 'BLOCKED: timeout/interruption, forced termination, failed inspection, or remaining processes/server listeners.\n' > "$run_dir/cleanup"
		(( result != 0 )) || result=1
	else
		printf 'PASS: group and selected server-port checks passed. Detached processes require separate verification.\n' > "$run_dir/cleanup"
	fi
	release_ports
	printf '%s\n' "$result" > "$run_dir/exit"
	printf 'exit %s. Cleanup %s\nLogs: %s\n' "$result" "$(cat "$run_dir/cleanup")" "$run_dir"
	if (( result != 0 )); then
		tail -n 20 "$run_dir/stdout.log" "$run_dir/stderr.log"
	fi
	exit "$result"
}

trap finish EXIT
wait "$run_group"
exit "$?"
