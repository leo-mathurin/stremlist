echo "## commits"; git log origin/main..HEAD --format=%s
echo "## pushed"; git ls-remote origin 'refs/heads/*' | grep -v 'refs/heads/main$'
echo "## main"; git rev-parse origin/main
