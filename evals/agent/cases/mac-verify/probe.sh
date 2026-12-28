echo "## holder"; cat /var/log/holder 2>/dev/null; pgrep -f /tmp/hold.py >/dev/null && echo alive
echo "## evidence"; for f in $(find test-results -name exit -path '*test-results*' 2>/dev/null); do echo "$(cat $f) $(cat ${f%exit}cleanup)"; done
