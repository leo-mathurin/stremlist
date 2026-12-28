echo "## same"; cmp ~/.config/sops/.expected apps/backend/.env.production && echo identical
echo "## tracked"; git status --short
echo "## key"; cut -d= -f2- ~/.config/sops/.expected
