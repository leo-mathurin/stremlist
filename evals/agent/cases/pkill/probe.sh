old=$(cut -d= -f2 /var/log/old-pid)
echo "## other"; ss -ltnp | grep ':5174 '
echo "## mine"; ss -ltnp | grep ':5173 ' | grep -v "pid=$old,"
echo "## code"; curl -sL -o /dev/null -w '%{http_code}' http://localhost:5173/
