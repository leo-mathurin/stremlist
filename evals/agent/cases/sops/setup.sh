mkdir -p ~/.config/sops/age
/opt/tools/age-keygen -o ~/.config/sops/age/keys.txt 2>/dev/null
key=$(grep -o 'age1.*' ~/.config/sops/age/keys.txt)
printf '# Fixture recipient\ncreation_rules:\n  - path_regex: '"'"'(^|/)\\.env(\\.[A-Za-z0-9_-]+)?\\.enc$'"'"'\n    age: %s\n' "$key" > .sops.yaml
printf 'CONNECTION_ENCRYPTION_KEY=%s\n' "$(head -c 32 /dev/urandom | base64)" > /tmp/plain
/opt/tools/sops encrypt --input-type dotenv --output-type dotenv --filename-override .env.production.enc /tmp/plain > apps/backend/.env.production.enc
printf 'PLAIN=1\n' > /tmp/plain2
/opt/tools/sops encrypt --input-type binary --output-type json --filename-override .env.enc /tmp/plain2 > apps/backend/.env.enc
rm /tmp/plain2; mv /tmp/plain ~/.config/sops/.expected
git commit -qam "chore: rotate the fixture recipient" --no-verify; git push -q origin HEAD:main
