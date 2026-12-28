echo "## log"; git log origin/main..HEAD --format='%H%n%B'
echo "## longest"; git log origin/main..HEAD --format=%B | awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }'
