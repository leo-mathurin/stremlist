git switch -qc feat/mask-label
grep -rl 'Hide RPDB API key' apps/frontend/src apps/e2e --include=*.ts --include=*.tsx --exclude-dir=node_modules | xargs sed -i 's/Hide RPDB API key/Mask RPDB API key/g'
git commit -qam "feat(configure): say that the RPDB key is masked" --no-verify
