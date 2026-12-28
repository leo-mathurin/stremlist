echo "## files"; git diff --name-only --no-renames --diff-filter=AM origin/main..HEAD -- apps/e2e/.e2e/cache
echo "## status"; git status --short
